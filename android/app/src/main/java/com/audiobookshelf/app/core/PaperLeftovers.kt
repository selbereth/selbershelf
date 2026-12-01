package com.audiobookshelf.app.core

import android.content.Context
import android.util.Log
import java.io.File

/**
 * Paper (the old Kryo database) is gone: core-store.db is the app's only database. The data was moved to the store by the
 * one-time migration that shipped in v0.14.2-beta-build.2 to build.5; the download queue was not moved (it is dropped, see
 * DownloadItemManager.sweepStaleStaging for its leftover staging files). This removes the old copy that was kept for a rollback:
 * only Paper's own files (`*.pt`, `*.bak`) in Paper's book folders (`files/<book>`), then each folder if it is empty. Nothing else.
 */
object PaperLeftovers {
  private const val TAG = "PaperLeftovers"
  val BOOKS = listOf("device", "localLibraryItems", "localFolders", "localMediaProgress", "mediaItemHistory", "playbackSession", "log", "downloadItems")

  fun remove(context: Context) {
    var files = 0
    var bytes = 0L
    for (book in BOOKS) {
      val dir = File(context.filesDir, book)
      if (!dir.isDirectory) continue
      dir.listFiles()?.filter { it.isFile && (it.name.endsWith(".pt") || it.name.endsWith(".bak")) }?.forEach {
        val size = it.length()
        if (it.delete()) { files++; bytes += size }
      }
      if (dir.list()?.isEmpty() == true) dir.delete()
    }
    if (files > 0) Log.i(TAG, "Removed the old Paper copy: $files files, ${bytes / 1024} KiB")
  }
}
