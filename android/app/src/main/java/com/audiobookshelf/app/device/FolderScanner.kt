package com.audiobookshelf.app.device

import android.content.Context
import android.net.Uri
import android.os.Looper
import android.util.Log
import androidx.documentfile.provider.DocumentFile
import com.anggrayudi.storage.file.*
import com.audiobookshelf.app.core.CoreHost
import com.audiobookshelf.app.data.*
import com.audiobookshelf.app.models.DownloadItem
import com.audiobookshelf.app.models.DownloadItemPart
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONObject

/** Creates local-library records from a completed download manifest. */
class FolderScanner(private val ctx: Context) {
  private val tag = "FolderScanner"

  data class DownloadItemScanResult(
          val localLibraryItem: LocalLibraryItem,
          var localMediaProgress: LocalMediaProgress?
  )

  private fun localLibraryItemId(mediaItemId: String) =
          "local_${DeviceManager.getBase64Id(mediaItemId)}"

  private fun createLocalFile(
          part: DownloadItemPart,
          externalFile: DocumentFile? = null
  ): LocalFile? {
    if (part.isInternalStorage) {
      val file = File(part.finalDestinationPath)
      if (!file.exists()) return null
      return LocalFile(
              DeviceManager.getBase64Id(file.name),
              file.name,
              Uri.fromFile(file).toString(),
              file.getBasePath(ctx),
              file.absolutePath,
              file.mimeType,
              file.length()
      )
    }

    part.completedDestinationUri?.let { contentUrl ->
      val uri = Uri.parse(contentUrl)
      val size =
              try {
                ctx.contentResolver.openFileDescriptor(uri, "r")?.use { descriptor ->
                  descriptor.statSize.coerceAtLeast(0L)
                }
                        ?: 0L
              } catch (e: Exception) {
                Log.e(tag, "Could not open completed SAF file: $contentUrl", e)
                return null
              }
      // Android 10 DownloadsProvider may not reconstruct a DocumentFile for an audio URI even
      // though the URI remains readable. Keep the URI as the authoritative local-file location.
      return LocalFile(
              DeviceManager.getBase64Id(contentUrl),
              part.filename,
              contentUrl,
              part.localFolderName,
              part.finalDestinationPath,
              mimeTypeFor(part),
              size
      )
    }

    // Do not reconstruct a DocumentFile from an absolute path: on Android 10 that becomes a
    // file:// URI, which DocumentsContract rejects. The caller resolves this from the persisted
    // SAF tree grant instead.
    val document = externalFile
    if (document == null || !document.exists()) {
      Log.e(tag, "Could not resolve downloaded SAF file: ${part.finalDestinationPath}")
      return null
    }
    return LocalFile(
            DeviceManager.getBase64Id(document.id),
            document.name,
            document.uri.toString(),
            document.getBasePath(ctx),
            document.getAbsolutePath(ctx),
            document.mimeType,
            document.length()
    )
  }

  private fun newLocalLibraryItem(
          id: String,
          downloadItem: DownloadItem,
          basePath: String,
          absolutePath: String,
          contentUrl: String
  ) =
          LocalLibraryItem(
                  id,
                  downloadItem.localFolder.id,
                  basePath,
                  absolutePath,
                  contentUrl,
                  false,
                  downloadItem.mediaType,
                  downloadItem.media.getLocalCopy(),
                  mutableListOf(),
                  null,
                  null,
                  true,
                  downloadItem.serverConnectionConfigId,
                  downloadItem.serverAddress,
                  downloadItem.serverUserId,
                  downloadItem.libraryItemId
          )

