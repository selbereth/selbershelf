package com.audiobookshelf.app.tts

/** A sentence the core sent: its id and its text. Native looks at nothing else */
data class ReadAloudSentence(val id: Int, val text: String)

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
  }

  private class Pending(val seq: Long, val sentence: ReadAloudSentence)

  private val lock = Any()
  private var generation = 0L
  private var seq = 0L
  /** Sentences not finished yet, in order: the first one is speaking or next */
  private val pending = ArrayList<Pending>()
  /** pending[0 until handed] went to the engine in the current generation */
  private var handed = 0
  private var streamDone = false
  private var wantPlaying = false
  private var engineReady = false
  private var rate = 1f
  private var voiceId: String? = null
  private var lang: String? = null

  @Volatile var playing = false
    private set

  /** Sentences not finished yet (what the events call `queued`) */
  val queuedCount: Int get() = synchronized(lock) { pending.size }

  /** The engine can speak: hands over what is waiting (called once, from the engine's init) */
  fun engineReady() {
    synchronized(lock) {
      engineReady = true
      feed()
    }
  }

  /** Drops what was queued, speaks from [startId] (the first sentence when null or not in the list) and plays */
  fun restart(rate: Float, voiceId: String?, lang: String?, sentences: List<ReadAloudSentence>, startId: Int?, done: Boolean) {
    synchronized(lock) {
      dropSpeech()
      pending.clear()
      this.rate = rate
      this.voiceId = voiceId
      this.lang = lang
      val from = startId?.let { id -> sentences.indexOfFirst { it.id == id } }?.takeIf { it >= 0 } ?: 0
      appendLocked(sentences.drop(from))
      streamDone = done
      if (!applyConfigLocked()) {
        pauseLocked(null)
        return
      }
      wantPlaying = true
      playing = true
      feed()
      listener.onState(true, null)
    }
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
      feed()
      listener.onState(true, null)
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
    // No word events in the contract: the core does not follow the words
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

  /** Must be called with lock held. Hands every sentence not yet with the engine to it, while playing and the engine is ready */
  private fun feed() {
    if (!wantPlaying || !engineReady) return
    while (handed < pending.size) {
      val p = pending[handed++]
      speech.speak("$generation:${p.seq}", p.sentence.text, sessionFor())
    }
  }
}
