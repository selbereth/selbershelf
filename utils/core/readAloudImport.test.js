/**
 * Tests for the one-time import of the old read-aloud data (utils/core/modules/readAloudImport.js, upgrade step S4). The old values
 * are the ones the old code writes: ttsSession.js persist() (localStorage ttsLastSession, ttsRate), ebookHistory.js
 * addHistoryEvent() (localStorage ebookHistory-<id>) and the native TtsSnapshot.kt session and TtsController.kt rate.
 * Run: npm run test:core
 */
import assert from 'node:assert'
import { readAloudModule, KEY, RATE_KEY, HISTORY_MAX as CORE_HISTORY_MAX } from './modules/readAloud'
import { planSession, planRate, mergeHistory, planAccount, importOldData, markCoreOwned, markerKey, HISTORY_MAX, SESSION_KEY, RATE_KEY as IMPORT_RATE_KEY } from './modules/readAloudImport'

let passed = 0
const test = async (name, fn) => {
  await fn()
  passed++
  console.log('ok    ' + name)
}

const R = 'readAloud'
const SERVER = 'https://abs.example.test'
const DEVICE = {
  lastServerConnectionConfigId: 'cfg-1',
  serverConnectionConfigs: [{ id: 'cfg-1', address: SERVER, userId: 'usr-1', username: 'sam' }]
}
const SIGNED = { id: 'cfg-1', address: SERVER, userId: 'usr-1' }
const NOW = 1_800_000_000_000

/** What ttsSession.js persist() writes to localStorage 'ttsLastSession' (shape as the code builds it; trimmed library item) */
const oldSession = (over = {}) => ({
  libraryItem: { id: 'li_srv1', mediaType: 'book', media: { metadata: { title: 'Dune', authorName: 'Frank Herbert' }, coverPath: '/metadata/items/li_srv1/cover.jpg' } },
  localLibraryItem: null,
  url: SERVER + '/api/items/li_srv1/file/3',
  isLocal: false,
  serverLibraryItemId: 'li_srv1',
  localLibraryItemId: null,
  keepProgress: true,
  userId: 'usr-1',
  serverAddress: SERVER,
  cfi: 'epubcfi(/6/14[chap05]!/4/2/10:0)',
  progress: 13.3,
  rate: 1.5,
  savedAt: 1_700_000_000_000,
  ...over
})

/** The local (downloaded) variant: the ids are the local ones, isLocal true */
const localSession = (over = {}) =>
  oldSession({ isLocal: true, serverLibraryItemId: null, localLibraryItemId: 'loc-9', libraryItem: { id: 'li_srv1', media: { metadata: { title: 'Dune' } } }, ...over })

/** What ebookHistory.js addHistoryEvent() writes to localStorage 'ebookHistory-li_srv1' */
const oldHistory = () => [
  { timestamp: 1_699_000_000_000, name: 'Start', cfi: 'epubcfi(/6/4!/4/2:0)', progress: 0.02 },
  { timestamp: 1_699_500_000_000, name: 'Stop', cfi: 'epubcfi(/6/14[chap05]!/4/2/10:0)', progress: 0.133 }
]

/** A fake db store with the collection/key layout of db.store and the device data */
function fakeDb({ rows = {}, device = DEVICE, failPut = null } = {}) {
  const data = new Map(Object.entries(rows))
  const writes = []
  const db = {
    onSignOut: () => {},
    serial: (fn) => fn(),
    store: {
      list: async (c) => [...data.entries()].filter(([k]) => k.startsWith(c + '/')).map(([, v]) => v),
      get: async (c, id) => {
        const v = data.get(c + '/' + id)
        return v === undefined ? undefined : JSON.parse(JSON.stringify(v))
      },
      put: async (c, id, v) => {
        if (failPut && failPut.match(c, id) && failPut.left-- > 0) throw new Error('disk full')
        writes.push(c + '/' + id)
        data.set(c + '/' + id, JSON.parse(JSON.stringify(v)))
      },
      delete: async (c, id) => data.delete(c + '/' + id)
    },
    methods: { getDeviceData: async () => device }
  }
  return { db, data, writes }
}

