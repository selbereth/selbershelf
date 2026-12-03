package com.audiobookshelf.app.tts

import android.content.Context
import android.speech.tts.Voice
import android.util.Log
import com.audiobookshelf.app.core.CoreHost
import com.audiobookshelf.app.core.CoreSwitch
import com.audiobookshelf.app.device.DeviceManager
import org.json.JSONObject

data class TtsSentence(val id: Int, val text: String, val cfi: String, val spine: Int, val paragraph: Int)

/**
 * Native sentence store + feeder loop of the Kotlin read-aloud path (coreRead off). Once sentences are here, playback does not depend on JS.
 * The speech itself is a [SpeechEngine] (AndroidSpeech); the volume boost is a [SpeechBoost]. Listener callbacks are invoked on
 * arbitrary threads.
 */
class TtsController(private val context: Context) {
  interface Listener {
    fun onSentence(s: TtsSentence)
    fun onState(playing: Boolean, reason: String?)
    fun onNeedMore(streamId: Int, lastSeq: Int)
    fun onEnded()
    fun onError(code: String, message: String)
    /** [remainingMs] 0 with running false = timer ended or cancelled */
    fun onSleepTimer(remainingMs: Long, running: Boolean, atChapterEnd: Boolean) {}
    /** The engine is speaking characters [start, end) of sentence [id] (used to scroll the text along with the voice) */
    fun onWord(id: Int, start: Int, end: Int) {}
    /** The reading speed was changed (by the app's screen, the Pebble watch or anything else) */
    fun onRate(rate: Float) {}
    /** The Pebble watch asked for the next ([direction] 1) or the previous (-1) chapter: only the session's JavaScript knows where they are */
    fun onSkipChapter(direction: Int) {}
  }

  companion object {
    private const val RATE_PREFS = "tts_prefs"

    /** The fields of the core's `tts/sentenceDone` event: the sentence that finished, its cfi, and the spine of the next one (null: none) */
    fun sentenceDoneFields(id: Int, cfi: String?, nextSpine: Int?): Map<String, Any?> = mapOf("id" to id, "cfi" to cfi, "nextSpine" to nextSpine)

    /** The saved reading speed, 0 when it was never set. The one place the speed is kept: the web part and the watch both read it. */
    fun savedRate(context: Context): Float = context.getSharedPreferences(RATE_PREFS, Context.MODE_PRIVATE).getFloat("rate", 0f)

    fun saveRate(context: Context, rate: Float) {
      context.getSharedPreferences(RATE_PREFS, Context.MODE_PRIVATE).edit().putFloat("rate", rate).apply()
    }

    /** Speech is played in the boost session only when there is a boost: at 0 the engine keeps its default session, as before */
    fun usesBoostSession(boostDb: Int): Boolean = boostDb > 0
  }

  /** A chapter skip from outside the screen (the watch): handed to whoever runs the session's JavaScript */
  fun requestChapterSkip(forward: Boolean) {
    listener?.onSkipChapter(if (forward) 1 else -1)
  }

  /** The one way to change the reading speed: saves it, applies it to the voice and tells the app's screen */
  fun changeRate(newRate: Float) {
    saveRate(context, newRate)
    updateVoice(newRate = newRate)
    listener?.onRate(newRate)
  }

  private val tag = "TtsController"
  /** Sentences handed to the engine ahead of the one being spoken */
  private val window = 12
  /** Ask JS for more text when fewer than this many sentences are left to speak (about two chunks) */
  private val lowWaterSentences = 100
  private val lock = Any()

  var listener: Listener? = null
  var streamId = 0
  var lastSeq = -1
  var streamDone = false
  var rate = 1.0f
  var pitch = 1.0f
  var lang: String? = null
  var voiceId: String? = null
  /** Pause when the spoken sentence would leave this spine item (sleep timer: end of chapter) */
  @Volatile var sleepUntilSpine: Int? = null

  private val store = ArrayList<TtsSentence>()
  // Where each sentence is in `store`, found without scanning it. Text added at the front moves every position
  // by the same amount, so positions are kept relative to `shift` instead of being rewritten.
  private val positions = HashMap<Int, Int>()
  private var shift = 0

  /** Must be called with lock held */
  private fun indexOfId(id: Int): Int = positions[id]?.plus(shift) ?: -1

