package com.audiobookshelf.app.models

import android.net.Uri
import com.audiobookshelf.app.data.AudioTrack
import com.audiobookshelf.app.data.EBookFile
import com.audiobookshelf.app.data.LocalFolder
import com.audiobookshelf.app.data.MediaProgress
import com.audiobookshelf.app.data.MediaType
import com.audiobookshelf.app.data.PodcastEpisode
import com.audiobookshelf.app.managers.DbManager
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.node.ObjectNode

/**
 * The saved form of a queued download (store collection `downloadItems`, core-store.db). It holds every field, also the ones
 * the UI's JSON leaves out (@JsonIgnore: the staging path, the uris, the retry counts, the failure times), because the restore
 * needs them. The field names are the UI's, so the core's queue check (downloads.js checkQueueRecords) reads the same names.
 * Nested objects (folder, media, track, episode, progress) use the store's mapper, as the local library items do.
 * Conversion only: no rule here. A record that cannot be read throws.
 */
object DownloadItemJson {
  private val mapper get() = DbManager.mapper

  fun encode(item: DownloadItem): String {
    val o = mapper.createObjectNode()
    o.put("id", item.id)
    o.put("libraryItemId", item.libraryItemId)
    o.put("episodeId", item.episodeId)
    o.set<JsonNode>("userMediaProgress", item.userMediaProgress?.let { mapper.valueToTree<JsonNode>(it) })
    o.put("serverConnectionConfigId", item.serverConnectionConfigId)
    o.put("serverAddress", item.serverAddress)
    o.put("serverUserId", item.serverUserId)
    o.put("mediaType", item.mediaType)
    o.put("itemFolderPath", item.itemFolderPath)
    o.set<JsonNode>("localFolder", mapper.valueToTree<JsonNode>(item.localFolder))
    o.put("itemTitle", item.itemTitle)
    o.put("itemSubfolder", item.itemSubfolder)
    o.set<JsonNode>("media", mapper.valueToTree<JsonNode>(item.media))
    o.putArray("downloadItemParts").apply { item.downloadItemParts.forEach { add(encodePart(it)) } }
    o.put("terminalFailureAt", item.terminalFailureAt)
    o.put("stagingCleanupAt", item.stagingCleanupAt)
    return mapper.writeValueAsString(o)
  }

  private fun encodePart(p: DownloadItemPart): ObjectNode {
    val o = mapper.createObjectNode()
    o.put("id", p.id)
    o.put("downloadItemId", p.downloadItemId)
    o.put("filename", p.filename)
    o.put("fileSize", p.fileSize)
    o.put("destinationPath", p.destinationPath)
    o.put("finalDestinationPath", p.finalDestinationPath)
    o.put("serverPath", p.serverPath)
    o.put("localFolderName", p.localFolderName)
    o.put("localFolderUrl", p.localFolderUrl)
    o.put("localFolderId", p.localFolderId)
    o.set<JsonNode>("ebookFile", p.ebookFile?.let { mapper.valueToTree<JsonNode>(it) })
    o.set<JsonNode>("audioTrack", p.audioTrack?.let { mapper.valueToTree<JsonNode>(it) })
    o.set<JsonNode>("episode", p.episode?.let { mapper.valueToTree<JsonNode>(it) })
    o.put("completed", p.completed)
    o.put("moved", p.moved)
    o.put("isMoving", p.isMoving)
    o.put("failed", p.failed)
    o.put("uri", p.uri.toString())
    o.put("destinationUri", p.destinationUri.toString())
    o.put("finalDestinationUri", p.finalDestinationUri.toString())
    o.put("completedDestinationUri", p.completedDestinationUri)
    o.put("finalDestinationSubfolder", p.finalDestinationSubfolder)
    o.put("downloadId", p.downloadId)
    o.put("lastUpdateTime", p.lastUpdateTime)
    o.put("progress", p.progress)
    o.put("bytesDownloaded", p.bytesDownloaded)
    o.put("retryCount", p.retryCount)
    o.put("authRetryCount", p.authRetryCount)
    o.put("waitingForSpace", p.waitingForSpace)
    o.put("reusedExistingFile", p.reusedExistingFile)
    return o
  }

