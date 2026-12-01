/**
 * Download decisions (Phase 8, slice 1: the per-part watcher step, the retry and auth counts, the free-space check).
 * Ported from android/app/src/main/java/com/audiobookshelf/app/managers/DownloadItemManager.kt. Every rule names its Kotlin
 * source (file:line, on master 7a40e510). Nothing here moves bytes: the transfer, the staging and the SAF copy stay native.
 *
 * It is used only while the switch `system.flags` {coreDownload} is on (CoreSwitch.coreDownload, read once per process,
 * default off). While it is off, DownloadItemManager's own rules run, as before.
 *
 * Calls in (native asks, native applies the answer):
 *   downloads.partStep {nowMs, lastUpdateMs, hasItem, completed, failed, isInternal}
 *       -> {action: gone | wait | stalled | failed | finalizeInternal | moveSaf}
 *   downloads.retryOutcome {kind: transfer | auth, count}  -> {count, terminal, max}
 *   downloads.hasSpace {availableBytes, totalBytes}        -> {ok}
 *
 *   downloads.queueCheck {}                                -> {valid, count, cleared, reason?}
 *       reads the saved queue (store collection `downloadItems`) and clears all of it when one record is bad
 *   downloads.stagingSweep {dirs, queued}                  -> {remove}
 *       the staging folders (named by library item id) that no queued item owns, to be deleted by native
 *
 * The queue itself is saved by Kotlin (DbManager, the same store rows), whatever the switch: one database (core-store.db).
 *
 * Not in this slice (see the vault questions note): the queue slots (checkUpdateDownloadQueue), the reservation maths
 * (tryReserve), the item finished check, the restore rules (restoreQueue), the completed-part finalization and the SAF copy.
 */
import { COLLECTIONS } from './dbRules'

export const STALL_TIMEOUT_MS = 60000 // DownloadItemManager.kt:787 STALL_TIMEOUT_MS = 60_000L
export const MAX_RETRIES = 5 // DownloadItemManager.kt:788 MAX_RETRIES = 5
export const MAX_AUTH_RETRIES = 2 // DownloadItemManager.kt:789 MAX_AUTH_RETRIES = 2
export const MIN_FREE_SPACE_BYTES = 100 * 1024 * 1024 // DownloadItemManager.kt:791 MIN_FREE_SPACE_BYTES = 100L * 1024L * 1024L
export const SPACE_DIVISOR = 20 // DownloadItemManager.kt:619 fs.totalBytes / 20L

/**
 * The watcher's step for one active part (DownloadItemManager.kt:340-362 handlePartUpdate). The order of the checks is the
 * Kotlin order. The caller applies the action: cancel and fail for `stalled`, fail or retry for `failed`, finalize otherwise.
 */
export function partStep({ nowMs, lastUpdateMs, hasItem, completed, failed, isInternal }) {
  // :342-344 the item is no longer in the queue: the part is dropped from the active list (removeActivePart)
  if (!hasItem) return { action: 'gone' }
  // :348 `if (!part.completed && !part.failed)`: still transferring
  if (!completed && !failed) {
    // :349 `val lastUpdate = part.lastUpdateTime ?: return`: no update yet, nothing to judge
    if (lastUpdateMs == null) return { action: 'wait' }
    // :350 `System.currentTimeMillis() - lastUpdate > STALL_TIMEOUT_MS` (strictly greater)
    if (nowMs - lastUpdateMs > STALL_TIMEOUT_MS) return { action: 'stalled' }
    return { action: 'wait' }
  }
  // :357 `if (part.failed)` is checked before the finalization
  if (failed) return { action: 'failed' }
  // :361 `if (part.isInternalStorage) finalizeInternalFile(...) else moveDownloadedFile(...)`
  return { action: isInternal ? 'finalizeInternal' : 'moveSaf' }
}

/**
 * One more failure of a part (DownloadItemManager.kt:367-370 failOrRetry: `retryCount += 1`, terminal when `> MAX_RETRIES`)
 * or one more 401 (:390-393 handleAuthError: `authRetryCount += 1`, terminal when `> MAX_AUTH_RETRIES`).
 */
export function retryOutcome({ kind, count }) {
  if (kind !== 'transfer' && kind !== 'auth') throw new Error('retryOutcome: kind must be transfer or auth')
  const max = kind === 'auth' ? MAX_AUTH_RETRIES : MAX_RETRIES
  const next = count + 1
  return { count: next, terminal: next > max, max }
}

