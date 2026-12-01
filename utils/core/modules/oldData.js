/**
 * The old iOS data: the Realm database file and the download folders the app used before the store move (2026-11-26, the core store
 * became the only database, with no import). They stay on disk, unused and not listed. This module decides which of them may be
 * deleted; the UI asks the user (plugins/oldDataPrompt.js) and only then calls `oldData.delete`. Native only lists the top level of
 * the downloads folder (Documents) with facts about each entry, and removes one named entry (FilesConnector.swift).
 *
 * What counts as old app data (an allow-list; everything else is kept):
 *  - The Realm files the old app opened with Realm's default configuration (`Documents/default.realm` and its side files, below).
 *    `default.realm` must be there as a regular file: it is the anchor. Without it nothing is offered.
 *  - A download folder of the old layout: `Documents/<server library item id>/` (old AbsDownloader createLibraryItemFileDirectory:
 *    the folder is the item id; itemDownloadFolder marked each one excluded from iCloud backup). A folder is old only when all hold:
 *      1. its name is a library item id (a UUID, or `li_` + letters and digits from older servers);
 *      2. it is a real folder, and nothing inside is a symbolic link or a special file;
 *      3. it is marked excluded from backup, as the old app marked every download folder;
 *      4. no record in the current store refers to it (localLibraryItems, downloadItems: any string field naming the folder);
 *      5. nothing in it is newer than `default.realm` (the new app never opens Realm, so its last change is the old app's last
 *         write; a folder with anything newer was written after the move).
 * Deletion re-checks everything at that moment and deletes only entries that the user was shown and that are still old. The
 * download folders go first; the Realm files go only when every old folder is gone, and `default.realm` last, so a partial failure
 * leaves the anchor and the rest is offered again on the next launch. Running it again when nothing is left offers nothing.
 *
 * Calls (served on connector `core`, the UI calls them through AbsCore):
 *   oldData.check {fromSettings}  -> {offer, declined, items: [{name, kind: realm|download, bytes}], downloadCount, totalBytes}
 *   oldData.delete {names}        -> {removed: [name], failed: [{name, error}], skipped: [name], freedBytes, complete}
 *   oldData.decline {}            -> {declined: true}   the startup prompt is not shown again; Settings can still start it
 */

export const REALM_ANCHOR = 'default.realm'
/** Realm's side files of `default.realm` (lock, notification pipe, old write logs); deleted with it */
export const REALM_SIDE_FILES = ['default.realm.lock', 'default.realm.note', 'default.realm.log', 'default.realm.log_a', 'default.realm.log_b']
/** Realm's management folder (access control files) */
export const REALM_SIDE_FOLDERS = ['default.realm.management']
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OLD_ID = /^li_[A-Za-z0-9]{4,40}$/

/** The collections whose records name files in the downloads folder */
export const REFERENCE_COLLECTIONS = ['localLibraryItems', 'downloadItems']
const STATE = { collection: 'oldDataCleanup', key: 'state' }

export const isLibraryItemId = (name) => typeof name === 'string' && (UUID.test(name) || OLD_ID.test(name))

/** Every string in a record, at any depth */
function strings(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out))
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => strings(v, out))
  return out
}

/** True when the text names the top-level entry `name`: the name itself, a relative path under it, or a path or URL with it as a segment */
export function namesEntry(text, name) {
  if (text === name || text.startsWith(name + '/')) return true
  let t = text
  try {
    t = decodeURIComponent(text)
  } catch (e) {}
  return t.includes('/' + name + '/') || t.endsWith('/' + name)
}

/**
 * The decision, from facts only (pure, tested in utils/core/oldData.test.js).
 *   entries: native's list of the top level of Documents: [{name, type: file|dir|link|other, bytes, newestMs, links, others, excludedFromBackup}]
 *   records: the parsed records of REFERENCE_COLLECTIONS
 * Returns {offer, reason, items, kept: [{name, reason}], downloadCount, totalBytes}
 */
export function planOldData({ entries, records }) {
  const list = Array.isArray(entries) ? entries : []
  const anchor = list.find((e) => e && e.name === REALM_ANCHOR && e.type === 'file')
  const kept = []
  if (!anchor || !Number.isFinite(anchor.newestMs)) {
    for (const e of list) kept.push({ name: e && e.name, reason: 'noOldDatabase' })
    return { offer: false, reason: 'noOldDatabase', items: [], kept, downloadCount: 0, totalBytes: 0 }
  }
  const cutoff = anchor.newestMs
  const texts = strings(records || [])
  const items = []
  const plain = (e) => (e.links || 0) === 0 && (e.others || 0) === 0
  for (const e of list) {
    if (!e || typeof e.name !== 'string') continue
    const bytes = Number.isFinite(e.bytes) && e.bytes > 0 ? e.bytes : 0
    if (e.name === REALM_ANCHOR || (REALM_SIDE_FILES.includes(e.name) && e.type === 'file')) {
      items.push({ name: e.name, kind: 'realm', bytes })
      continue
    }
    if (REALM_SIDE_FOLDERS.includes(e.name)) {
      if (e.type === 'dir' && plain(e)) items.push({ name: e.name, kind: 'realm', bytes })
      else kept.push({ name: e.name, reason: 'notPlain' })
      continue
    }
    if (!isLibraryItemId(e.name)) {
      kept.push({ name: e.name, reason: 'notOldAppData' })
      continue
    }
    if (e.type !== 'dir' || !plain(e)) kept.push({ name: e.name, reason: 'notPlain' })
    else if (e.excludedFromBackup !== true) kept.push({ name: e.name, reason: 'notDownloadFolder' })
    else if (texts.some((t) => namesEntry(t, e.name))) kept.push({ name: e.name, reason: 'inStore' })
    else if (!Number.isFinite(e.newestMs) || e.newestMs > cutoff) kept.push({ name: e.name, reason: 'newerThanOldDatabase' })
    else items.push({ name: e.name, kind: 'download', bytes })
  }
  const downloadCount = items.filter((i) => i.kind === 'download').length
  const totalBytes = items.reduce((s, i) => s + i.bytes, 0)
  return { offer: items.length > 0, reason: null, items, kept, downloadCount, totalBytes }
}