  fun decode(json: String): DownloadItem {
    val o = mapper.readTree(json)
    require(o is ObjectNode) { "not an object" }
    return DownloadItem(
            id = str(o, "id"),
            libraryItemId = str(o, "libraryItemId"),
            episodeId = optStr(o, "episodeId"),
            userMediaProgress = obj(o, "userMediaProgress", MediaProgress::class.java),
            serverConnectionConfigId = str(o, "serverConnectionConfigId"),
            serverAddress = str(o, "serverAddress"),
            serverUserId = str(o, "serverUserId"),
            mediaType = str(o, "mediaType"),
            itemFolderPath = str(o, "itemFolderPath"),
            localFolder = obj(o, "localFolder", LocalFolder::class.java) ?: throw IllegalArgumentException("no localFolder"),
            itemTitle = str(o, "itemTitle"),
            itemSubfolder = str(o, "itemSubfolder"),
            media = obj(o, "media", MediaType::class.java) ?: throw IllegalArgumentException("no media"),
            downloadItemParts = (o.get("downloadItemParts") ?: throw IllegalArgumentException("no parts")).map { decodePart(it) }.toMutableList(),
            terminalFailureAt = optLong(o, "terminalFailureAt"),
            stagingCleanupAt = optLong(o, "stagingCleanupAt")
    )
  }

  private fun decodePart(o: JsonNode): DownloadItemPart {
    require(o is ObjectNode) { "part is not an object" }
    return DownloadItemPart(
            id = str(o, "id"),
            downloadItemId = str(o, "downloadItemId"),
            filename = str(o, "filename"),
            fileSize = o.path("fileSize").asLong(0L),
            destinationPath = str(o, "destinationPath"),
            finalDestinationPath = str(o, "finalDestinationPath"),
            serverPath = str(o, "serverPath"),
            localFolderName = str(o, "localFolderName"),
            localFolderUrl = str(o, "localFolderUrl"),
            localFolderId = str(o, "localFolderId"),
            ebookFile = obj(o, "ebookFile", EBookFile::class.java),
            audioTrack = obj(o, "audioTrack", AudioTrack::class.java),
            episode = obj(o, "episode", PodcastEpisode::class.java),
            completed = o.path("completed").asBoolean(false),
            moved = o.path("moved").asBoolean(false),
            isMoving = o.path("isMoving").asBoolean(false),
            failed = o.path("failed").asBoolean(false),
            uri = Uri.parse(str(o, "uri")),
            destinationUri = Uri.parse(str(o, "destinationUri")),
            finalDestinationUri = Uri.parse(str(o, "finalDestinationUri")),
            completedDestinationUri = optStr(o, "completedDestinationUri"),
            finalDestinationSubfolder = str(o, "finalDestinationSubfolder"),
            downloadId = optLong(o, "downloadId"),
            lastUpdateTime = optLong(o, "lastUpdateTime"),
            progress = o.path("progress").asLong(0L),
            bytesDownloaded = o.path("bytesDownloaded").asLong(0L),
            retryCount = o.path("retryCount").asInt(0),
            authRetryCount = o.path("authRetryCount").asInt(0),
            waitingForSpace = o.path("waitingForSpace").asBoolean(false),
            reusedExistingFile = o.path("reusedExistingFile").asBoolean(false)
    )
  }

  private fun str(o: JsonNode, f: String): String =
          o.get(f)?.takeIf { it.isTextual }?.asText() ?: throw IllegalArgumentException("no $f")

  private fun optStr(o: JsonNode, f: String): String? = o.get(f)?.takeIf { it.isTextual }?.asText()

  private fun optLong(o: JsonNode, f: String): Long? = o.get(f)?.takeIf { it.isNumber }?.asLong()

  private fun <T> obj(o: JsonNode, f: String, c: Class<T>): T? =
          o.get(f)?.takeIf { !it.isNull }?.let { mapper.treeToValue(it, c) }
}
