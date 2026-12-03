package com.audiobookshelf.app.tts

/** A sentence the core sent: its id and its text. Native looks at nothing else */
data class ReadAloudSentence(val id: Int, val text: String)

/** The state reason of a temporary audio-focus loss (the contract's `focus`); a permanent loss is `focusLost` */
const val READ_ALOUD_FOCUS_REASON = "focus"

/**
 * True when a pause keeps the audio focus request: a transient focus loss paused the speech, so the focus coming back (AUDIOFOCUS_GAIN)
 * is still delivered to the listener that holds the request. Any other pause gives the focus up.
 */
fun readAloudKeepsFocus(playing: Boolean, reason: String?): Boolean = !playing && reason == READ_ALOUD_FOCUS_REASON

/**
 * The thin speech queue of the core-owned read-aloud (coreRead on; the contract is the header of utils/core/modules/readAloud.js).
 * It keeps only what the engine is saying: the sentences not finished yet, in order. No cursor, position, chapter, sleep or saving:
 * the core decides those from the events this reports.
 *
 * Speech callbacks carry "generation:seq". Pause, stop and a restart start a new generation, so what the engine reports for the
 * dropped speech (its flushed utterances) is ignored and never reaches the core after a restart.
 *
 * [sessionFor] gives the audio session of each sentence (the volume boost), null for the engine's default one.
 * Not thread-safe by itself: every call and callback runs under [lock].
 */
