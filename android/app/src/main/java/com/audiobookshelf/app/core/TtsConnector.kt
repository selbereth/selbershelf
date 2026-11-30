package com.audiobookshelf.app.core

import android.os.Handler
import android.os.Looper
import com.audiobookshelf.app.tts.TtsService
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
        main.post { TtsService.instance?.controller?.pause(reason) }
        reply(true, "")
      }
      // The core's chapter sleep: native stops before the first sentence of this spine (only it can stop between two sentences,
      // TtsController.onDone). null disarms. The core decides which spine and when it is set or cleared (utils/core/modules/tts.js)
      "armChapterSleep" -> {
        val until = if (args.isNull("untilSpine")) null else args.optLong("untilSpine").coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
        main.post { TtsService.instance?.controller?.sleepUntilSpine = until }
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
