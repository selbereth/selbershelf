package com.audiobookshelf.app.managers

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper

/**
 * The Kotlin copy of two core rules (utils/core/modules/downloads.js checkQueueRecords and staleStagingDirs). It runs only when
 * the core does not answer: switch coreDownload off (the rollback), or the core not started yet. Both copies are tested against
 * the same cases (utils/core/fixtures/download-queue-cases.json), so they cannot drift. Change both together.
 */
object DownloadQueueRules {
  data class Check(val valid: Boolean, val reason: String? = null)

  private val mapper = ObjectMapper()
  private val PART_FIELDS = listOf("id", "downloadItemId", "filename", "destinationPath", "finalDestinationPath", "serverPath", "localFolderId")

  private fun filled(n: JsonNode?): Boolean = n != null && n.isTextual && n.asText().isNotBlank()

  /** records = (key, saved JSON) of the store collection `downloadItems`. One bad record makes the whole queue invalid. */
  fun check(records: List<Pair<String, String>>): Check {
    for ((key, value) in records) {
      val item = try { mapper.readTree(value) } catch (e: Exception) { null }
      if (item == null || !item.isObject) return Check(false, "entry $key could not be read")
      if (!item.path("id").isTextual || item.path("id").asText() != key) return Check(false, "entry $key has a mismatched item ID")
      if (!listOf(item.get("id"), item.get("libraryItemId"), item.get("localFolder")?.get("id")).all(::filled)) {
        return Check(false, "entry $key is incomplete")
      }
      val parts = item.get("downloadItemParts")
      if (parts == null || !parts.isArray || parts.size() == 0) return Check(false, "entry $key has no parts")
      for (part in parts) {
        if (!part.isObject || !PART_FIELDS.all { filled(part.get(it)) } || part.get("downloadItemId").asText() != key) {
          return Check(false, "entry $key has a bad part")
        }
      }
    }
    return Check(true)
  }

  /** The staging folders (named by library item id) that no queued item owns */
  fun staleStagingDirs(dirs: List<String>, queued: Collection<String>): List<String> {
    val keep = queued.filter { it.isNotBlank() }.toSet()
    return dirs.filter { it.isNotBlank() && it != "." && it != ".." && !it.contains('/') && it !in keep }
  }
}
