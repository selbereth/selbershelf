package com.audiobookshelf.app.device

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The core's answer to db.applyDownloadedMediaProgress is read into the LocalMediaProgress the scan result carries. The row shape is the
 * one dbRules.newLocalMediaProgress / applyServerProgress write (camelCase keys, isFinished as a plain boolean).
 */
class FolderScannerProgressTest {
  private fun answer(isFinished: Boolean, currentTime: Double) = """
    {"localMediaProgress":{"id":"local_abc-ep1","localLibraryItemId":"local_abc","localEpisodeId":"ep1",
     "duration":120.5,"progress":0.25,"currentTime":$currentTime,"isFinished":$isFinished,
     "ebookLocation":null,"ebookProgress":null,"lastUpdate":1700000000000,"startedAt":1699999000000,"finishedAt":null,
     "serverConnectionConfigId":"cfg","serverAddress":"https://s","serverUserId":"u","libraryItemId":"li-1","episodeId":"srv-ep1"}}
  """.trimIndent()

  @Test fun isFinishedFromTheCoreRowIsReadAsFinished() {
    val row = FolderScanner.parseAppliedProgress(answer(isFinished = true, currentTime = 0.0))!!
    assertTrue(row.isFinished)
    assertEquals("local_abc-ep1", row.id)
    assertEquals("local_abc", row.localLibraryItemId)
    assertEquals("ep1", row.localEpisodeId)
    assertEquals(0.0, row.currentTime, 0.0)
  }

  @Test fun notFinishedAndTheServerLinkAreKept() {
    val row = FolderScanner.parseAppliedProgress(answer(isFinished = false, currentTime = 42.5))!!
    assertFalse(row.isFinished)
    assertEquals(42.5, row.currentTime, 0.0)
    assertEquals(0.25, row.progress, 0.0)
    assertEquals(1700000000000L, row.lastUpdate)
    assertEquals("li-1", row.libraryItemId)
    assertEquals("srv-ep1", row.episodeId)
    assertEquals("cfg", row.serverConnectionConfigId)
  }

  @Test fun noRowMeansNull() {
    assertNull(FolderScanner.parseAppliedProgress("""{"localMediaProgress":null}"""))
    assertNull(FolderScanner.parseAppliedProgress("{}"))
  }
}