  /** Must be called with lock held */
  private fun appendToStore(sentences: List<TtsSentence>) {
    sentences.forEachIndexed { i, s -> positions[s.id] = store.size + i - shift }
    store.addAll(sentences)
  }

  /** Must be called with lock held */
  private fun prependToStore(sentences: List<TtsSentence>) {
    shift += sentences.size
    sentences.forEachIndexed { i, s -> positions[s.id] = i - shift }
    store.addAll(0, sentences)
  }

  /** Must be called with lock held */
  private fun clearStore() {
    store.clear()
    positions.clear()
    shift = 0
  }
  private var cursor = 0          // index of the sentence currently speaking (or next to speak)
  private var nextToQueue = 0     // index of next sentence to hand to the engine
  private val queued = LinkedHashSet<Int>() // sentence ids in the engine queue
  @Volatile var playing = false
    private set
  private var wantPlaying = false
  private var needMoreSentFor = -1
  private var lastErrorAt = 0L
  private var languageWarned = false

  private val speech = AndroidSpeech(context)
  private val boost = SpeechBoost(context)

  /**
   * The session to speak in, or null for the engine's default session. Reads the setting only once the device data is loaded, so it
   * never blocks (sentences are queued on the main thread too). Called for every sentence: a changed setting applies from the next one.
   * Must be called with lock held.
   */
  private fun speechSessionId(): Int? {
    val boostDb = if (DeviceManager.isDeviceDataLoaded) DeviceManager.deviceData.deviceSettings?.volumeBoost ?: 0 else 0
    return boost.sessionFor(boostDb)
  }

  val currentSentence: TtsSentence? get() = synchronized(lock) { store.getOrNull(cursor) }
  val bufferedCount: Int get() = synchronized(lock) { store.size - cursor }

  /** Bumped by every flush. Engines report a flushed utterance late (or as done), and a skip back queues the same sentence again:
   * a callback of the old speech with the same sentence id would otherwise move the cursor past the sentence that was asked for.
   */
  @Volatile private var flushGen = 0
  private fun utteranceKey(id: Int) = "$flushGen:$id"
  /** The sentence id of a callback, or null when it belongs to speech that was flushed */
  private fun sentenceIdOf(utteranceId: String?): Int? {
    val parts = utteranceId?.split(':') ?: return null
    if (parts.size != 2 || parts[0].toIntOrNull() != flushGen) return null
    return parts[1].toIntOrNull()
  }

  fun init() {
    speech.callbacks = speechCallbacks
    speech.init(
      onReady = {
        applyVoiceSettings()
        synchronized(lock) { if (wantPlaying) refill() }
      },
      onFailed = { listener?.onError("engine_unavailable", "Text-to-speech engine failed to initialize") }
    )
  }

  private fun applyVoiceSettings() {
    if (!speech.isReady) return // applied again from the init callback
    val missing = speech.configure(rate, pitch, voiceId, lang)
    if (missing && !languageWarned) {
      languageWarned = true
      listener?.onError("language_unsupported", "No voice available for language $lang")
    }
  }