// ---- pure planning: the session -------------------------------------------------------------------------------------

await test('a server session of this account maps to the core record: title, place, percent, speed and its time', () => {
  const p = planSession(oldSession(), { signed: SIGNED, coreRecord: null, progressRow: null })
  assert.strictEqual(p.ok, true)
  const r = p.record
  assert.strictEqual(r.serverLibraryItemId, 'li_srv1')
  assert.strictEqual(r.localLibraryItemId, null)
  assert.strictEqual(r.serverConnectionConfigId, 'cfg-1')
  assert.strictEqual(r.title, 'Dune')
  assert.strictEqual(r.author, 'Frank Herbert')
  assert.strictEqual(r.coverPath, '/metadata/items/li_srv1/cover.jpg')
  assert.strictEqual(r.cfi, 'epubcfi(/6/14[chap05]!/4/2/10:0)')
  assert.strictEqual(r.percent, 13.3, 'the old progress is a whole-book percent, as the core record keeps it')
  assert.strictEqual(r.rate, 1.5)
  assert.strictEqual(r.keepProgress, true)
  assert.strictEqual(r.playing, false, 'an imported session is paused')
  assert.strictEqual(r.savedAt, 1_700_000_000_000, 'the old time is kept, so a newer core record wins later')
  assert.deepStrictEqual(r.chapters, [], 'the old session had no chapter list: the core rebuilds it when the book opens')
})

await test('a downloaded book read with no server id maps to the local id and needs no account', () => {
  const p = planSession(localSession(), { signed: null, coreRecord: null, progressRow: null })
  assert.strictEqual(p.ok, true)
  assert.strictEqual(p.record.localLibraryItemId, 'loc-9')
  assert.strictEqual(p.record.serverConnectionConfigId, null, 'nobody signed in: the core keeps a record without an account')
})

await test('a session with no usable place, no book or no time is not imported', () => {
  assert.strictEqual(planSession(null, {}).ok, false)
  assert.strictEqual(planSession(oldSession({ cfi: '' }), { signed: SIGNED }).ok, false)
  assert.strictEqual(planSession(oldSession({ cfi: 'chapter-5' }), { signed: SIGNED }).ok, false, 'a cfi is an epubcfi')
  assert.strictEqual(planSession(oldSession({ libraryItem: null }), { signed: SIGNED }).ok, false)
  assert.strictEqual(planSession(oldSession({ savedAt: undefined }), { signed: SIGNED }).ok, false)
})

// ---- the account check ----------------------------------------------------------------------------------------------

await test('a session of another server account is not imported (another address or another user)', () => {
  const otherServer = planSession(oldSession({ serverAddress: 'https://other.example.test' }), { signed: SIGNED })
  assert.strictEqual(otherServer.ok, false)
  assert.strictEqual(otherServer.reason, 'another account')
  const otherUser = planSession(oldSession({ userId: 'usr-2' }), { signed: SIGNED })
  assert.strictEqual(otherUser.ok, false)
  assert.strictEqual(otherUser.reason, 'another account')
  const local = planSession(localSession({ userId: 'usr-2' }), { signed: SIGNED })
  assert.strictEqual(local.ok, false, 'a downloaded book of another user is not imported either')
})

await test('a server session cannot be attached when nobody is signed in, or when the old account cannot be checked', () => {
  assert.strictEqual(planSession(oldSession(), { signed: null }).ok, false)
  const unchecked = planSession(oldSession({ serverAddress: undefined, userId: undefined }), { signed: SIGNED })
  assert.strictEqual(unchecked.ok, false, 'no address to compare: not imported')
  assert.strictEqual(planAccount(oldSession(), SIGNED).ok, true)
})

