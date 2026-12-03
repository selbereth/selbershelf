package com.audiobookshelf.app.core

import android.os.Handler
import android.os.Looper
import com.audiobookshelf.app.tts.TtsController
import com.audiobookshelf.app.tts.ReadAloudPrefs
import com.audiobookshelf.app.tts.TtsService
import com.audiobookshelf.app.tts.TtsSnapshot
import org.json.JSONObject

/**
 * `tts.pause {reason}` for the core's read-aloud sleep timer (Phase 10, slice B). Only the device call: the core decides when to pause
 * (utils/core/modules/tts.js). Used while CoreSwitch.coreTts is on.
 */
class TtsConnector : Connector {
  private val main = Handler(Looper.getMainLooper())

  override fun call(method: String, args: JSONObject, reply: (Boolean, String) -> Unit) {
    when (method) {
      "pause" -> {
        val reason = args.optString("reason", "").ifEmpty { null }
        main.post { TtsService.instance?.pauseSpeech(reason) }
        reply(true, "")
      }
      // The core's chapter sleep: native stops before the first sentence of this spine (only it can stop between two sentences,
      // TtsController.onDone). null disarms. The core decides which spine and when it is set or cleared (utils/core/modules/tts.js)
      "armChapterSleep" -> {
        // coreRead: the queue has no sentences' chapters (the readAloud contract), so the core cannot be answered here
        if (CoreSwitch.coreRead) {
          reply(false, "armChapterSleep is not in the readAloud contract (coreRead)")
          return
        }
        val until = if (args.isNull("untilSpine")) null else args.optLong("untilSpine").coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
        main.post { TtsService.instance?.controller?.sleepUntilSpine = until }
        reply(true, "")
      }
      // The session the screen saved for the watch (TtsSnapshot.session), null when none: the core reads the ids from it
      "getSnapshot" -> {
        val context = CoreHost.appContext()
        val session = context?.let { TtsSnapshot.load(it)?.session?.ifEmpty { null } }
        reply(true, JSONObject().put("session", session ?: JSONObject.NULL).toString())
      }
      // The saved reading speed (ReadAloudPrefs.savedRate, 0 when never set): the core imports it once (readAloudImport.js)
      "getRate" -> {
        val context = CoreHost.appContext()
        val rate = context?.let { ReadAloudPrefs.savedRate(it) } ?: 0f
        reply(true, JSONObject().put("rate", rate.toDouble()).toString())
      }
      // The core's read-aloud progress while the screen is frozen (utils/core/modules/ttsProgress.js): the cfi and when it was saved
      // go into the stored session, so the watch resumes there. Nothing is changed when no snapshot is stored
      "updateSnapshot" -> {
        val context = CoreHost.appContext()
        val cfi = args.optString("cfi", "").ifEmpty { null }
        val savedAt = args.optLong("savedAt", 0L)
        val snapshot = context?.let { TtsSnapshot.load(it) }
        if (context != null && snapshot != null && cfi != null && savedAt > 0L) {
          val session = runCatching { JSONObject(snapshot.session) }.getOrNull()
          if (session != null) {
            session.put("cfi", cfi).put("savedAt", savedAt)
            TtsSnapshot.save(context, snapshot.copy(session = session.toString(), updatedAt = savedAt))
          }
        }
        reply(true, "")
      }
      // A media button while read aloud owns playback (the core decided it is for read aloud: utils/core/modules/player.js)
      "mediaKey" -> {
        val keyCode = args.optInt("keyCode", -1)
        main.post { TtsService.instance?.handleMediaKey(keyCode) }
        reply(true, "")
      }
      else -> reply(false, "unknown tts.$method")
    }
  }
}
