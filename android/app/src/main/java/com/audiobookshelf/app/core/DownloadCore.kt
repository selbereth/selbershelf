package com.audiobookshelf.app.core

import android.os.Looper
import com.audiobookshelf.app.models.DownloadItemPart
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONArray
import org.json.JSONObject

/**
 * Asks the core for the download decisions of Phase 8 slice 1 (utils/core/modules/downloads.js: the part step, the retry and
 * auth counts, the free-space check). Used only while CoreSwitch.coreDownload is on. Native applies the answer; it does not decide.
 *
 * The call blocks the calling thread until the core answers or the timeout passes, so it must never run on the main thread
 * (the callers are the download watcher and the transfer threads). A null result means no answer: the caller then runs its
 * own rule, as before the switch.
 */
object DownloadCore {
  private const val TIMEOUT_MS = 3000L

  data class RetryAnswer(val count: Int, val terminal: Boolean)

  private fun ask(method: String, args: JSONObject): JSONObject? {
    if (Looper.myLooper() == Looper.getMainLooper()) return null // never block the main thread
    val latch = CountDownLatch(1)
    val answer = AtomicReference<JSONObject?>(null)
    CoreHost.callUp("downloads", method, args, TIMEOUT_MS) { ok, json ->
      if (ok) answer.set(try { JSONObject(json) } catch (e: Exception) { null })
      latch.countDown()
    }
    latch.await(TIMEOUT_MS + 2000L, TimeUnit.MILLISECONDS)
    return answer.get()
  }

  /** `downloads.partStep`: the action for one active part (wait, stalled, failed, finalizeInternal, moveSaf, gone) */
  fun partStep(part: DownloadItemPart, hasItem: Boolean): String? {
    val args =
            JSONObject()
                    .put("nowMs", System.currentTimeMillis())
                    .put("lastUpdateMs", part.lastUpdateTime ?: JSONObject.NULL)
                    .put("hasItem", hasItem)
                    .put("completed", part.completed)
                    .put("failed", part.failed)
                    .put("isInternal", part.isInternalStorage)
    return ask("partStep", args)?.optString("action", "")?.takeIf { it.isNotEmpty() }
  }

  /** `downloads.retryOutcome`: the new count and whether the part is now terminal. kind is "transfer" or "auth" */
  fun retry(kind: String, count: Int): RetryAnswer? {
    val answer = ask("retryOutcome", JSONObject().put("kind", kind).put("count", count)) ?: return null
    if (!answer.has("count") || !answer.has("terminal")) return null
    return RetryAnswer(answer.getInt("count"), answer.getBoolean("terminal"))
  }

  /**
   * `downloads.queueCheck`: the core reads the saved queue and clears it when a record is bad. true = valid or cleared (restore
   * it), false = bad and not cleared (skip the restore), null = no answer.
   */
  fun queueCheck(): Boolean? {
    val answer = ask("queueCheck", JSONObject()) ?: return null
    if (!answer.has("valid")) return null
    return answer.getBoolean("valid") || answer.optBoolean("cleared", false)
  }

  /** `downloads.stagingSweep`: the staging folder names to delete. null when the core did not answer */
  fun stagingSweep(dirs: List<String>, queued: List<String>): List<String>? {
    val answer = ask("stagingSweep", JSONObject().put("dirs", JSONArray(dirs)).put("queued", JSONArray(queued))) ?: return null
    val remove = answer.optJSONArray("remove") ?: return null
    return (0 until remove.length()).map { remove.getString(it) }
  }

  /** `downloads.hasSpace`: null when the core did not answer */
  fun hasSpace(availableBytes: Long, totalBytes: Long): Boolean? =
          ask("hasSpace", JSONObject().put("availableBytes", availableBytes).put("totalBytes", totalBytes))
                  ?.takeIf { it.has("ok") }
                  ?.getBoolean("ok")
}