// ---- never overwrite newer core data, never move a saved position back -------------------------------------------------

await test('a core record that is newer or equal (same time) is kept: the import never overwrites it', () => {
  const newer = planSession(oldSession(), { signed: SIGNED, coreRecord: { savedAt: 1_700_000_000_001 } })
  assert.strictEqual(newer.ok, false)
  assert.strictEqual(newer.reason, 'the core has a newer session')
  assert.strictEqual(planSession(oldSession(), { signed: SIGNED, coreRecord: { savedAt: 1_700_000_000_000 } }).ok, false)
  const older = planSession(oldSession(), { signed: SIGNED, coreRecord: { savedAt: 1_699_999_999_999 } })
  assert.strictEqual(older.ok, true, 'an older core record is replaced by the newer old session')
})

await test('a device progress newer than the old session is not moved back by the import', () => {
  const p = planSession(oldSession(), { signed: SIGNED, progressRow: { lastUpdate: 1_700_000_000_500 } })
  assert.strictEqual(p.ok, false)
  assert.strictEqual(p.reason, 'the saved position is newer')
  assert.strictEqual(planSession(oldSession(), { signed: SIGNED, progressRow: { lastUpdate: 1_699_000_000_000 } }).ok, true)
})

// ---- speed -------------------------------------------------------------------------------------------------------------

await test('the speed: the old speed setting wins, then the native preference, then the speed of the old session', () => {
  // ttsSession.js setRate writes localStorage 'ttsRate' as String(rate); TtsController.saveRate writes the float 'rate'
  assert.strictEqual(planRate({ values: [Number('1.7'), 1.2, 1.5], coreRate: undefined }).rate, 1.7)
  assert.strictEqual(planRate({ values: [null, 1.2, 1.5], coreRate: undefined }).rate, 1.2)
  assert.strictEqual(planRate({ values: [0, 0, 1.5], coreRate: undefined }).rate, 1.5)
  assert.strictEqual(planRate({ values: [null, 0, 0], coreRate: undefined }), null, 'nothing was ever set: no speed is written')
  assert.strictEqual(planRate({ values: [1.7], coreRate: 1 }), null, 'a speed the core already has is kept')
})

// ---- history -----------------------------------------------------------------------------------------------------------

await test('the history of a book is merged: old events and core events both kept, oldest first, no duplicates', () => {
  const core = [{ timestamp: 1_699_800_000_000, name: 'Start', cfi: 'epubcfi(/6/20!/4)', progress: 0.3 }]
  const merged = mergeHistory(core, oldHistory())
  assert.deepStrictEqual(
    merged.map((e) => e.timestamp),
    [1_699_000_000_000, 1_699_500_000_000, 1_699_800_000_000]
  )
  const again = mergeHistory(merged, oldHistory())
  assert.deepStrictEqual(again, merged, 'merging the same old events again changes nothing')
  assert.strictEqual(HISTORY_MAX, CORE_HISTORY_MAX, 'the same cap as the core history (readAloud.js)')
  const many = Array.from({ length: 130 }, (_, i) => ({ timestamp: i + 1, name: 'Jump', cfi: 'epubcfi(/6/' + i + ')', progress: null }))
  assert.strictEqual(mergeHistory([], many).length, HISTORY_MAX, 'at most the newest events are kept')
  assert.strictEqual(mergeHistory([], [{ timestamp: 1, name: 'x', cfi: 'not-a-cfi' }]).length, 0, 'an event without an epubcfi is dropped')
})

// ---- the whole import against the store -------------------------------------------------------------------------------

