package com.audiobookshelf.app.managers

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The Kotlin fallback of the core's queue rules (DownloadQueueRules) against the cases the JS rule is tested with
 * (utils/core/fixtures/download-queue-cases.json, also read by utils/core/downloads.test.js), so the two cannot drift.
 */
class DownloadQueueRulesTest {
  private val cases: JsonNode by lazy {
    var dir: File? = File("").absoluteFile
    while (dir != null && !File(dir, "utils/core/fixtures/download-queue-cases.json").exists()) dir = dir.parentFile
    ObjectMapper().readTree(File(dir ?: error("fixture not found"), "utils/core/fixtures/download-queue-cases.json"))
  }

  @Test fun queueCheckMatchesEverySharedCase() {
    val queue = cases.get("queue")
    assertTrue("at least 10 cases", queue.size() >= 10)
    for (c in queue) {
      val records = c.get("records").map { Pair(it.get("key").asText(), it.get("value").asText()) }
      assertEquals(c.get("name").asText(), c.get("valid").asBoolean(), DownloadQueueRules.check(records).valid)
    }
  }

  @Test fun stagingSweepMatchesEverySharedCase() {
    for (c in cases.get("staging")) {
      val dirs = c.get("dirs").map { it.asText() }
      val queued = c.get("queued").map { it.asText() }
      val remove = c.get("remove").map { it.asText() }
      assertEquals(c.get("name").asText(), remove, DownloadQueueRules.staleStagingDirs(dirs, queued))
    }
  }

  @Test fun aBadQueueSaysWhichEntry() {
    val check = DownloadQueueRules.check(listOf(Pair("dl-7", "{\"id\":\"dl-8\"}")))
    assertFalse(check.valid)
    assertTrue(check.reason!!.contains("dl-7"))
  }
}
