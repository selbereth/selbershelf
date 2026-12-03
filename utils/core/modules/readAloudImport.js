/**
 * The one-time import of the read-aloud data the old path kept on the device (upgrade step S4 of the removal plan). The core owns the
 * result; the old values are only handed over once, by one of two sources:
 *   'web'    the WebView's localStorage, read by the screen (utils/tts/readAloudImport.js): ttsLastSession and ttsRate
 *            (utils/tts/ttsSession.js), ebookHistory-<itemId> (utils/ebookHistory.js)
 *   'native' the Android preferences, read by the core at start (readAloud.js, through the `tts` connector): tts_snapshot.session
 *            (TtsSnapshot.kt) and tts_prefs.rate (ReadAloudPrefs.kt). The watch can start a book with no screen, so this runs at
 *            every core start until it has run once. iOS has neither store.
 *
 * Rules: each source runs once (its marker is written last, in the collection readAloud). The session is written only when the core
 * has no session, or an older one, and only for the account that is signed in now (another account is not imported). A device progress
 * newer than the old session is not moved back. The speed is written only when the core has none. The history is merged (no duplicates,
 * the core's events are kept). Every write is idempotent, so a run that stops half way is finished by the next one.
 *
 * Pure parts (planSession, planRate, planAccount, mergeHistory) are exported for the tests. The store keys below are the ones
 * readAloud.js uses (KEY, RATE_KEY, HISTORY_MAX): readAloudImport.test.js checks they match.
 */
import { COLLECTIONS, localMediaProgressId } from './dbRules'

export const SESSION_KEY = 'session' // readAloud.js KEY
export const RATE_KEY = 'rate' // readAloud.js RATE_KEY
export const HISTORY_MAX = 100 // readAloud.js HISTORY_MAX (ebookHistory.js MAX_EVENTS)
export const SOURCES = ['web', 'native']
/**
 * The screen's own values, handed over by the screen: 'web' (Android, which marked it done before iOS had the core) and 'web-ios'
 * (iOS). iOS has its own marker so that a marker an earlier build left on the device cannot stop the iOS import: the iOS values were
 * written by the old JS path, which ran there until this build. Every write below still checks the core's newer data.
 */
export const SCREEN_SOURCES = ['web', 'web-ios']
export const markerKey = (source) => 'import.' + source

/**
 * An upgrade from the switch: the device had read-aloud on the core already, so its core data is the newest. Both sources are marked done
 * without being read, so an old native snapshot cannot bring back a session the core has dropped since. Nothing is written but the markers.
 */
export async function markCoreOwned({ db, now = 0 }) {
  for (const source of SOURCES) {
    await db.serial(async () => {
      const before = await db.store.get(COLLECTIONS.readAloud, markerKey(source))
      if (before && before.done === true) return
      await db.store.put(COLLECTIONS.readAloud, markerKey(source), { done: true, at: now, session: 'core-owned', rate: false, history: 0 })
    })
  }
  return { done: true }
}

/** An old value as the store or the native side gives it: an object, a JSON string, or null when it cannot be used */
export function parseOld(value) {
  if (value && typeof value === 'object') return value
  if (typeof value !== 'string' || value === '') return null
  try {
    const v = JSON.parse(value)
    return v && typeof v === 'object' ? v : null
  } catch (e) {
    return null
  }
}

/** The signed-in server connection of the device data (null when nobody is signed in) */
export function signedConfigOf(device) {
  const id = device && device.lastServerConnectionConfigId
  if (!id) return null
  return (device.serverConnectionConfigs || []).find((c) => c && c.id === id) || { id }
}

/**
 * The account check. A session that belongs to a server book must be checked against the signed-in account: the address must be the
 * same and, when both know it, the user. A downloaded book with no server id needs no account, unless another account is signed in.
 * @returns {{ok: boolean, configId?: string|null, reason?: string}}
 */
export function planAccount(old, signed) {
  const serverBound = !!old.serverLibraryItemId
  const mismatch = !!signed && ((!!old.serverAddress && !!signed.address && old.serverAddress !== signed.address) || (!!old.userId && !!signed.userId && old.userId !== signed.userId))
  if (mismatch) return { ok: false, reason: 'another account' }
  if (serverBound) {
    if (!signed) return { ok: false, reason: 'no account is signed in' }
    // The old account must be checkable: an address that is the signed-in one (a session without one is not attached to anyone)
    if (!old.serverAddress || old.serverAddress !== signed.address) return { ok: false, reason: 'account not known' }
    return { ok: true, configId: signed.id }
  }
  return { ok: true, configId: signed ? signed.id : null }
}

/**
 * The core record (readAloud.js recordOf) for an old session. `coreRecord` is the core's current record, `progressRow` the device
 * progress of the book (both null when none). Returns {ok, record} or {ok: false, reason}.
 */