  private fun scanParts(
          item: DownloadItem,
          localItem: LocalLibraryItem,
          externalFolder: DocumentFile? = null,
          callback: (DownloadItemScanResult?) -> Unit
  ) {
    val tracks = mutableListOf<AudioTrack>()
    var foundEbook = false
    var localEpisodeId: String? = null

    item.downloadItemParts.forEach { part ->
      val externalFile =
              if (part.isInternalStorage) {
                null
              } else {
                part.completedDestinationUri?.let { DocumentFileCompat.fromUri(ctx, Uri.parse(it)) }
                        ?: resolveExternalFile(externalFolder, part)
              }
      Log.d(tag, "Resolve part ${part.filename}: externalFile=${externalFile?.uri}")
      val localFile = createLocalFile(part, externalFile) ?: return@forEach
      when {
        part.audioTrack != null -> {
          val serverTrack = part.audioTrack
          localItem.localFiles.removeAll { it.id == localFile.id }
          localItem.localFiles.add(localFile)
          val metadata =
                  FileMetadata(
                          localFile.filename ?: "",
                          File(localFile.filename ?: "").extension,
                          localFile.absolutePath,
                          localFile.basePath,
                          localFile.size
                  )
          val track =
                  AudioTrack(
                          serverTrack.index,
                          serverTrack.startOffset,
                          serverTrack.duration,
                          localFile.filename ?: "",
                          localFile.contentUrl,
                          localFile.mimeType ?: "",
                          metadata,
                          true,
                          localFile.id,
                          serverTrack.index
                  )
          tracks.add(track)
          Log.d(tag, "Added local audio track ${track.contentUrl} (${track.metadata?.path})")
          part.episode?.let { episode ->
            val podcast = localItem.media as Podcast
            localEpisodeId = podcast.addEpisode(track, episode).id
          }
        }
        part.ebookFile != null -> {
          foundEbook = true
          localItem.localFiles.removeAll { it.id == localFile.id }
          localItem.localFiles.add(localFile)
          (localItem.media as Book).ebookFile =
                  EBookFile(
                          part.ebookFile.ino,
                          part.ebookFile.metadata,
                          part.ebookFile.ebookFormat,
                          true,
                          localFile.id,
                          localFile.contentUrl
                  )
        }
        else -> {
          localItem.coverAbsolutePath = localFile.absolutePath
          localItem.coverContentUrl = localFile.contentUrl
          localItem.localFiles.removeAll { it.id == localFile.id }
          localItem.localFiles.add(localFile)
        }
      }
    }

    if (tracks.isEmpty() && !foundEbook) {
      callback(null)
      return
    }
    if (item.mediaType == "book") {
      tracks.sortBy { it.index }
      var expectedIndex = 1
      var offset = 0.0
      tracks.forEach { track ->
        track.index = expectedIndex++
        track.startOffset = offset
        offset += track.duration
      }
      localItem.media.setAudioTracks(tracks)
    }

    val result = DownloadItemScanResult(localItem, null)
    // The server progress is a snapshot from when the download was queued: the core applies it with the newer-wins rule and
    // answers with the row to show (native writes no progress itself)
    item.userMediaProgress?.let { progress ->
      val progressId =
              if (item.episodeId.isNullOrEmpty()) localItem.id
              else "${localItem.id}-$localEpisodeId"
      val args =
              JSONObject()
                      .put("id", progressId)
                      .put("localLibraryItemId", localItem.id)
                      .put("localEpisodeId", localEpisodeId ?: JSONObject.NULL)
                      .put(
                              "link",
                              JSONObject()
                                      .put("serverConnectionConfigId", item.serverConnectionConfigId ?: JSONObject.NULL)
                                      .put("serverAddress", item.serverAddress ?: JSONObject.NULL)
                                      .put("serverUserId", item.serverUserId ?: JSONObject.NULL)
                                      .put("libraryItemId", item.libraryItemId ?: JSONObject.NULL)
                                      .put("episodeId", item.episodeId ?: JSONObject.NULL)
                      )
                      .put("progress", JSONObject(jacksonObjectMapper().writeValueAsString(progress)))
      result.localMediaProgress = applyDownloadedMediaProgress(args)
    }
    DeviceManager.dbManager.saveLocalLibraryItem(localItem)
    callback(result)
  }