await test('the import writes the session, the speed and the history, then its marker; a second run does nothing', async () => {
  const s = fakeDb()
  const payload = { session: oldSession(), rate: 1.7, history: { 'li_srv1': oldHistory() } }
  const first = await importOldData({ db: s.db, source: 'web', payload, device: DEVICE, now: NOW })
  assert.strictEqual(first.session, 'written')
  assert.strictEqual(s.data.get(R + '/' + SESSION_KEY).cfi, 'epubcfi(/6/14[chap05]!/4/2/10:0)')
  assert.strictEqual(s.data.get(R + '/' + IMPORT_RATE_KEY).rate, 1.7)
  assert.strictEqual(s.data.get('ebookHistory/li_srv1').events.length, 2)
  assert.strictEqual(s.data.get(R + '/' + markerKey('web')).done, true)
  const before = JSON.stringify([...s.data.entries()])
  const second = await importOldData({ db: s.db, source: 'web', payload: { session: oldSession({ cfi: 'epubcfi(/6/2!/4)' }), rate: 0.5, history: { 'li_srv1': oldHistory() } }, device: DEVICE, now: NOW + 1 })
  assert.strictEqual(second.done, true, 'the marker is there: nothing is read again')
  assert.strictEqual(JSON.stringify([...s.data.entries()]), before, 'the store is unchanged by a second run')
})

await test('a crash half way: the marker is written last, so a run that died before it is finished by the next run without duplicates', async () => {
  const s = fakeDb({ failPut: { left: 1, match: (c, id) => c === 'ebookHistory' || id === 'import.web' } })
  const payload = { session: oldSession(), rate: 1.7, history: { 'li_srv1': oldHistory() } }
  // the history write fails: the run stops after the session and the speed were written, before the marker
  await assert.rejects(importOldData({ db: s.db, source: 'web', payload, device: DEVICE, now: NOW }), /disk full/)
  assert.strictEqual(s.data.has(R + '/' + markerKey('web')), false, 'no marker yet')
  assert.strictEqual(s.data.has(R + '/' + SESSION_KEY), true)
  const snapshot = JSON.stringify([...s.data.entries()])
  const next = await importOldData({ db: s.db, source: 'web', payload, device: DEVICE, now: NOW + 5 })
  assert.strictEqual(next.session, 'the core has a newer session', 'the session written before the crash is not written twice')
  assert.strictEqual(s.data.get('ebookHistory/li_srv1').events.length, 2, 'the history is not doubled')
  assert.strictEqual(s.data.get(R + '/' + markerKey('web')).done, true)
  // the session and the speed written before the crash are the same after the next run (not written again)
  const keep = (entries) => JSON.stringify(entries.filter(([k]) => k === R + '/' + SESSION_KEY || k === R + '/' + IMPORT_RATE_KEY))
  assert.strictEqual(keep([...s.data.entries()]), keep(JSON.parse(snapshot)))
})

await test('an import of a session of another account writes no session but still writes the speed and marks the source done', async () => {
  const s = fakeDb()
  const r = await importOldData({ db: s.db, source: 'web', payload: { session: oldSession({ userId: 'usr-2' }), rate: 1.3, history: {} }, device: DEVICE, now: NOW })
  assert.strictEqual(r.session, 'another account')
  assert.strictEqual(s.data.has(R + '/' + SESSION_KEY), false)
  assert.strictEqual(s.data.get(R + '/' + IMPORT_RATE_KEY).rate, 1.3, 'the speed is not an account fact: it is kept')
})

// ---- the core module: the native part at start (watch, no screen) and the command for the screen ------------------------