export function planSession(old, { signed = null, coreRecord = null, progressRow = null } = {}) {
  if (!old || typeof old !== 'object') return { ok: false, reason: 'none' }
  const lib = old.libraryItem
  if (!lib || !lib.id) return { ok: false, reason: 'no book' }
  if (typeof old.cfi !== 'string' || !old.cfi.startsWith('epubcfi')) return { ok: false, reason: 'no place' }
  const savedAt = Number(old.savedAt) || 0
  if (!(savedAt > 0)) return { ok: false, reason: 'no time' }
  const serverLibraryItemId = old.serverLibraryItemId || null
  const localLibraryItemId = old.localLibraryItemId || null
  if (!serverLibraryItemId && !localLibraryItemId) return { ok: false, reason: 'no book id' }
  const account = planAccount({ ...old, serverLibraryItemId }, signed)
  if (!account.ok) return { ok: false, reason: account.reason }
  if (coreRecord && (Number(coreRecord.savedAt) || 0) >= savedAt) return { ok: false, reason: 'the core has a newer session' }
  if (progressRow && typeof progressRow.lastUpdate === 'number' && progressRow.lastUpdate > savedAt) return { ok: false, reason: 'the saved position is newer' }
  const meta = lib.media && lib.media.metadata ? lib.media.metadata : {}
  return {
    ok: true,
    record: {
      localLibraryItemId,
      serverLibraryItemId,
      serverConnectionConfigId: account.configId,
      title: meta.title || '',
      author: meta.authorName || '',
      coverUri: '',
      coverPath: (lib.media && lib.media.coverPath) || null,
      voiceId: null,
      lang: null,
      cfi: old.cfi,
      // The old session had no spine: the core finds it from the place when the book is opened (readAloud.js resume)
      spine: 0,
      sentenceId: null,
      percent: typeof old.progress === 'number' ? old.progress : null,
      rate: Number(old.rate) > 0 ? Number(old.rate) : 0,
      keepProgress: old.keepProgress !== false,
      streamSeq: 0,
      playing: false,
      chapters: [],
      chapterStart: 0,
      chapterEnd: 0,
      savedAt
    }
  }
}

/**
 * The speed to write: the first positive value of `values` (the source's own speed setting, then the old session's), only when the
 * core has no speed. Returns {rate} or null.
 */
export function planRate({ values = [], coreRate = undefined } = {}) {
  if (Number(coreRate) > 0) return null
  for (const v of values) {
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) return { rate: n }
  }
  return null
}

const validEvent = (e) => !!e && typeof e.cfi === 'string' && e.cfi.startsWith('epubcfi') && Number.isFinite(Number(e.timestamp))

/** The history of a book: the core's events and the old ones, one of each (same time and place), oldest first, at most HISTORY_MAX */
export function mergeHistory(existing = [], incoming = []) {
  const seen = new Map()
  for (const e of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    if (!validEvent(e)) continue
    const timestamp = Number(e.timestamp)
    const key = timestamp + '|' + e.cfi
    if (seen.has(key)) continue
    seen.set(key, { timestamp, name: String(e.name || ''), cfi: e.cfi, progress: typeof e.progress === 'number' ? e.progress : null })
  }
  return [...seen.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-HISTORY_MAX)
}

/**
 * Imports one source once. `payload`: {session (the old session, object or JSON), rate (the source's speed), history ({itemId: events})}.
 * `device` is the device data (db.methods.getDeviceData). Returns a report; `done: true` when the source had already been imported.
 */
export async function importOldData({ db, source, payload = {}, device = null, now = 0 }) {
  if (!SOURCES.includes(source) && !SCREEN_SOURCES.includes(source)) throw new Error('readAloud import: unknown source ' + source)
  const marker = markerKey(source)
  const before = await db.serial(() => db.store.get(COLLECTIONS.readAloud, marker))
  if (before && before.done === true) return { done: true, source }
  const report = { done: false, source, session: 'none', rate: false, history: 0 }
  const old = parseOld(payload.session)
  const signed = signedConfigOf(device)

  if (old) {
    const coreRecord = await db.serial(() => db.store.get(COLLECTIONS.readAloud, SESSION_KEY))
    const progressRow = old.localLibraryItemId ? await db.serial(() => db.store.get(COLLECTIONS.localMediaProgress, localMediaProgressId(old.localLibraryItemId))) : null
    const plan = planSession(old, { signed, coreRecord: coreRecord || null, progressRow: progressRow || null })
    report.session = plan.ok ? 'written' : plan.reason
    if (plan.ok) await db.serial(() => db.store.put(COLLECTIONS.readAloud, SESSION_KEY, plan.record))
  }

  const coreRate = await db.serial(() => db.store.get(COLLECTIONS.readAloud, RATE_KEY))
  const rate = planRate({ values: [payload.rate, old && old.rate], coreRate: coreRate ? coreRate.rate : undefined })
  if (rate) {
    await db.serial(() => db.store.put(COLLECTIONS.readAloud, RATE_KEY, rate))
    report.rate = true
  }

  for (const [itemId, events] of Object.entries(payload.history || {})) {
    if (!itemId || !Array.isArray(events) || events.length === 0) continue
    await db.serial(async () => {
      const row = (await db.store.get(COLLECTIONS.ebookHistory, itemId)) || { id: itemId, events: [] }
      const merged = mergeHistory(row.events, events)
      if (JSON.stringify(merged) === JSON.stringify(row.events)) return
      await db.store.put(COLLECTIONS.ebookHistory, itemId, { id: itemId, events: merged })
      report.history++
    })
  }

  // The marker is written last: a run that stopped before it is finished (and changes nothing twice) by the next run
  await db.serial(() => db.store.put(COLLECTIONS.readAloud, marker, { done: true, at: now, session: report.session, rate: report.rate }))
  return report
}
