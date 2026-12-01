package com.audiobookshelf.app.managers

import android.content.Context
import android.util.Log
import com.audiobookshelf.app.core.CoreSwitch
import com.audiobookshelf.app.core.DownloadCore
import com.audiobookshelf.app.core.PaperLeftovers
import com.audiobookshelf.app.core.Store
import com.audiobookshelf.app.device.DeviceManager
import com.audiobookshelf.app.data.*
import com.audiobookshelf.app.models.DownloadItem
import com.audiobookshelf.app.models.DownloadItemJson
import com.audiobookshelf.app.plugins.AbsLog
import com.audiobookshelf.app.plugins.AbsLogger
import com.fasterxml.jackson.core.json.JsonReadFeature
import com.fasterxml.jackson.databind.DeserializationFeature
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper

/**
 * Typed access for the Kotlin that has not moved to the core yet. The data lives in the core's store (JSON, `core/Store.kt`), the
 * same rows the core reads and writes; the schema and every rule (cleanup, defaults, finished/merge rules) are in the core
 * (utils/core/modules/db.js). Nothing here decides anything. The download queue is in the same store (collection `downloadItems`):
 * core-store.db is the only database.
 */
class DbManager {
  val tag = "DbManager"

  companion object {
    private var isDbInitialized = false
    val mapper = jacksonObjectMapper()
            .enable(JsonReadFeature.ALLOW_UNESCAPED_CONTROL_CHARS.mappedFeature())
            .configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false)

    const val DEVICE = "device"
    const val LOCAL_LIBRARY_ITEMS = "localLibraryItems"
    const val LOCAL_FOLDERS = "localFolders"
    const val LOCAL_MEDIA_PROGRESS = "localMediaProgress"
    const val MEDIA_ITEM_HISTORY = "mediaItemHistory"
    const val PLAYBACK_SESSION = "playbackSession"
    const val LOG = "log"
    const val DOWNLOAD_ITEMS = "downloadItems"

