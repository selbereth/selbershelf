package com.audiobookshelf.app.core

import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.core.content.ContextCompat
import com.audiobookshelf.app.tts.ReadAloudSentence
import com.audiobookshelf.app.tts.TtsService
import org.json.JSONArray
import org.json.JSONObject

/**
 * The `readAloud` connector (coreRead on; the contract is the header of utils/core/modules/readAloud.js). Native only speaks: the
 * calls go to the speech queue of the TtsService, and the queue's facts go up as events. No decision is made here.
 */
class ReadAloudConnector(private val context: Context) : Connector {
  private val main = Handler(Looper.getMainLooper())
  private val tag = "ReadAloudConnector"

  override fun call(method: String, args: JSONObject, reply: (Boolean, String) -> Unit) {
    if (!CoreSwitch.coreRead) {
      reply(false, "readAloud is off (coreRead)")
      return
    }
    when (method) {
      "restart" -> {
        val sentences = sentencesOf(args)
        val startId = if (args.has("startId") && !args.isNull("startId")) args.getInt("startId") else null
        val done = args.optBoolean("done", false)
        val rate = args.optDouble("rate", 1.0).toFloat()
        val voiceId = optStringOrNull(args, "voiceId")
        val lang = optStringOrNull(args, "lang")
        val words = args.optBoolean("words", false)
        main.post {
          // The notification's title, author and cover come on every restart (the contract); the service shows them
          if (!startService(args)) return@post reply(false, START_REFUSED)
          withService(reply, 0) { it.readAloudRestart(rate, voiceId, lang, sentences, startId, done, words) }
        }
      }
      "speak" -> {
        val sentences = sentencesOf(args)
        val done = args.optBoolean("done", false)
        onService(reply, "no read-aloud session") { it.readAloudSpeak(sentences, done) }
      }
      "play" -> {
        val rate = args.optDouble("rate", 1.0).toFloat()
        onService(reply, "no read-aloud session") { it.readAloudPlay(rate) }
      }
      "pauseBefore" -> {
        // null cancels; a pause for a sentence of a session that is not running is an error (the core logs it)
        val id = if (args.isNull("id")) null else args.getInt("id")
        onService(reply, if (id == null) null else "no read-aloud session") { it.readAloudPauseBefore(id) }
      }
      "words" -> onService(reply, null) { it.readAloudWords(args.optBoolean("on", false)) }
      "pause" -> onService(reply, null) { it.readAloudPause() }
      "stop" -> onService(reply, null) { it.readAloudStop() }
      else -> reply(false, "unknown readAloud.$method")
    }
  }

  /** A JSON null is null here: optString would return the text "null" (voiceId and lang are null for the engine's default) */
  private fun optStringOrNull(args: JSONObject, name: String): String? =
    if (args.isNull(name)) null else args.optString(name, "").ifEmpty { null }

  private fun sentencesOf(args: JSONObject): List<ReadAloudSentence> {
    val array: JSONArray = args.optJSONArray("sentences") ?: return emptyList()
    return (0 until array.length()).map { i ->
      val o = array.getJSONObject(i)
      ReadAloudSentence(o.getInt("id"), o.getString("text"))
    }
  }

  /**
   * False when Android refuses the foreground service: Android 12+ does not let a background app start one (a watch started the
   * core with the app closed, see AGENTS.md). The restart is then answered with an error and nothing crashes.
   */
  private fun startService(args: JSONObject): Boolean = try {
    ContextCompat.startForegroundService(context, Intent(context, TtsService::class.java).apply {
      action = TtsService.ACTION_START
      putExtra(TtsService.EXTRA_TITLE, args.optString("title", ""))
      putExtra(TtsService.EXTRA_AUTHOR, args.optString("author", ""))
      putExtra(TtsService.EXTRA_COVER_URI, args.optString("coverUri", ""))
    })
    true
  } catch (e: Exception) {
    Log.e(tag, "The read-aloud service could not be started", e)
    false
  }

  /** Runs [block] on the service once it exists (it is created asynchronously), then answers */
  private fun withService(reply: (Boolean, String) -> Unit, tries: Int, block: (TtsService) -> Unit) {
    main.post {
      val service = TtsService.instance
      if (service != null) {
        try {
          block(service)
          reply(true, "")
        } catch (e: Exception) {
          reply(false, e.message ?: "failed")
        }
      } else if (tries < 50) {
        main.postDelayed({ withService(reply, tries + 1, block) }, 50)
      } else {
        reply(false, "read-aloud service failed to start")
      }
    }
  }

  /** Runs [block] on the running service, or answers [missing] when there is none (null: nothing to do, answer ok) */
  private fun onService(reply: (Boolean, String) -> Unit, missing: String?, block: (TtsService) -> Unit) {
    main.post {
      val service = TtsService.instance
      when {
        service != null -> try {
          block(service)
          reply(true, "")
        } catch (e: Exception) {
          reply(false, e.message ?: "failed")
        }
        missing == null -> reply(true, "")
        else -> reply(false, missing)
      }
    }
  }
}

/** The restart's answer when the service cannot start in the background (the core logs it; the watch shows the start as failed) */
const val START_REFUSED = "read-aloud could not start in the background: open Audiobookshelf on the phone"

/**
 * The events the queue reports up (connector `readAloud`). CoreHost stamps each with the time it happened and keeps their order.
 * `mediaKey` is not in the contract yet: the notification and media keys report it, and the core has to handle it (open question).
 */
object ReadAloudEvents {
  fun sentenceStart(id: Int, queued: Int) = CoreHost.emit("readAloud", "sentenceStart", JSONObject().put("id", id).put("queued", queued))

  fun sentenceDone(id: Int, queued: Int) = CoreHost.emit("readAloud", "sentenceDone", JSONObject().put("id", id).put("queued", queued))

  fun state(playing: Boolean, reason: String?) =
    CoreHost.emit("readAloud", "state", JSONObject().put("playing", playing).put("reason", reason ?: JSONObject.NULL))

  fun error(message: String) = CoreHost.emit("readAloud", "error", JSONObject().put("message", message))

  fun ended() = CoreHost.emit("readAloud", "ended", JSONObject())

  /** Audio focus is back after a transient loss that paused the read-aloud (a call, a prompt). Nothing is resumed natively */
  fun focusGained() = CoreHost.emit("readAloud", "focusGained", JSONObject())

  /** The engine reached a word of sentence [id]: [start, end) in characters of its text. Sent only while readAloud.words is on */
  fun word(id: Int, start: Int, end: Int) = CoreHost.emit("readAloud", "word", JSONObject().put("id", id).put("start", start).put("end", end))

  fun mediaKey(keyCode: Int) = CoreHost.emit("readAloud", "mediaKey", JSONObject().put("keyCode", keyCode))

  /** The speed changed on native's side (the watch, the app's control): the core keeps it and sends nothing back */
  fun rate(rate: Float) = CoreHost.emit("readAloud", "rate", JSONObject().put("rate", rate.toString().toDouble()))
}
