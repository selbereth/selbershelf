package com.audiobookshelf.app.tts

import android.content.Context
import android.content.pm.ApplicationInfo
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import android.util.Log
import java.util.Locale

/** What the engine reports, by the utterance id it was given to [SpeechEngine.speak]. Called on arbitrary threads. */
interface SpeechCallbacks {
  fun onStart(utteranceId: String?)
  fun onRangeStart(utteranceId: String?, start: Int, end: Int)
  fun onDone(utteranceId: String?)
  fun onError(utteranceId: String?)
}

/**
 * Says text, one utterance after another. Nothing above it is in here: which sentence, what order and what to do after an event
 * are the callers' (TtsController for the sentence store of the Kotlin path, ReadAloudQueue for the core's queue).
 */
interface SpeechEngine {
  var callbacks: SpeechCallbacks?

  /** Adds the text to the engine's queue. [sessionId] is the audio session to speak in (the volume boost), null for the default */
  fun speak(utteranceId: String, text: String, sessionId: Int?)

  /** Drops what the engine has queued and stops the speech now */
  fun stop()

  /**
   * Stores the speed, pitch and voice, and applies them when the engine is ready (again on every ready engine).
   * Returns true when the language has no voice on this device.
   */
  fun configure(rate: Float, pitch: Float, voiceId: String?, lang: String?): Boolean

  fun shutdown()
}

/**
 * The platform text-to-speech engine. On a debug build on an emulator (Google TTS crashes there) a timer stands in for it: it
 * reports the same callbacks, in the same order, with a time per character, so everything above it runs for real.
 */
class AndroidSpeech(private val context: Context) : SpeechEngine {
  companion object {
    private const val TAG = "AndroidSpeech"

    /** True on a debug build running on an emulator: the speech engine is replaced by the timer */
    fun usesFakeEngine(context: Context): Boolean =
      (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0 &&
        (android.os.Build.FINGERPRINT.contains("generic") || android.os.Build.FINGERPRINT.contains("emulator") || android.os.Build.HARDWARE.contains("ranchu"))
  }

  override var callbacks: SpeechCallbacks? = null

  val isFake: Boolean = usesFakeEngine(context)

  /** True once the engine can speak (the fake: at once) */
  @Volatile var isReady = false
    private set

  private var engine: TextToSpeech? = null
  private var initStarted = false
  private var rate = 1f
  private var pitch = 1f
  private var voiceId: String? = null
  private var lang: String? = null

  // The fake engine: main thread only, except fakeGen
  private val fakeHandler = Handler(Looper.getMainLooper())
  private val fakeQueue = ArrayDeque<Pair<String, String>>()
  private var fakeSpeaking = false

  /** Bumped by every stop: timers scheduled before it belong to speech that was cut off and do nothing */
  @Volatile private var fakeGen = 0

  /** Starts the engine (once). [onReady] runs when it can speak, [onFailed] when the platform engine did not start */
  fun init(onReady: () -> Unit, onFailed: () -> Unit) {
    if (isFake) {
      Log.w(TAG, "Using fake speech engine (debug build on emulator)")
      isReady = true
      onReady()
      return
    }
    if (initStarted) return
    initStarted = true
    engine = TextToSpeech(context.applicationContext) { status ->
      if (status != TextToSpeech.SUCCESS) {
        onFailed()
        return@TextToSpeech
      }
      engine?.setOnUtteranceProgressListener(progressListener)
      isReady = true
      configure(rate, pitch, voiceId, lang)
      onReady()
    }
  }

  override fun speak(utteranceId: String, text: String, sessionId: Int?) {
    if (isFake) {
      fakeSpeak(utteranceId, text)
      return
    }
    val params = Bundle()
    sessionId?.let { params.putInt(TextToSpeech.Engine.KEY_PARAM_SESSION_ID, it) }
    engine?.speak(text, TextToSpeech.QUEUE_ADD, params, utteranceId)
  }

  override fun stop() {
    engine?.stop()
    if (isFake) fakeStop()
  }

  override fun configure(rate: Float, pitch: Float, voiceId: String?, lang: String?): Boolean {
    this.rate = rate
    this.pitch = pitch
    this.voiceId = voiceId
    this.lang = lang
    val e = engine ?: return false
    if (!isReady || isFake) return false
    e.setSpeechRate(rate)
    e.setPitch(pitch)
    val v = voiceId?.let { id -> e.voices?.firstOrNull { it.name == id } }
    if (v != null) {
      e.voice = v
      return false
    }
    if (!lang.isNullOrBlank()) {
      val result = e.setLanguage(localeFor(lang))
      if (result == TextToSpeech.LANG_MISSING_DATA || result == TextToSpeech.LANG_NOT_SUPPORTED) {
        Log.e(TAG, "setLanguage($lang) result=$result")
        return true
      }
    }
    return false
  }

  /** Every voice the engine has (the caller filters by language) */
  fun voices(): List<Voice> = engine?.voices?.toList() ?: emptyList()

  override fun shutdown() {
    engine?.stop()
    engine?.shutdown()
    fakeHandler.removeCallbacksAndMessages(null)
    engine = null
    isReady = false
  }

  /** `en`, `en-US` and the three letter `eng` are all used in EPUB metadata */
  private fun localeFor(code: String): Locale {
    val locale = Locale.forLanguageTag(code.replace('_', '-'))
    if (locale.language.length != 3) return locale
    val iso2 = Locale.getISOLanguages().firstOrNull { Locale.Builder().setLanguage(it).build().isO3Language == locale.language }
    return if (iso2 != null) Locale.Builder().setLanguage(iso2).setRegion(locale.country).build() else locale
  }

  private val progressListener = object : UtteranceProgressListener() {
    override fun onStart(utteranceId: String?) {
      callbacks?.onStart(utteranceId)
    }

    // Android 8+: called as the engine reaches each word
    override fun onRangeStart(utteranceId: String?, start: Int, end: Int, frame: Int) {
      callbacks?.onRangeStart(utteranceId, start, end)
    }

    override fun onDone(utteranceId: String?) {
      callbacks?.onDone(utteranceId)
    }

    @Deprecated("Deprecated in Java")
    override fun onError(utteranceId: String?) {
      callbacks?.onError(utteranceId)
    }
  }

  private fun fakeSpeak(utteranceId: String, text: String) {
    val gen = fakeGen
    fakeHandler.post {
      if (gen != fakeGen) return@post
      fakeQueue.addLast(utteranceId to text)
      if (!fakeSpeaking) fakeNext()
    }
  }

  private fun fakeNext() {
    val next = fakeQueue.removeFirstOrNull()
    if (next == null) {
      fakeSpeaking = false
      return
    }
    val (id, text) = next
    val gen = fakeGen
    fakeSpeaking = true
    callbacks?.onStart(id)
    val ms = (text.length * 45 / rate).toLong().coerceAtLeast(400)
    // Report each word at the time it would be spoken, like a real engine does
    Regex("\\S+").findAll(text).forEach { word ->
      fakeHandler.postDelayed({
        if (gen == fakeGen) callbacks?.onRangeStart(id, word.range.first, word.range.last + 1)
      }, ms * word.range.first / text.length)
    }
    fakeHandler.postDelayed({
      if (gen != fakeGen) return@postDelayed
      callbacks?.onDone(id)
      fakeNext()
    }, ms)
  }

  private fun fakeStop() {
    // Not removeCallbacksAndMessages: that would also drop speech queued right after this stop
    fakeGen++
    fakeHandler.post {
      fakeQueue.clear()
      fakeSpeaking = false
    }
  }
}