class ReadAloudQueue(
  private val speech: SpeechEngine,
  private val sessionFor: () -> Int?,
  private val listener: Listener
) : SpeechCallbacks {
  interface Listener {
    fun onSentenceStart(id: Int, queued: Int)
    fun onSentenceDone(id: Int, queued: Int)
    fun onState(playing: Boolean, reason: String?)
    fun onError(message: String)
    fun onEnded()
    /** The engine reached a word of the sentence [id] being spoken: [start, end) in characters of its text. Only while words are wanted */
    fun onWord(id: Int, start: Int, end: Int) {}
  }

  private class Pending(val seq: Long, val sentence: ReadAloudSentence)

  private val lock = Any()
  private var generation = 0L
  private var seq = 0L
  /** Sentences not finished yet, in order: the first one is speaking or next */
  private val pending = ArrayList<Pending>()
  /** The sentences before the restart's start sentence: kept as text for rewinding, never spoken, not counted in [queuedCount] */
  private var history: List<ReadAloudSentence> = emptyList()
  /** pending[0 until handed] went to the engine in the current generation */
  private var handed = 0
  /** The audio session the sentences the engine holds were given (the volume boost), null for the engine's default one */
  private var handedSession: Int? = null
  /** The sentence to pause before (readAloud.pauseBefore), null for none. Taken once: the pause clears it */
  private var pauseBeforeId: Int? = null
  private var streamDone = false
  /** The core asked for the words of the sentence being spoken (readAloud.words). Off: the engine's range callbacks are ignored */
  private var wordsWanted = false
  private var wantPlaying = false
  private var engineReady = false
  private var rate = 1f
  private var voiceId: String? = null
  private var lang: String? = null

  @Volatile var playing = false
    private set

  /** Sentences not finished yet (what the events call `queued`). The history of a restart is not in it */
  val queuedCount: Int get() = synchronized(lock) { pending.size }

  /** Sentences kept before the start of the last restart (for rewinding), not spoken */
  val historyCount: Int get() = synchronized(lock) { history.size }

  /** The speed the queue speaks at (the last one the core sent, or the one native was changed to) */
  val currentRate: Float get() = synchronized(lock) { rate }

  /** The engine can speak: hands over what is waiting (called once, from the engine's init) */
  fun engineReady() {
    synchronized(lock) {
      engineReady = true
      feed()
    }
  }

  /**
   * Drops what was queued, keeps the sentences before [startId] as history, speaks from [startId] (the first sentence when null or
   * not in the list) and plays. Drops a pause before a sentence too.
   */
  fun restart(rate: Float, voiceId: String?, lang: String?, sentences: List<ReadAloudSentence>, startId: Int?, done: Boolean, words: Boolean = false) {
    synchronized(lock) {
      wordsWanted = words
      dropSpeech()
      pending.clear()
      pauseBeforeId = null
      this.rate = rate
      this.voiceId = voiceId
      this.lang = lang
      val from = startId?.let { id -> sentences.indexOfFirst { it.id == id } }?.takeIf { it >= 0 } ?: 0
      history = sentences.subList(0, from).toList()
      appendLocked(sentences.subList(from, sentences.size))
      streamDone = done
      if (!applyConfigLocked()) {
        pauseLocked(null)
        return
      }
      wantPlaying = true
      playing = true
      listener.onState(true, null) // before feed(): a pause before a sentence reports after this
      feed()
    }
  }

  /** Whether the engine's word ranges are reported (readAloud.words). Nothing else changes: the queue and the speech go on */
  fun setWords(on: Boolean) {
    synchronized(lock) { wordsWanted = on }
  }

  /** Adds sentences after the queue. [done] = no sentence follows in this stream */
  fun speak(sentences: List<ReadAloudSentence>, done: Boolean) {
    synchronized(lock) {
      appendLocked(sentences)
      if (done) streamDone = true
      feed()
    }
  }

  /** Resumes the queue at [rate]: the sentence that was cut off is spoken again from its start */
  fun play(rate: Float) {
    synchronized(lock) {
      this.rate = rate
      if (!applyConfigLocked()) {
        pauseLocked(null)
        return
      }
      dropSpeech()
      wantPlaying = true
      playing = true
      listener.onState(true, null) // before feed(): a pause before a sentence reports after this
      feed()
    }
  }

  /**
   * A speed changed on native's side (the watch, the app's control, the Pebble hub). The sentences not yet with the engine take it;
   * nothing is cut off and no event is sent (the core is told by the rate event, see TtsService.nativeRateChanged).
   */
  fun setRate(rate: Float) {
    synchronized(lock) {
      this.rate = rate
      speech.configure(rate, 1f, voiceId, lang)
    }
  }

  /**
   * The volume boost was saved (the core's setting, read by [sessionFor]). The gain is applied at once to the speech in the boost
   * session. When the boost needs another session (on, or off) the sentence being spoken starts again in that session. Paused: nothing
   * is spoken, the next play asks for the session.
   */
  fun boostChanged() {
    synchronized(lock) {
      val session = sessionFor()
      if (handed == 0 || session == handedSession) return
      dropSpeech()
      feed()
    }
  }

  /**
   * Pauses just before speaking sentence [id] of the current stream, then stays paused (the chapter sleep). Null cancels it.
   * A sentence the engine already has is taken back: the speech stops, and the sentences before [id] are handed over again.
   */
  fun pauseBefore(id: Int?) {
    synchronized(lock) {
      pauseBeforeId = id
      if (id == null || !wantPlaying) return
      val idx = pending.indexOfFirst { it.sentence.id == id }
      if (idx in 0 until handed) dropSpeech()
      feed()
    }
  }

  /** Stops the speech and keeps the queue; the sentence cut off is spoken again on [play] */
  fun pause(reason: String?) {
    synchronized(lock) { pauseLocked(reason) }
  }

  /** Stops the speech and clears the queue. No event: the core asked for it */
  fun stop() {
    synchronized(lock) {
      dropSpeech()
      pending.clear()
      streamDone = false
      wantPlaying = false
      playing = false
    }
  }

  override fun onStart(utteranceId: String?) {
    synchronized(lock) {
      val idx = lookupLocked(utteranceId) ?: return
      listener.onSentenceStart(pending[idx].sentence.id, pending.size)
    }
  }

  override fun onRangeStart(utteranceId: String?, start: Int, end: Int) {
    synchronized(lock) {
      // Off unless a screen wants the words: the engine's callback then costs nothing more than this check
      if (!wordsWanted) return
      val idx = lookupLocked(utteranceId) ?: return
      listener.onWord(pending[idx].sentence.id, start, end)
    }
  }

  override fun onDone(utteranceId: String?) {
    synchronized(lock) {
      val idx = lookupLocked(utteranceId) ?: return
      val finished = removeLocked(idx)
      listener.onSentenceDone(finished.sentence.id, pending.size)
      if (pending.isEmpty() && streamDone && wantPlaying) {
        wantPlaying = false
        playing = false
        listener.onEnded()
      }
      // The engine may be idle now: the pause before the next sentence is decided here
      feed()
    }
  }

  override fun onError(utteranceId: String?) {
    synchronized(lock) {
      val idx = lookupLocked(utteranceId) ?: return
      // The sentence that failed is dropped, so it cannot stall the queue when it is played again
      removeLocked(idx)
      // The session is kept and paused (the contract)
      pauseLocked(null)
      listener.onError("Failed to speak sentence")
    }
  }

  /** Must be called with lock held. Pause: no more speech in this generation, the queue is kept */
  private fun pauseLocked(reason: String?) {
    wantPlaying = false
    playing = false
    dropSpeech()
    listener.onState(false, reason)
  }

  /** Must be called with lock held. Ends the speech in the engine and makes its late callbacks stale */
  private fun dropSpeech() {
    generation++
    speech.stop()
    handed = 0
  }

  /** Must be called with lock held */
  private fun appendLocked(list: List<ReadAloudSentence>) {
    list.forEach { pending.add(Pending(++seq, it)) }
  }

  /** Must be called with lock held. Returns the removed entry; keeps [handed] in step */
  private fun removeLocked(idx: Int): Pending {
    val removed = pending.removeAt(idx)
    if (idx < handed) handed--
    return removed
  }

  /** Must be called with lock held. The pending index of a callback of the current generation, or null (stale or unknown) */
  private fun lookupLocked(utteranceId: String?): Int? {
    val parts = utteranceId?.split(':') ?: return null
    if (parts.size != 2 || parts[0].toLongOrNull() != generation) return null
    val s = parts[1].toLongOrNull() ?: return null
    return pending.indexOfFirst { it.seq == s }.takeIf { it >= 0 }
  }

  /** Must be called with lock held. False when the engine has no voice for the language */
  private fun applyConfigLocked(): Boolean {
    val missing = speech.configure(rate, 1f, voiceId, lang)
    if (missing) listener.onError("No voice available for language $lang")
    return !missing
  }

  /**
   * Must be called with lock held. Hands the sentences not yet with the engine to it, while playing and the engine is ready. It
   * stops before the sentence of [pauseBeforeId]; when the engine is idle and that sentence is next, it pauses instead.
   */
  private fun feed() {
    if (!wantPlaying || !engineReady) return
    if (pauseHereLocked()) return
    while (handed < pending.size && pending[handed].sentence.id != pauseBeforeId) {
      val p = pending[handed++]
      val session = sessionFor()
      handedSession = session
      speech.speak("$generation:${p.seq}", p.sentence.text, session)
    }
  }

  /** Must be called with lock held. True when the pause before the next sentence applies now (it is taken, and the queue is paused) */
  private fun pauseHereLocked(): Boolean {
    val target = pauseBeforeId ?: return false
    if (handed != 0 || pending.isEmpty() || pending[0].sentence.id != target) return false
    pauseBeforeId = null
    pauseLocked("sleep")
    return true
  }
}
