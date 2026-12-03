package com.audiobookshelf.app.core

import android.os.Handler
import android.os.Looper
import com.audiobookshelf.app.tts.ReadAloudPrefs
import com.audiobookshelf.app.tts.TtsService
import com.audiobookshelf.app.tts.TtsSnapshot
import org.json.JSONObject

/**
 * The `tts` connector, what is left of the old Android read-aloud calls. Nothing here speaks: the speech is the `readAloud` connector's.
 *  - getSnapshot, getRate: the values the old Android path saved, read once by the core's import (utils/core/modules/readAloudImport.js)
 *  - mediaKey: a media button while read aloud owns playback; the core decides what it does (utils/core/modules/player.js)
 */
class TtsConnector : Connector {
  private val main = Handler(Looper.getMainLooper())

  override fun call(method: String, args: JSONObject, reply: (Boolean, String) -> Unit) {
    when (method) {
      // The session the old path saved (TtsSnapshot.session), null when none: the core's import reads the ids from it
      "getSnapshot" -> {
        val context = CoreHost.appContext()
        val session = context?.let { TtsSnapshot.load(it)?.session?.ifEmpty { null } }
        reply(true, JSONObject().put("session", session ?: JSONObject.NULL).toString())
      }
      // The saved reading speed (ReadAloudPrefs.savedRate, 0 when never set): the core imports it once
      "getRate" -> {
        val context = CoreHost.appContext()
        val rate = context?.let { ReadAloudPrefs.savedRate(it) } ?: 0f
        reply(true, JSONObject().put("rate", rate.toDouble()).toString())
      }
      "mediaKey" -> {
        val keyCode = args.optInt("keyCode", -1)
        main.post { TtsService.instance?.handleMediaKey(keyCode) }
        reply(true, "")
      }
      else -> reply(false, "unknown tts.$method")
    }
  }
}