  private val speechCallbacks = object : SpeechCallbacks {
    override fun onStart(utteranceId: String?) {
      val id = sentenceIdOf(utteranceId) ?: return
      var sentence: TtsSentence? = null
      synchronized(lock) {
        // A callback for something that was flushed (skip, pause, seek) must not move the cursor back
        if (!queued.contains(id)) return
        val idx = indexOfId(id)
        if (idx >= 0) {
          cursor = idx
          sentence = store[idx]
        }
      }
      sentence?.let { listener?.onSentence(it) }
    }

    override fun onRangeStart(utteranceId: String?, start: Int, end: Int) {
      val id = sentenceIdOf(utteranceId) ?: return
      // Only for the sentence being spoken: a flushed one must not move the scroll
      val current = synchronized(lock) { queued.contains(id) }
      if (current) listener?.onWord(id, start, end)
    }

    override fun onDone(utteranceId: String?) {
      val id = sentenceIdOf(utteranceId) ?: return
      var ended = false
      var needMore = false
      var sleepNow = false
      var nextSpine: Int? = null
      var doneCfi: String? = null
      synchronized(lock) {
        if (!queued.remove(id)) return // flushed/stale
        val idx = indexOfId(id)
        if (idx >= 0) cursor = minOf(idx + 1, store.size)
        doneCfi = store.getOrNull(idx)?.cfi
        nextSpine = store.getOrNull(cursor)?.spine
        val sleepAt = sleepUntilSpine
        if (sleepAt != null && cursor < store.size && store[cursor].spine >= sleepAt) {
          sleepUntilSpine = null
          sleepNow = true
        }
        if (wantPlaying) refill()
        if (queued.isEmpty() && nextToQueue >= store.size) {
          if (streamDone) {
            ended = true
            wantPlaying = false
            playing = false
          }
        }
        if (!streamDone && store.size - cursor < lowWaterSentences && needMoreSentFor != lastSeq) {
          needMoreSentFor = lastSeq
          needMore = true
        }
      }
      // The core saves the read-aloud position while the screen is frozen (utils/core/modules/ttsProgress.js: the cfi, for the watch)
      // and, with coreTts on, decides the end-of-chapter pause from the next spine (utils/core/modules/tts.js). Not gated on coreTts.
      if (CoreHost.isReady) {
        val fields = sentenceDoneFields(id, doneCfi, nextSpine)
        CoreHost.emit("tts", "sentenceDone", JSONObject().put("id", fields["id"]).put("cfi", fields["cfi"] ?: JSONObject.NULL).put("nextSpine", fields["nextSpine"] ?: JSONObject.NULL))
      }
      if (sleepNow) {
        // The next chapter starts: the cursor is already on its first sentence so resuming continues there
        pause("sleep")
        listener?.onSleepTimer(0, false, false)
        return
      }
      if (needMore) listener?.onNeedMore(streamId, lastSeq)
      if (ended) listener?.onEnded()
    }

    @Deprecated("Deprecated in Java")
    override fun onError(utteranceId: String?) {
      Log.e(tag, "utterance error $utteranceId")
      // Skip the sentence that failed: left in the queue it would hold its slot forever and stall the book
      onDone(utteranceId)
      val now = System.currentTimeMillis()
      if (now - lastErrorAt > 10000) {
        lastErrorAt = now
        listener?.onError("utterance_error", "Failed to speak sentence")
      }
    }
  }

  /** Must be called with lock held */
  private fun refill() {
    if (!speech.isReady) return
    while (queued.size < window && nextToQueue < store.size) {
      val s = store[nextToQueue++]
      queued.add(s.id)
      speech.speak(utteranceKey(s.id), s.text, if (speech.isFake) null else speechSessionId())
    }
  }

  /** Must be called with lock held */
  private fun flushEngine() {
    flushGen++
    speech.stop()
    queued.clear()
    nextToQueue = cursor
  }

  /** [startId] positions the cursor on that sentence (sentences before it are history for rewinding) */
  fun appendChunk(sid: Int, seq: Int, sentences: List<TtsSentence>, done: Boolean, startId: Int? = null) {
    var positioned: TtsSentence? = null
    synchronized(lock) {
      if (sid != streamId || seq <= lastSeq) return
      lastSeq = seq
      appendToStore(sentences)
      if (done) streamDone = true
      if (startId != null) {
        val idx = indexOfId(startId)
        if (idx >= 0) {
          cursor = idx
          flushEngine()
          // Nothing will start speaking while paused, so tell the UI where we are now
          if (!wantPlaying) positioned = store[idx]
        }
      }
      if (wantPlaying) refill()
    }
    positioned?.let { listener?.onSentence(it) }
  }

  /**
   * Text from before what was sent first, so the listener can rewind to the start of the book.
   * Goes in front of everything already here: the cursor and the engine queue shift along with it.
   */
  fun prependChunk(sid: Int, sentences: List<TtsSentence>) {
    synchronized(lock) {
      if (sid != streamId || sentences.isEmpty()) return
      prependToStore(sentences)
      cursor += sentences.size
      nextToQueue += sentences.size
    }
  }

  /** The sentence being spoken with [before] sentences before it and [after] after it, in reading order */
  fun window(before: Int, after: Int): List<TtsSentence> {
    synchronized(lock) {
      if (store.isEmpty()) return emptyList()
      val from = (cursor - before).coerceAtLeast(0)
      val to = (cursor + after + 1).coerceAtMost(store.size)
      return if (from < to) ArrayList(store.subList(from, to)) else emptyList()
    }
  }