    @Synchronized
    fun initialize(ctx: Context) {
      if (isDbInitialized) return
      Store.init(ctx)
      isDbInitialized = true
      Thread({ PaperLeftovers.remove(ctx) }, "PaperLeftovers").start()
      // The first device data read (Jackson) is slow on a cold start. Run it here, off the main thread, so a main-thread use of
      // DeviceManager.deviceData later does not wait for it. Nothing on the startup path needs it (DeviceManager reads lazily).
      Thread({ DeviceManager.deviceData }, "DeviceManagerWarmup").start()
      Log.i("DbManager", "Initialized store")
    }
  }

  private inline fun <reified T> read(collection: String, key: String): T? {
    val json = Store.get(collection, key) ?: return null
    return try {
      mapper.readValue(json, T::class.java)
    } catch (e: Exception) {
      Log.e(tag, "Could not read $collection/$key: ${e.message}")
      null
    }
  }

  private inline fun <reified T> readAll(collection: String): MutableList<T> {
    val out = mutableListOf<T>()
    Store.all(collection).forEach { (key, json) ->
      try {
        out.add(mapper.readValue(json, T::class.java))
      } catch (e: Exception) {
        Log.e(tag, "Could not read $collection/$key: ${e.message}")
      }
    }
    return out
  }

  private fun write(collection: String, key: String, value: Any) {
    Store.put(collection, key, mapper.writeValueAsString(value))
  }

  fun getDeviceData(): DeviceData {
    return read(DEVICE, "data") ?: DeviceData(mutableListOf(), null, DeviceSettings.default(), null)
  }
  fun saveDeviceData(deviceData: DeviceData) {
    write(DEVICE, "data", deviceData)
  }

  fun getLocalLibraryItems(mediaType: String? = null): MutableList<LocalLibraryItem> {
    val all = readAll<LocalLibraryItem>(LOCAL_LIBRARY_ITEMS)
    return if (mediaType.isNullOrEmpty()) all else all.filter { it.mediaType == mediaType }.toMutableList()
  }

  fun getLocalLibraryItemsInFolder(folderId: String): List<LocalLibraryItem> {
    return getLocalLibraryItems().filter { it.folderId == folderId }
  }

  fun getLocalLibraryItemByLId(libraryItemId: String): LocalLibraryItem? {
    return getLocalLibraryItems().find { it.libraryItemId == libraryItemId }
  }

  fun getLocalLibraryItem(localLibraryItemId: String): LocalLibraryItem? {
    return read(LOCAL_LIBRARY_ITEMS, localLibraryItemId)
  }

  fun getLocalLibraryItemWithEpisode(podcastEpisodeId: String): LibraryItemWithEpisode? {
    var podcastEpisode: PodcastEpisode? = null
    val localLibraryItem =
            getLocalLibraryItems("podcast").find { localLibraryItem ->
              val podcast = localLibraryItem.media as Podcast
              podcastEpisode = podcast.episodes?.find { it.id == podcastEpisodeId }
              podcastEpisode != null
            }
    return if (localLibraryItem != null) {
      LibraryItemWithEpisode(localLibraryItem, podcastEpisode!!)
    } else {
      null
    }
  }

  fun removeLocalLibraryItem(localLibraryItemId: String) {
    Store.delete(LOCAL_LIBRARY_ITEMS, localLibraryItemId)
  }

  fun saveLocalLibraryItems(localLibraryItems: List<LocalLibraryItem>) {
    Store.putAll(LOCAL_LIBRARY_ITEMS, localLibraryItems.map { Pair(it.id, mapper.writeValueAsString(it)) })
  }

  fun saveLocalLibraryItem(localLibraryItem: LocalLibraryItem) {
    write(LOCAL_LIBRARY_ITEMS, localLibraryItem.id, localLibraryItem)
  }

  fun saveLocalFolder(localFolder: LocalFolder) {
    write(LOCAL_FOLDERS, localFolder.id, localFolder)
  }

  fun getLocalFolder(folderId: String): LocalFolder? {
    return read(LOCAL_FOLDERS, folderId)
  }

  fun getAllLocalFolders(): List<LocalFolder> {
    return readAll(LOCAL_FOLDERS)
  }

  fun removeLocalFolder(folderId: String) {
    getLocalLibraryItemsInFolder(folderId).forEach { Store.delete(LOCAL_LIBRARY_ITEMS, it.id) }
    Store.delete(LOCAL_FOLDERS, folderId)
  }

  fun saveDownloadItem(downloadItem: DownloadItem) {
    Store.put(DOWNLOAD_ITEMS, downloadItem.id, DownloadItemJson.encode(downloadItem))
  }

  fun removeDownloadItem(downloadItemId: String) {
    Store.delete(DOWNLOAD_ITEMS, downloadItemId)
  }

  /** A record that cannot be turned back into a DownloadItem cannot be restored: it is removed, with a log line */
  fun getDownloadItems(): List<DownloadItem> {
    val downloadItems: MutableList<DownloadItem> = mutableListOf()
    Store.all(DOWNLOAD_ITEMS).forEach { (key, json) ->
      try {
        downloadItems.add(DownloadItemJson.decode(json))
      } catch (e: Exception) {
        AbsLogger.error(tag, "Dropping unreadable download queue entry $key (${e.message})")
        Store.delete(DOWNLOAD_ITEMS, key)
      }
    }
    return downloadItems
  }

  /**
   * Checks the saved download queue before it is restored; one bad entry clears all of it. The rule is the core's
   * (downloads.js checkQueueRecords, which also clears); DownloadQueueRules is its copy for when the core does not answer.
   *
   * @return true if the queue is valid or was cleared; false if a bad queue could not be cleared (the restore is skipped)
   */
  fun ensureValidDownloadQueue(): Boolean {
    if (CoreSwitch.coreDownload) DownloadCore.queueCheck()?.let { return it }
    val check =
            try {
              DownloadQueueRules.check(Store.all(DOWNLOAD_ITEMS))
            } catch (readError: Exception) {
              DownloadQueueRules.Check(false, readError.message)
            }
    if (check.valid) return true
    AbsLogger.error(tag, "Persisted download queue contains invalid data (${check.reason}); clearing queue")
    return try {
      Store.clear(DOWNLOAD_ITEMS)
      val remaining = Store.keys(DOWNLOAD_ITEMS).size
      if (remaining == 0) {
        AbsLogger.info(tag, "Cleared invalid persisted download queue")
        true
      } else {
        AbsLogger.error(tag, "Invalid persisted download queue still contains $remaining entries after clearing")
        false
      }
    } catch (clearError: Exception) {
      AbsLogger.error(tag, "Could not clear invalid persisted download queue (${clearError.message})")
      false
    }
  }

  fun saveLocalMediaProgress(mediaProgress: LocalMediaProgress) {
    write(LOCAL_MEDIA_PROGRESS, mediaProgress.id, mediaProgress)
  }
  // For books this will just be the localLibraryItemId for podcast episodes this will be
  // "{localLibraryItemId}-{episodeId}"
  fun getLocalMediaProgress(localMediaProgressId: String): LocalMediaProgress? {
    return read(LOCAL_MEDIA_PROGRESS, localMediaProgressId)
  }
  fun getAllLocalMediaProgress(): List<LocalMediaProgress> {
    return readAll(LOCAL_MEDIA_PROGRESS)
  }
  fun removeLocalMediaProgress(localMediaProgressId: String) {
    Store.delete(LOCAL_MEDIA_PROGRESS, localMediaProgressId)
  }

  fun removeAllLocalMediaProgress() {
    Store.clear(LOCAL_MEDIA_PROGRESS)
  }

  fun saveMediaItemHistory(mediaItemHistory: MediaItemHistory) {
    write(MEDIA_ITEM_HISTORY, mediaItemHistory.id, mediaItemHistory)
  }
  fun getMediaItemHistory(id: String): MediaItemHistory? {
    return read(MEDIA_ITEM_HISTORY, id)
  }

  fun savePlaybackSession(playbackSession: PlaybackSession) {
    write(PLAYBACK_SESSION, playbackSession.id, playbackSession)
  }
  fun removePlaybackSession(playbackSessionId: String) {
    Store.delete(PLAYBACK_SESSION, playbackSessionId)
  }
  fun getPlaybackSessions(): List<PlaybackSession> {
    return readAll(PLAYBACK_SESSION)
  }

  fun saveLog(log: AbsLog) {
    write(LOG, log.id, log)
  }
  fun getAllLogs(): List<AbsLog> {
    return readAll<AbsLog>(LOG).sortedBy { it.timestamp }
  }
  fun removeAllLogs() {
    Store.clear(LOG)
  }
}