/** A readAloud module with a fake bridge: the flags, the `tts` connector (native snapshot and speed) and the served commands */
async function harness({ coreRead = false, coreReadBefore = false, seed = {}, native = {} } = {}) {
  const dbx = fakeDb({ rows: seed })
  const handlers = new Map()
  const calls = []
  const bridge = {
    call: async (connector, method, args = {}) => {
      calls.push(connector + '.' + method)
      if (connector === 'system' && method === 'flags') return { coreRead, coreReadBefore }
      if (connector === 'tts' && method === 'getSnapshot') {
        if (native.failSnapshot) throw new Error('no connector: tts')
        return { session: native.session === undefined ? null : native.session }
      }
      if (connector === 'tts' && method === 'getRate') {
        if (native.failRate) throw new Error('no connector: tts')
        return { rate: native.rate === undefined ? 0 : native.rate }
      }
      if (connector === 'readAloud') return {}
      throw new Error('unexpected ' + connector + '.' + method)
    },
    serve: (c, name, fn) => handlers.set(c + '/' + name, fn),
    on: () => () => {}
  }
  const logs = []
  const mod = readAloudModule(bridge, {
    db: dbx.db,
    progress: { updateMedia: async () => ({}) },
    // The book does not open in these tests (a preview that fails is not a restore failure)
    ebook: { open: async () => Promise.reject(new Error('no book in this test')) },
    now: () => NOW,
    log: (m) => logs.push(m),
    setTimer: () => ({}),
    clearTimer: () => {},
    tts: null,
    emitToUi: () => {}
  })
  await mod.start()
  return { mod, dbx, handlers, calls, logs }
}

await test('the watch case: the native session and speed are imported at core start with no screen and the switch off', async () => {
  // TtsSnapshot.kt session JSON (TtsSnapshot.session, written by ttsSession.saveNativeSnapshot) and TtsController.saveRate
  const session = JSON.stringify(oldSession({ savedAt: 1_700_000_100_000 }))
  const t = await harness({ coreRead: false, native: { session, rate: 1.25 } })
  assert.strictEqual(t.dbx.data.get(R + '/' + SESSION_KEY).savedAt, 1_700_000_100_000)
  assert.strictEqual(t.dbx.data.get(R + '/' + IMPORT_RATE_KEY).rate, 1.25)
  assert.strictEqual(t.dbx.data.get(R + '/' + markerKey('native')).done, true)
  assert.strictEqual(t.mod.state().active, false, 'nothing is read or previewed with the switch off')
  assert.strictEqual(t.dbx.data.has('readAloud/' + KEY) || t.dbx.data.has(R + '/' + KEY), true)
})

await test('with the switch on, the imported session is restored at start, paused, at its place and at the imported speed', async () => {
  const session = JSON.stringify(oldSession({ savedAt: 1_700_000_100_000 }))
  const t = await harness({ coreRead: true, native: { session, rate: 1.25 } })
  const st = t.mod.state()
  assert.strictEqual(st.restored, true)
  assert.strictEqual(st.playing, false)
  assert.strictEqual(st.rate, 1.25)
})

await test('no native snapshot and no speed: nothing is imported, the source is marked done, and a second start does not read it again', async () => {
  const t = await harness({ native: { session: null, rate: 0 } })
  assert.strictEqual(t.dbx.data.get(R + '/' + markerKey('native')).done, true)
  assert.strictEqual(t.dbx.data.has(R + '/' + SESSION_KEY), false)
  assert.strictEqual(t.dbx.data.has(R + '/' + IMPORT_RATE_KEY), false)
})

await test('no native connector (iOS): the read fails, nothing is marked, and the import waits for the next start without an error', async () => {
  const t = await harness({ native: { failSnapshot: true, failRate: true } })
  assert.strictEqual(t.dbx.data.has(R + '/' + markerKey('native')), false, 'not done: it is read again later')
  assert.ok(t.logs.some((l) => /not readable/.test(l)), 'the failure is logged')
})

await test('the screen command: readAloud.importDone answers the marker, readAloud.importOld imports with the switch off', async () => {
  const t = await harness({ coreRead: false, native: { session: null, rate: 0 } })
  const done = await t.handlers.get('core/readAloud.importDone')({ source: 'web' })
  assert.strictEqual(done.done, false)
  const payload = { source: 'web', session: oldSession({ savedAt: 1_700_000_200_000 }), rate: 1.7, history: { 'li_srv1': oldHistory() } }
  const r = await t.handlers.get('core/readAloud.importOld')(payload)
  assert.strictEqual(r.session, 'written')
  assert.strictEqual(t.dbx.data.get(R + '/' + SESSION_KEY).savedAt, 1_700_000_200_000)
  assert.strictEqual(t.dbx.data.get(R + '/' + IMPORT_RATE_KEY).rate, 1.7)
  const again = await t.handlers.get('core/readAloud.importOld')(payload)
  assert.strictEqual(again.done, true, 'the second call does nothing')
  assert.strictEqual((await t.handlers.get('core/readAloud.importDone')({ source: 'web' })).done, true)
})