  fun play() {
    synchronized(lock) {
      wantPlaying = true
      playing = true
      // resume from cursor
      flushEngine()
      refill()
    }
    listener?.onState(true, null)
  }

  fun pause(reason: String? = null) {
    synchronized(lock) {
      wantPlaying = false
      playing = false
      flushEngine()
    }
    listener?.onState(false, reason)
  }

  fun skip(by: String, count: Int) {
    synchronized(lock) {
      var target = cursor
      if (by == "paragraph") {
        val cur = store.getOrNull(cursor)?.paragraph ?: 0
        if (count > 0) {
          var idx = cursor
          repeat(count) {
            val p = store.getOrNull(idx)?.paragraph ?: return@repeat
            while (idx < store.size && store[idx].paragraph == p) idx++
          }
          target = idx
        } else {
          var idx = cursor
          repeat(-count) {
            val p = store.getOrNull(idx)?.paragraph ?: return@repeat
            // go to start of current paragraph, or previous one if already at start
            if (idx > 0 && store[idx - 1].paragraph == p) {
              while (idx > 0 && store[idx - 1].paragraph == p) idx--
            } else if (idx > 0) {
              val prev = store[idx - 1].paragraph
              while (idx > 0 && store[idx - 1].paragraph == prev) idx--
            }
          }
          target = idx
        }
      } else {
        target = cursor + count
      }
      cursor = target.coerceIn(0, maxOf(store.size - 1, 0))
      flushEngine()
      if (wantPlaying) refill()
    }
    currentSentence?.let { listener?.onSentence(it) }
  }

  fun seekToSentence(id: Int): Boolean {
    synchronized(lock) {
      val idx = indexOfId(id)
      if (idx < 0) return false
      cursor = idx
      flushEngine()
      if (wantPlaying) refill()
    }
    currentSentence?.let { listener?.onSentence(it) }
    return true
  }

  /**
   * Another feeder takes over without the speech stopping: what the engine already has queued stays (so there is no gap), the text
   * not yet handed to the engine is dropped, and the new stream [newStreamId] continues after the last kept sentence.
   * Returns that sentence (the new feeder starts right after it), or null when nothing is queued.
   */
  fun adopt(newStreamId: Int): TtsSentence? {
    synchronized(lock) {
      val keep = nextToQueue.coerceIn(0, store.size)
      while (store.size > keep) positions.remove(store.removeAt(store.size - 1).id)
      streamId = newStreamId
      lastSeq = -1
      streamDone = false
      needMoreSentFor = -1
      return store.lastOrNull()
    }
  }

  /** Clears the store for a new stream (seek to unreceived text) */
  fun reset(newStreamId: Int) {
    synchronized(lock) {
      flushEngine()
      clearStore()
      cursor = 0
      nextToQueue = 0
      streamId = newStreamId
      lastSeq = -1
      streamDone = false
      needMoreSentFor = -1
      if (sleepUntilSpine != null) {
        // The chapter it was set for may no longer be the one being read
        sleepUntilSpine = null
        listener?.onSleepTimer(0, false, false)
      }
      // Phase 10 (slice B): with coreTts on the core clears its own chapter sleep here (utils/core/modules/tts.js onReset)
      if (CoreSwitch.coreTts && CoreHost.isReady) CoreHost.emit("tts", "reset", JSONObject())
    }
  }

  fun updateVoice(newRate: Float? = null, newPitch: Float? = null, newVoiceId: String? = null) {
    synchronized(lock) {
      newRate?.let { rate = it }
      newPitch?.let { pitch = it }
      if (newVoiceId != null) voiceId = newVoiceId.ifEmpty { null }
      applyVoiceSettings()
      flushEngine()
      if (wantPlaying) refill()
    }
  }

  fun getVoices(forLang: String?): List<Voice> {
    val all = speech.voices()
    if (forLang.isNullOrBlank()) return all
    val base = forLang.substringBefore('-').lowercase()
    return all.filter { it.locale.language.lowercase() == base }
  }

  fun release() {
    synchronized(lock) {
      wantPlaying = false
      playing = false
      clearStore()
      queued.clear()
      cursor = 0
      nextToQueue = 0
      boost.release() // under the lock: refill attaches the boost to the speech session under it
    }
    speech.shutdown()
  }
}