  /**
   * Asks the core to apply the download's server progress (db.applyDownloadedMediaProgress: newer wins, the row is created when
   * missing). Blocks until the core answers or the timeout passes, so it runs on the scanner's background thread. A queued call is
   * dropped after its timeout (CoreHost), so when there is no answer the same arguments go to the core as an event, which it keeps
   * until it runs: the progress is applied once, eventually, and native writes nothing itself. Returns the row, or null when the
   * core has not answered yet.
   */
  private fun applyDownloadedMediaProgress(args: JSONObject): LocalMediaProgress? {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      CoreHost.emit("core", "downloadedMediaProgress", args)
      return null
    }
    val latch = CountDownLatch(1)
    val answer = AtomicReference<String?>(null)
    CoreHost.callUp("core", "db.applyDownloadedMediaProgress", args, TIMEOUT_MS) { ok, json ->
      if (ok) answer.set(json)
      latch.countDown()
    }
    latch.await(TIMEOUT_MS + 2000L, TimeUnit.MILLISECONDS)
    val json = answer.get()
    if (json == null) {
      Log.w(tag, "The core did not answer download progress in time: sent as an event to be applied later")
      CoreHost.emit("core", "downloadedMediaProgress", args)
      return null
    }
    return parseAppliedProgress(json)
  }

  companion object {
    private const val TIMEOUT_MS = 10000L

    /** The `localMediaProgress` row of the core's answer to db.applyDownloadedMediaProgress, or null (no row, bad JSON) */
    @JvmStatic
    fun parseAppliedProgress(json: String): LocalMediaProgress? {
      val row = try {
        JSONObject(json).optJSONObject("localMediaProgress") ?: return null
      } catch (e: Exception) {
        Log.e("FolderScanner", "Bad answer from the core for download progress: ${e.message}")
        return null
      }
      return try {
        jacksonObjectMapper().readValue(row.toString(), LocalMediaProgress::class.java)
      } catch (e: Exception) {
        Log.e("FolderScanner", "Could not read the core's download progress: ${e.message}")
        null
      }
    }
  }

  private fun findFolderByPath(root: DocumentFile, subPath: String): DocumentFile? {
    if (subPath.isBlank()) return root
    var current = root
    subPath.split('/').filter { it.isNotBlank() }.forEach { segment ->
      if (segment == "." || segment == "..") return null
      current = current.findFile(segment) ?: return null
    }
    return current
  }

  /**
   * DownloadsProvider on Android 10 may expose an audio document without its extension through
   * DocumentFile.findFile(). Match the manifest first, then match the provider-normalized base
   * filename. MIME type and server-reported size are unreliable for Opus on this platform.
   */
  private fun resolveExternalFile(folder: DocumentFile?, part: DownloadItemPart): DocumentFile? {
    if (folder == null) return null
    folder.findFile(part.filename)?.let {
      return it
    }
    val expectedBaseName = part.filename.substringBeforeLast('.')
    return folder.listFiles().firstOrNull { document ->
      document.name == part.filename ||
              document.fullName == part.filename ||
              (part.audioTrack != null &&
                      document.isFile &&
                      (document.name ?: "").substringBeforeLast('.') == expectedBaseName) ||
              (part.audioTrack != null &&
                      document.isFile &&
                      document.fullName.substringBeforeLast('.') == expectedBaseName)
    }
  }

  private fun mimeTypeFor(part: DownloadItemPart): String? {
    return part.audioTrack?.mimeType
            ?: when (part.ebookFile?.ebookFormat?.lowercase()) {
              "epub" -> "application/epub+zip"
              "pdf" -> "application/pdf"
              else -> "image/jpeg"
            }
  }

  fun scanDownloadItem(item: DownloadItem, callback: (DownloadItemScanResult?) -> Unit) {
    if (item.isInternalStorage) {
      val id = "local_${item.libraryItemId}"
      val localItem =
              DeviceManager.dbManager.getLocalLibraryItem(id)
                      ?: newLocalLibraryItem(id, item, item.itemFolderPath, item.itemFolderPath, "")
      scanParts(item, localItem, callback = callback)
      return
    }

    val root = DocumentFileCompat.fromUri(ctx, Uri.parse(item.localFolder.contentUrl))
    if (root == null) {
      Log.e(tag, "Invalid SAF root: ${item.localFolder.contentUrl}")
      callback(null)
      return
    }
    val itemFolder = findFolderByPath(root, item.itemSubfolder)
    if (itemFolder == null) {
      Log.e(tag, "SAF item folder not found: ${item.itemSubfolder}")
      callback(null)
      return
    }
    val id = localLibraryItemId(itemFolder.id)
    val localItem =
            DeviceManager.dbManager.getLocalLibraryItem(id)
                    ?: newLocalLibraryItem(
                            id,
                            item,
                            itemFolder.getBasePath(ctx),
                            itemFolder.getAbsolutePath(ctx),
                            itemFolder.uri.toString()
                    )
    scanParts(item, localItem, itemFolder, callback)
  }
}
