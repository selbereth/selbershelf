package com.audiobookshelf.app.tts

import android.content.Context

/**
 * The read-aloud snapshot the old Android path saved (the web part and TtsController, before the core owned read-aloud). Nothing
 * writes it now: it is read once, by the core's import (TtsConnector getSnapshot, utils/core/modules/readAloudImport.js).
 */
data class TtsSnapshot(
  val libraryItemId: String,
  val title: String,
  val chapter: String,
  val chapterNumber: Int,
  val chapterCount: Int,
  /** 0-100, whole book */
  val progress: Double,
  /** When the web part last saved it: while reading that is "now", so after pausing it is when reading stopped */
  val updatedAt: Long,
  /** Everything the web part needs to open the book again (JSON): lets the Pebble watch start reading with the app closed */
  val session: String = "",
  /** Where the current chapter starts and ends in the book, 0-100 (both 0 when not known) */
  val chapterStart: Double = 0.0,
  val chapterEnd: Double = 0.0
) {
  companion object {
    private const val PREFS = "tts_snapshot"

    fun load(context: Context): TtsSnapshot? {
      val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      val id = prefs.getString("id", null) ?: return null
      return TtsSnapshot(
        id,
        prefs.getString("title", "") ?: "",
        prefs.getString("chapter", "") ?: "",
        prefs.getInt("chapterNumber", 0),
        prefs.getInt("chapterCount", 0),
        prefs.getFloat("progress", 0f).toDouble(),
        prefs.getLong("updatedAt", 0),
        prefs.getString("session", "") ?: "",
        prefs.getFloat("chapterStart", 0f).toDouble(),
        prefs.getFloat("chapterEnd", 0f).toDouble()
      )
    }
  }
}