/**
 * The free-space check before a transfer or a copy (DownloadItemManager.kt:616-619 hasAvailableSpace):
 * available >= max(100 MiB, total / 20).
 */
export function hasAvailableSpace({ availableBytes, totalBytes }) {
  const headroom = Math.max(MIN_FREE_SPACE_BYTES, Math.trunc(totalBytes / SPACE_DIVISOR))
  return { ok: availableBytes >= headroom }
}

const filled = (v) => typeof v === 'string' && v.trim() !== '' // Kotlin `!it.isNullOrBlank()`

// The part fields restoreQueue needs (DbManager.kt:199-207 on 2afc6102, the listOf in ensureValidDownloadQueue)
const PART_FIELDS = ['id', 'downloadItemId', 'filename', 'destinationPath', 'finalDestinationPath', 'serverPath', 'localFolderId']

/**
 * Whether the saved download queue can be restored (DbManager.kt:175-215 ensureValidDownloadQueue on 2afc6102, the Paper
 * version). records = [{key, value}] as the store lists them (value is the JSON string). One bad record makes the whole queue
 * invalid, as in Kotlin: the caller clears all of it, so a half-restored queue never runs.
 */
export function checkQueueRecords(records) {
  for (const { key, value } of records || []) {
    let item
    try {
      item = JSON.parse(value)
    } catch (e) {
      return { valid: false, reason: `entry ${key} could not be read` } // :182-185 read() ?: throw
    }
    if (!item || typeof item !== 'object') return { valid: false, reason: `entry ${key} could not be read` }
    if (item.id !== key) return { valid: false, reason: `entry ${key} has a mismatched item ID` } // :186-190
    // :194-196 id, libraryItemId and localFolder.id filled
    if (![item.id, item.libraryItemId, item.localFolder && item.localFolder.id].every(filled)) return { valid: false, reason: `entry ${key} is incomplete` }
    const parts = item.downloadItemParts
    if (!Array.isArray(parts) || parts.length === 0) return { valid: false, reason: `entry ${key} has no parts` } // :197
    for (const part of parts) {
      // :199-209 every part field filled and the part belongs to the item
      if (!part || typeof part !== 'object' || !PART_FIELDS.every((f) => filled(part[f])) || part.downloadItemId !== item.id) {
        return { valid: false, reason: `entry ${key} has a bad part` }
      }
    }
  }
  return { valid: true }
}

/**
 * The staging folders to delete: those of no queued item. A queue lost on the upgrade from Paper (the old queue is not moved), or
 * cleared because it was bad, leaves its partial `.part` files in download-staging/<libraryItemId>; nothing else would ever remove
 * them. dirs = folder names found by native, queued = the libraryItemId of every queued item. Only names native gave are returned.
 */
export function staleStagingDirs({ dirs, queued }) {
  const keep = new Set((queued || []).filter(filled))
  return { remove: (dirs || []).filter((d) => filled(d) && d !== '.' && d !== '..' && !d.includes('/') && !keep.has(d)) }
}

export function downloadsModule(bridge, { log = console.log } = {}) {
  const serve = (method, fn) => bridge.serve('downloads', method, (args) => fn(args || {}))
  serve('partStep', (a) => partStep(a))
  serve('retryOutcome', (a) => retryOutcome(a))
  serve('hasSpace', (a) => hasAvailableSpace(a))

  async function queueCheck() {
    const collection = COLLECTIONS.downloadItems
    const r = await bridge.call('store', 'list', { collection })
    const records = (r && r.items) || []
    const check = checkQueueRecords(records)
    if (check.valid) return { valid: true, count: records.length, cleared: false }
    log('downloads: saved queue is bad (' + check.reason + '), clearing ' + records.length + ' entries')
    try {
      await bridge.call('store', 'clear', { collection })
    } catch (e) {
      return { valid: false, count: records.length, cleared: false, reason: check.reason + '; clear failed: ' + e.message }
    }
    const after = await bridge.call('store', 'list', { collection })
    const left = ((after && after.items) || []).length
    return { valid: false, count: records.length, cleared: left === 0, reason: check.reason }
  }
  serve('queueCheck', () => queueCheck())
  serve('stagingSweep', (a) => staleStagingDirs(a))
  return { partStep, retryOutcome, hasAvailableSpace, checkQueueRecords, staleStagingDirs, queueCheck }
}
