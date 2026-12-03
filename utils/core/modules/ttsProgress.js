/**
 * Read-aloud progress saved by the core while the app's screen is not running (the Pebble watch resumes a book this way).
 * The screen saves the position from its own web view (utils/tts/ttsSession.js), and that web view is frozen while the app is
 * in the background: native keeps speaking and nothing saved. So every sentence that finishes (native `tts/sentenceDone`,
 * TtsController.onDone, with the sentence's cfi) is saved here, throttled to the screen's own intervals:
 *  - the stored snapshot's session cfi and savedAt (native `tts.updateSnapshot`): what the watch reads to resume (every SNAPSHOT_MS),
 *  - the device's ebook progress and the server's (every PROGRESS_MS, as ttsSession.js SAVE_PROGRESS_INTERVAL).
 * The session's ids come from the stored snapshot (`tts.getSnapshot`, the session JSON the screen saved), so no session start or
 * stop has to be announced. Not gated by a switch: it only writes what the screen would have written.
 *
 * Native connectors used: tts.getSnapshot {} -> {session: JSON string | null}; tts.updateSnapshot {cfi, savedAt}.
 * Events in: tts/sentenceDone {id, cfi, spine, nextSpine}.
 */
import * as rules from './dbRules'

export const SNAPSHOT_MS = 2000 // the screen persists every PERSIST_INTERVAL (ttsSession.js)
export const PROGRESS_MS = 15000 // the screen's SAVE_PROGRESS_INTERVAL (ttsSession.js)

/**
 * The position save the new read-aloud path uses (readAloud.js), with the same two writers as above: the device's ebook progress
 * (db.updateLocalEbookProgress) and the server's (progress.updateMedia). Newer-wins: when the device already has a progress newer
 * than `at` (the time of the sentence), nothing is written, so an older position never moves a newer one back. The server gets
 * `lastUpdate` with the payload, as sync.js sends it. `ebookFraction` null = the locations are not known: the saved fraction stays.
 * A server that refuses or cannot be reached is logged; the device copy is already written.
 */
export async function writeReadingPosition({ db, progress, log = () => {} }, { localLibraryItemId = null, serverLibraryItemId = null, serverConnectionConfigId = null, ebookLocation, ebookFraction = null, at }) {
  let wroteLocal = false
  if (localLibraryItemId) {
    const id = rules.localMediaProgressId(localLibraryItemId, null)
    const row = await db.serial(() => db.store.get(rules.COLLECTIONS.localMediaProgress, id))
    if (row && typeof row.lastUpdate === 'number' && row.lastUpdate > at) {
      log(`readAloud: the saved progress is newer (${row.lastUpdate} > ${at}), not moved back`)
      return { skipped: true, local: false, server: false }
    }
    const kept = row && typeof row.ebookProgress === 'number' ? row.ebookProgress : 0
    await db.serial(() => db.methods.updateLocalEbookProgress({ localLibraryItemId, ebookLocation, ebookProgress: ebookFraction ?? kept }))
    wroteLocal = true
  }
  let wroteServer = false
  if (serverLibraryItemId) {
    const updatePayload = { ebookLocation, lastUpdate: at }
    if (ebookFraction !== null && ebookFraction !== undefined) updatePayload.ebookProgress = ebookFraction
    try {
      const r = await progress.updateMedia({ libraryItemId: serverLibraryItemId, serverConnectionConfigId, updatePayload })
      if (r && r.error) log('readAloud: server progress not saved: ' + r.error)
      else wroteServer = true
    } catch (e) {
      log('readAloud: server progress not saved: ' + (e && e.message))
    }
  }
  return { skipped: false, local: wroteLocal, server: wroteServer }
}

export function ttsProgressModule(bridge, { progress, db, now = () => Date.now(), log = () => {} }) {
  let lastSnapshotAt = -Infinity
  let lastProgressAt = -Infinity
  let queue = Promise.resolve() // one sentence at a time, like the other core modules

  const enqueue = (fn) => {
    queue = queue.then(fn).catch((e) => log('ttsProgress: ' + (e && e.message)))
    return queue
  }

  /** The session the screen saved (localStorage's shape, also the snapshot's session JSON), or null when none is kept */
  async function currentSession() {
    const r = await bridge.call('tts', 'getSnapshot', {})
    if (!r || typeof r.session !== 'string' || !r.session) return null
    let s = null
    try {
      s = JSON.parse(r.session)
    } catch (e) {
      return null
    }
    return s && s.keepProgress !== false ? s : null
  }

  async function saveLocal(s, cfi) {
    if (!s.localLibraryItemId) return
    // ebookProgress is the fraction the screen saves. The stored one is kept (db writes 0 when it is not given); undefined when unknown
    const row = await db.serial(() => db.store.get(rules.COLLECTIONS.localMediaProgress, rules.localMediaProgressId(s.localLibraryItemId, null)))
    const known = row && typeof row.ebookProgress === 'number' ? row.ebookProgress : s.progress > 0 ? s.progress / 100 : undefined
    await db.serial(() => db.methods.updateLocalEbookProgress({ localLibraryItemId: s.localLibraryItemId, ebookLocation: cfi, ebookProgress: known ?? 0 }))
    return known
  }

  async function onSentence(d) {
    if (!d || !d.cfi) return
    const t = now()
    const snapshotDue = t - lastSnapshotAt >= SNAPSHOT_MS
    const progressDue = t - lastProgressAt >= PROGRESS_MS
    if (!snapshotDue && !progressDue) return
    const s = await currentSession()
    if (!s) return
    if (snapshotDue) {
      lastSnapshotAt = t
      await bridge.call('tts', 'updateSnapshot', { cfi: d.cfi, savedAt: t })
    }
    if (progressDue) {
      lastProgressAt = t
      const known = await saveLocal(s, d.cfi)
      if (s.serverLibraryItemId) {
        const payload = { ebookLocation: d.cfi }
        if (known !== undefined) payload.ebookProgress = known
        await progress.updateMedia({ libraryItemId: s.serverLibraryItemId, updatePayload: payload })
      }
    }
  }

  function start() {
    bridge.on('tts', 'sentenceDone', (d) => enqueue(() => onSentence(d || {})))
  }

  return { start, onSentence: (d) => enqueue(() => onSentence(d || {})), state: () => ({ lastSnapshotAt, lastProgressAt }) }
}