await test('iOS: an earlier done mark for web does not stop the web-ios import, and the imported speed is the live one', async () => {
  // A build before this one may have marked 'web' done (the old path was live then): iOS has its own marker, so it still imports
  const t = await harness({ coreRead: true, seed: { [R + '/' + markerKey('web')]: { done: true, at: 1 } }, native: { session: null, rate: 0 } })
  assert.strictEqual(t.mod.state().rate, 1, 'no speed yet')
  const r = await t.handlers.get('core/readAloud.importOld')({ source: 'web-ios', session: oldSession({ savedAt: 1_700_000_300_000 }), rate: 1.6, history: {} })
  assert.strictEqual(r.session, 'written')
  assert.strictEqual(t.dbx.data.get(R + '/' + IMPORT_RATE_KEY).rate, 1.6)
  assert.strictEqual(t.mod.state().rate, 1.6, 'the live speed is the imported one')
  assert.strictEqual(t.dbx.data.get(R + '/' + markerKey('web-ios')).done, true)
  assert.strictEqual((await t.handlers.get('core/readAloud.importDone')({ source: 'web-ios' })).done, true)
  // A newer core speed is kept: the second source does not overwrite it
  t.dbx.data.set(R + '/' + IMPORT_RATE_KEY, { rate: 2 })
  await t.handlers.get('core/readAloud.importOld')({ source: 'web', session: null, rate: 0.5, history: {} })
  assert.strictEqual(t.dbx.data.get(R + '/' + IMPORT_RATE_KEY).rate, 2)
})

await test('an upgrade from the switch (the core owned read-aloud before): the old native values are not read, both sources are marked done, nothing is written', async () => {
  const session = JSON.stringify(oldSession({ savedAt: 1_700_000_100_000 }))
  const t = await harness({ coreRead: true, coreReadBefore: true, native: { session, rate: 1.25 } })
  assert.strictEqual(t.dbx.data.has(R + '/' + SESSION_KEY), false, 'an old session does not come back over what the core dropped')
  assert.strictEqual(t.dbx.data.has(R + '/' + IMPORT_RATE_KEY), false)
  assert.ok(!t.calls.includes('tts.getSnapshot') && !t.calls.includes('tts.getRate'), 'the native values are not read')
  assert.strictEqual(t.dbx.data.get(R + '/' + markerKey('native')).session, 'core-owned')
  assert.strictEqual(t.dbx.data.get(R + '/' + markerKey('web')).done, true, 'the screen import is done too: the screen does not send its values')
  assert.strictEqual((await t.handlers.get('core/readAloud.importDone')({ source: 'web' })).done, true)
})

await test('markCoreOwned keeps a source that was already imported and writes nothing else', async () => {
  const s = fakeDb({ rows: {} })
  await markCoreOwned({ db: s.db, now: NOW })
  assert.strictEqual(s.data.get(R + '/' + markerKey('native')).done, true)
  assert.strictEqual(s.data.get(R + '/' + markerKey('web')).done, true)
  assert.strictEqual(s.data.has(R + '/' + SESSION_KEY), false)
  assert.strictEqual(s.data.has(R + '/' + IMPORT_RATE_KEY), false)
})

await test('the constants used by the import are the ones the read-aloud module stores under', () => {
  assert.strictEqual(SESSION_KEY, KEY)
  assert.strictEqual(IMPORT_RATE_KEY, RATE_KEY)
})

console.log(`readAloudImport: ${passed} ok`)