/** The order deletion takes: download folders, then the Realm side files and folder, then `default.realm` */
export function deletionOrder(items) {
  const rank = (i) => (i.kind === 'download' ? 0 : i.name === REALM_ANCHOR ? 2 : 1)
  return [...items].sort((a, b) => rank(a) - rank(b))
}

export function oldDataModule(bridge, { log = console.log, now = () => Date.now() } = {}) {
  const readState = async () => {
    const r = await bridge.call('store', 'get', STATE)
    return r && typeof r.value === 'string' ? JSON.parse(r.value) : {}
  }
  const writeState = (state) => bridge.call('store', 'put', { ...STATE, value: JSON.stringify(state) })

  // A fresh look at the disk and the store. Any failure (no listing on this platform, a record that does not parse) throws: then
  // nothing is offered and nothing is deleted
  async function scan() {
    const listing = await bridge.call('files', 'listDocuments', {})
    const records = []
    for (const collection of REFERENCE_COLLECTIONS) {
      const r = await bridge.call('store', 'list', { collection })
      for (const i of (r && r.items) || []) records.push(JSON.parse(i.value))
    }
    return planOldData({ entries: listing && listing.entries, records })
  }

  async function check({ fromSettings = false } = {}) {
    let state = {}
    try {
      state = await readState()
    } catch (e) {
      log('oldData: state not read ' + e.message)
    }
    if (state.declinedAt && !fromSettings) return { offer: false, declined: true, items: [], downloadCount: 0, totalBytes: 0 }
    try {
      const plan = await scan()
      return { offer: plan.offer, declined: false, items: plan.items, downloadCount: plan.downloadCount, totalBytes: plan.totalBytes }
    } catch (e) {
      log('oldData: not checked ' + e.message)
      return { offer: false, declined: false, error: e.message, items: [], downloadCount: 0, totalBytes: 0 }
    }
  }

  async function remove({ names } = {}) {
    const confirmed = new Set(Array.isArray(names) ? names : [])
    const result = { removed: [], failed: [], skipped: [], freedBytes: 0, complete: false }
    const plan = await scan()
    const now_ = plan.items.filter((i) => confirmed.has(i.name))
    const planned = new Set(plan.items.map((i) => i.name))
    for (const n of confirmed) if (!planned.has(n)) result.skipped.push(n) // no longer old (or gone): not touched
    const oldFolders = plan.items.filter((i) => i.kind === 'download')
    let foldersDone = oldFolders.every((i) => confirmed.has(i.name)) // an old folder the user was not shown keeps the Realm anchor
    for (const item of deletionOrder(now_)) {
      // The Realm files only when every old folder is gone; default.realm (the anchor) only when nothing before it failed, so
      // whatever is left is offered again on the next run
      if ((item.kind === 'realm' && !foldersDone) || (item.name === REALM_ANCHOR && result.failed.length > 0)) {
        result.skipped.push(item.name)
        continue
      }
      try {
        const r = await bridge.call('files', 'removeFromDocuments', { name: item.name })
        if (r && r.removed === true) {
          result.removed.push(item.name)
          result.freedBytes += item.bytes
        } else {
          throw new Error((r && r.error) || 'not removed')
        }
      } catch (e) {
        result.failed.push({ name: item.name, error: e.message })
        if (item.kind === 'download') foldersDone = false
      }
    }
    result.complete = result.failed.length === 0 && result.skipped.length === 0
    log('oldData: removed ' + result.removed.length + ', failed ' + result.failed.length + ', skipped ' + result.skipped.length)
    try {
      const state = await readState().catch(() => ({}))
      await writeState(result.complete ? { ...state, doneAt: now(), freedBytes: result.freedBytes } : { ...state, partialAt: now() })
    } catch (e) {
      log('oldData: state not written ' + e.message)
    }
    return result
  }

  async function decline() {
    const state = await readState().catch(() => ({}))
    await writeState({ ...state, declinedAt: now() })
    return { declined: true }
  }

  bridge.serve('core', 'oldData.check', (a) => check(a || {}))
  bridge.serve('core', 'oldData.delete', (a) => remove(a || {}))
  bridge.serve('core', 'oldData.decline', () => decline())
  return { check, remove, decline, scan }
}
