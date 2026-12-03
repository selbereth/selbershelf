package com.audiobookshelf.app.tts

import android.content.Context

/**
 * The read-aloud values kept on the device outside the core: the saved speed (the `tts_prefs` file the old Kotlin path wrote; the core
 * imports it once, utils/core/modules/readAloudImport.js) and the rule of the volume boost's speech session.
 */
object ReadAloudPrefs {
  private const val RATE_PREFS = "tts_prefs"

  /** The saved reading speed, 0 when it was never set */
  fun savedRate(context: Context): Float = context.getSharedPreferences(RATE_PREFS, Context.MODE_PRIVATE).getFloat("rate", 0f)

  fun saveRate(context: Context, rate: Float) {
    context.getSharedPreferences(RATE_PREFS, Context.MODE_PRIVATE).edit().putFloat("rate", rate).apply()
  }

  /** Speech is played in the boost session only when there is a boost: at 0 the engine keeps its default session, as before */
  fun usesBoostSession(boostDb: Int): Boolean = boostDb > 0
}
