package com.audiobookshelf.app.tts

import android.content.Context
import android.media.AudioManager
import com.audiobookshelf.app.player.VolumeBoostManager

/**
 * The volume boost of the speech. The engine speaks in an audio session of its own choosing, which the boost cannot reach, so while
 * the boost is on the speech is asked to play in this session and the boost (the audiobook player's setting) is attached to it.
 * One per owner of speech (the Kotlin controller, the core's queue), so each keeps its own boost state.
 */
class SpeechBoost(context: Context) {
  private val appContext = context.applicationContext
  private val sessionId: Int by lazy {
    (appContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager).generateAudioSessionId()
  }
  private val volumeBoost = VolumeBoostManager()

  /** The session to speak in for [boostDb], null for the engine's default session. Call with the owner's lock held */
  fun sessionFor(boostDb: Int): Int? {
    if (!ReadAloudPrefs.usesBoostSession(boostDb)) {
      volumeBoost.setBoost(0)
      return null
    }
    volumeBoost.setAudioSessionId(sessionId)
    volumeBoost.setBoost(boostDb)
    return sessionId
  }

  /** Call with the owner's lock held (see sessionFor) */
  fun release() = volumeBoost.release()
}
