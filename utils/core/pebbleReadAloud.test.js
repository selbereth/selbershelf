/**
 * The watch's read-aloud answers through the real core modules: the hub (utils/pebble/hub.js) runs inside pebble.js, and pebble.js
 * talks to the real readAloud.js session. Only native (the readAloud connector, the player, the pebble connector) and the EPUB book
 * are fakes. Covers the chapter skip answered before it is applied, a restored session after the app was gone (its saved chapter, and
 * no book opened at startup), a slow or failing primitive, and the other commands' answers. Run: npm run test:core
 */
import assert from 'node:assert'
import { createBridge } from './bridge'
import { pebbleModule } from './modules/pebble'
import { readAloudModule } from './modules/readAloud'
import { serverPlaceModule, isFurther } from './modules/serverPlace'
import { progressModule } from './modules/progress'
import { syncModule } from './modules/sync'
import { localMediaProgressId } from './modules/dbRules'
import { ebookSentencesModule } from './modules/ebookSentences'
import { EpubCFI } from 'epubjs'
import { realEpubBook, realCfi, realSentence } from './testing/realEpub'
import { CMD, KEY, KIND, LEVEL, STATE } from '../pebble/protocol'

const N = 300
// Sentences 0-149 are in chapter 1 (spine 1), 150-299 in chapter 2 (spine 2). The cfi of sentence i is 'c' + i
const SENTENCES = Array.from({ length: N }, (_, i) => ({ text: 'Sentence ' + i + '.', cfi: 'c' + i, spine: i < 150 ? 1 : 2 }))
const CHAPTERS = [
  { id: 'c1', title: 'One', spine: 1, href: 'a' },
  { id: 'c2', title: 'Two', spine: 2, href: 'b' }
]
/** The base of the test clock (ms): a real epoch-like value, so the watch's hello is never inside its dedupe window */
const BASE = 1_000_000
const DEVICE = { serverConnectionConfigs: [{ id: 'cfg-1', address: 'http://a', token: 't' }], lastServerConnectionConfigId: 'cfg-1', lastPlaybackSession: null }
const NAME = Object.fromEntries(Object.entries(KEY).map(([name, k]) => [k.id, name[0].toLowerCase() + name.slice(1)]))
const settle = async () => {
  for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r))
}
const within = (promise, ms, what) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(what + ' was not answered within ' + ms + ' ms')), ms)
    promise.then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); reject(e) })
  })

/** A fake EPUB book: the locations are known, the book is opened (and counted) when the core asks for it */
function fakeEbook() {
  const opens = []
  return {
    opens,
    async open(args) {
      opens.push(args)
      return {
        closed: false,
        spineOf: (cfi) => (SENTENCES.find((s) => s.cfi === cfi) || { spine: 0 }).spine,
        percentOf: (cfi) => (cfi ? (Number(cfi.slice(1)) + 1) / N : null),
        percentOfSpine: (spine) => (SENTENCES.findIndex((s) => s.spine === spine) + 1) / N,
        cfiFromPercent: (f) => 'c' + Math.min(N - 1, Math.round(f * N) - 1),
        compare: (a, b) => Number(a.slice(1)) - Number(b.slice(1)),
        chapters: () => CHAPTERS,
        earlier: async function* () {},
        close() {
          this.closed = true
        },
        sentences(o = {}) {
          const k = o.startCfi ? SENTENCES.findIndex((s) => s.cfi === o.startCfi) : o.startAtSpine ? SENTENCES.findIndex((s) => s.spine === o.startSpine) : -1
          const from = k < 0 ? Math.max(0, SENTENCES.findIndex((s) => s.spine === o.startSpine)) : k
          return (async function* () {
            for (let i = Math.max(0, from - 2); i < N; i++) {
              yield { id: i, text: SENTENCES[i].text, cfi: SENTENCES[i].cfi, spine: SENTENCES[i].spine, paragraph: Math.floor(i / 5) + 1, ...(i === from ? { atStart: true } : {}) }
            }
          })()
        }
      }
    }
  }
}

/**
 * One app process: the native side, the core's read-aloud and the core's pebble (the hub). `store` is the core's database, which is
 * what survives the app being gone: a second process on the same store is the app started again.
 */
function process_({ store = new Map(), clock = { t: BASE }, device = null, emitOnPause = true, holdImport = false, ebook = null, api: apiOver = null, live = null, connected = true, libraryId = null, localBooks = [] } = {}) {
  if (live) apiOver = live.api
  // holdImport: the native read of the old read-aloud data does not answer until `releaseImport()` (the start of the core waits for it)
  let releaseImport = () => {}
  const importHeld = holdImport ? new Promise((resolve) => { releaseImport = resolve }) : null
  const w = {
    sent: [], calls: [], restarts: [], connected, hangRestart: false, failRestart: false, ebook: ebook || fakeEbook(), releaseImport: () => releaseImport(), clock,
    device: { ...DEVICE, ...(device || {}) }, // the device record: lastPlaybackSession is what the watch's audiobook is read from
    ui: [],
    player: { live: false, loaded: false, idle: false, session: null }
  }
  const answer = async (connector, method, args) => {
    if (connector === 'system') return method === 'flags' ? { coreRead: true } : { connected: w.connected }
    if (connector === 'tts' && importHeld) await importHeld
    if (connector === 'readAloud') {
      w.calls.push(method)
      if (method === 'restart') w.restarts.push(args)
      if (method === 'restart' && w.hangRestart) return new Promise(() => {})
      if (method === 'restart' && w.failRestart) throw new Error('native refused restart')
      if (method === 'play' && w.hangPlay) return new Promise(() => {})
      return {}
    }
    if (connector === 'player') {
      w.calls.push('player.' + method)
      if (method === 'bind') return { live: w.player.live }
      if (method === 'getState') return w.player
      // The native player reports what it did, on the device clock, as the phone does (PlayerConnector.emitState)
      if (method === 'playPause' || method === 'pauseService' || method === 'playService') {
        const playing = method === 'playService' ? true : method === 'pauseService' ? false : !w.player.lazyPlaying
        // As the phone reports it: a change of the playing state only (ExoPlayer's onIsPlayingChanged), not a repeated pause
        const changed = w.player.lazyPlaying !== playing
        w.player.lazyPlaying = playing
        if (emitOnPause && changed) emit(playing ? 'playing' : 'paused')
      }
      return {}
    }
    if (connector === 'pebble') {
      if (method === 'savedRate') return 1
      if (method === 'device.volume') return 0
      if (method === 'pebble.send') { w.sent.push(args.items); return {} }
      if (method === 'local.books') return localBooks
      if (method === 'api.lastLibraryId') return libraryId || '' // no library: an empty answer (null would be read as {})
      return {}
    }
    return {}
  }
  const transport = {
    call(connector, method, argsJson, id) {
      Promise.resolve()
        .then(() => answer(connector, method, JSON.parse(argsJson)))
        .then((r) => bridge.handleReply(id, true, JSON.stringify(r ?? {})), (e) => bridge.handleReply(id, false, e.message))
    },
    answerUp() {},
    ready() {}
  }
  const bridge = createBridge(transport)
  const emit = (reason) => bridge.handleEvent('player', 'state', JSON.stringify({ reason, playing: reason === 'playing', positionSec: w.player.positionSec || 0 }), clock.t)
  const db = {
    onSignOut: () => {},
    serial: (fn) => fn(),
    store: {
      list: async (c) => [...store.entries()].filter(([k]) => k.startsWith(c + '/')).map(([, v]) => v),
      get: async (c, id) => store.get(c + '/' + id) ?? null,
      put: async (c, id, v) => { store.set(c + '/' + id, JSON.parse(JSON.stringify(v))) },
      delete: async (c, id) => { store.delete(c + '/' + id) }
    },
    methods: {
      getDeviceData: async () => w.device,
      getLocalLibraryItem: async () => ({}),
      // the restart of a finished book (readAloud.js restartedFinished): the device's row is unfinished
      setLocalMediaProgressFinished: async ({ localLibraryItemId, isFinished }) => {
        const key = 'localMediaProgress/' + localMediaProgressId(localLibraryItemId, null)
        const row = { ...(store.get(key) || {}), isFinished, progress: isFinished ? 1 : 0, lastUpdate: clock.t }
        store.set(key, row)
        return { localMediaProgress: row }
      },
      // the device's progress row is kept (the decision of a held place reads it back)
      updateLocalEbookProgress: async (a) => {
        const key = 'localMediaProgress/' + localMediaProgressId(a.localLibraryItemId, null)
        const prev = store.get(key) || {}
        const row = { ...prev, id: localMediaProgressId(a.localLibraryItemId, null), libraryItemId: prev.libraryItemId || 'li1', ebookLocation: a.ebookLocation, ebookProgress: a.ebookProgress, lastUpdate: clock.t, serverConnectionConfigId: prev.serverConnectionConfigId || 'cfg-1' }
        store.set(key, row)
        return { localMediaProgress: row }
      }
    }
  }
  const timers = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t }
  const api = apiOver || { resolveServer: async () => null, request: async () => ({ error: 'offline' }) }
  const progress = progressModule(bridge, { api, db })
  // The held place (serverPlace.js) as the core wires it: the real progress module, and readAloud decides the answer
  const serverPlace = serverPlaceModule(bridge, { db, progress, now: () => clock.t, log: () => {}, setTimer: timers, clearTimer: clearTimeout, ready: () => readAloud.ready(), enabled: () => readAloud.enabled() })
  const readAloud = readAloudModule(bridge, { db, progress, ebook: w.ebook, now: () => clock.t, log: () => {}, setTimer: timers, clearTimer: clearTimeout, tts: null, emitToUi: (event, data) => { w.ui.push({ event, data }) }, serverPlace })
  readAloud.start()
  serverPlace.start()
  const mod = pebbleModule(bridge, { api, server: {}, db, readAloud, log: () => {}, sleep: async () => {}, applyWaitMs: 50, now: () => clock.t })
  return { w, bridge, mod, readAloud, serverPlace, progress, db, api, store, clock, ready: async () => { await readAloud.ready(); await settle() }, emit: (reason) => emit(reason) }
}

/** The watch's command, as the native side hands it to the core (`run` is the entry point the core serves) */
const command = (p, c) => within(p.mod.run('handle', [{ [KEY.Command.id]: c }]), 3000, 'command ' + c)

// ---- a book started from the watch with no screen: the real ebook handle (the stand-in EPUB of readAloud.test.js), and the server ----
/** The server's answers the watch's book list and start ask for; a missing endpoint is the 404 the server gives */
const LIBRARY = { libraries: [{ id: 'lib1', mediaType: 'book' }] }
const SHELVES = { value: [{ type: 'book', label: 'Continue', entities: [{ id: 'li1', mediaType: 'book', media: { metadata: { title: 'Dune' }, numTracks: 0, ebookFormat: 'epub' } }] }] }
/** What api.js answers for a failed request: the error text and the HTTP status */
const NOT_FOUND = { error: 'Unexpected code 404', status: 404 }
const SERVER_ERROR = { error: 'Unexpected code 500', status: 500 }
const LOCAL_EPUB = { id: 'd1', libraryItemId: 'li1', title: 'Dune', hasAudio: false, hasEpub: true }
/** The core's api: the server's progress for li1 is `progress` (a result of api.request); the library and shelves are as above */
function serverApi(progress) {
  const routes = { '/api/libraries': LIBRARY, '/api/libraries/lib1/personalized?minified=1': SHELVES, '/api/me/progress/li1': progress }
  return {
    resolveServer: async () => ({ address: 'http://a', token: 't', serverConnectionConfigId: 'cfg-1' }),
    request: async ({ endpoint }) => routes[endpoint] || NOT_FOUND
  }
}
/**
 * A server that can be down, and whose answers can change while the test runs: its progress for li1 (`progress`), its /api/me
 * (`me`), and every PATCH it gets (`patches`). `down` makes every request fail as a connection error (no status).
 */
function liveServer({ progress = NOT_FOUND, down = false } = {}) {
  const s = { progress, down, me: { mediaProgress: [] }, patches: [], calls: [] }
  s.api = {
    resolveServer: async () => ({ address: 'http://a', token: 't', serverConnectionConfigId: 'cfg-1' }),
    request: async ({ method = 'GET', endpoint, payload }) => {
      s.calls.push(method + ' ' + endpoint)
      if (s.down) return { error: 'offline' }
      if (method === 'PATCH') {
        s.patches.push({ endpoint, payload })
        return {}
      }
      const routes = { '/api/libraries': LIBRARY, '/api/libraries/lib1/personalized?minified=1': SHELVES, '/api/me': s.me, '/api/me/progress/li1': s.progress }
      return routes[endpoint] || NOT_FOUND
    }
  }
  return s
}
/** The server's place-holding answer for li1 that is further than the device's (a real book position) */
const FURTHER = { ebookLocation: realCfi(1, 10), ebookProgress: 0.3, lastUpdate: BASE + 500, currentTime: 0 }
/** The device's own place of the downloaded book d1, saved before the start */
const DEVICE_PLACE = { id: localMediaProgressId('d1', null), libraryItemId: 'li1', localLibraryItemId: 'd1', ebookLocation: realCfi(0, 3), ebookProgress: 0.01, lastUpdate: BASE - 100, serverConnectionConfigId: 'cfg-1' }
const placesPushed = (live) => live.patches.filter((p) => p.payload && Object.prototype.hasOwnProperty.call(p.payload, 'ebookLocation'))
/** The network says the phone is connected again (the core's system/network event) */
const reconnect = (p) => p.bridge.handleEvent('system', 'network', JSON.stringify({ connected: true, metered: false }), p.clock.t)

/** The EPUB the watch opens: the real handle (ebookSentences.js) over the stand-in book, with the saved place the core asks for */
const realBook = () => ({
  open: async (args, opts = {}) => ebookSentencesModule(null, { api: null }).handleOf(realEpubBook(), { savedLocations: opts.savedLocations || null, compareCfi: (a, b) => new EpubCFI().compare(a, b) })
})
/** The watch opens the list (the shelves are loaded from the server, or the downloads) */
async function watchBrowse(p) {
  await within(p.mod.run('handle', [{ [KEY.Command.id]: CMD.BROWSE, [KEY.ListLevel.id]: LEVEL.SHELVES, [KEY.ArgItem.id]: 0 }]), 3000, 'browse')
}
/** The watch starts the book at (shelf, item) in its EPUB format, then the test lets the core settle */
async function watchStart(p, shelf = 0, item = 0) {
  await within(p.mod.run('handle', [{ [KEY.Command.id]: CMD.START_BOOK, [KEY.ArgShelf.id]: shelf, [KEY.ArgItem.id]: item, [KEY.ArgFormat.id]: 255 }]), 3000, 'start')
  await settle()
}
/** The watch opens the list, then starts the first book in it */
async function startBookFromWatch(p, shelf = 0, item = 0) {
  await watchBrowse(p)
  await watchStart(p, shelf, item)
}
/** The last status the watch was sent, by name */
function lastStatus(w) {
  const items = w.sent.filter((items) => items.some(([id]) => id === KEY.State.id)).pop()
  assert.ok(items, 'a status was sent')
  return Object.fromEntries(items.map(([id, , v]) => [NAME[id], v]))
}
const sentCount = (w) => w.sent.filter((items) => items.some(([id]) => id === KEY.State.id)).length

// --- Which book the watch shows and controls: the one used last (audiobook or read-aloud), in every case below ---

/** An audiobook as the native player reports it when it is loaded (playing or paused as the test says) */
const BOOK_A = { live: true, loaded: true, idle: false, lazyPlaying: true, positionSec: 10, session: { displayTitle: 'Book A', duration: 3600, chapters: [] } }
/** The device record's audiobook session, as the Kotlin side keeps it: its updatedAt is the time the session was made (a server session: the server's clock) */
const staleSession = (updatedAt) => ({ displayTitle: 'Book A', duration: 3600, chapters: [], currentTime: 10, updatedAt, libraryItemId: 'li-a', localLibraryItem: null, serverConnectionConfigId: 'cfg-1' })

/** The audiobook is playing (the player loaded it and started it at `at`) */
async function audioPlaying(p, at) {
  p.clock.t = at
  p.w.player = { ...BOOK_A, lazyPlaying: true }
  p.emit('playing')
  await settle()
}
/** Read-aloud is started on the book (a fresh session, playing) at `at` */
async function readAloudStarted(p, at) {
  p.clock.t = at
  if (p.w.player.live && p.w.player.lazyPlaying) { // starting read-aloud pauses the audiobook (the hub does it, and the phone reports it)
    p.w.player.lazyPlaying = false
    p.emit('paused')
  }
  await p.readAloud.startFresh({ localLibraryItemId: 'd1', title: 'Dune', cfi: 'c10', serverConnectionConfigId: 'cfg-1' })
  await settle()
}
async function readAloudPaused(p, at) {
  p.clock.t = at
  await p.readAloud.pause()
  await settle()
}
const statusNow = async (p) => p.mod.run('status')

const lastUsedTests = {
  'last used: audiobook playing after a read-aloud is the one shown and playing': async () => {
    const p = process_({ clock: { t: BASE }, device: { lastPlaybackSession: staleSession(BASE + 100) } })
    await p.ready()
    await readAloudStarted(p, BASE + 200)
    await readAloudPaused(p, BASE + 210)
    await audioPlaying(p, BASE + 300)
    const s = await statusNow(p)
    assert.equal(s.kind, KIND.AUDIO, 'the audiobook was used last')
    assert.equal(s.state, STATE.PLAYING)
    assert.equal(s.title, 'Book A')
  },

  'last used: read-aloud playing after an audiobook is the one shown and playing': async () => {
    const p = process_({ clock: { t: BASE }, device: { lastPlaybackSession: staleSession(BASE + 100) } })
    await p.ready()
    await audioPlaying(p, BASE + 100)
    await readAloudStarted(p, BASE + 200)
    const s = await statusNow(p)
    assert.equal(s.kind, KIND.EPUB, 'read-aloud was started last')
    assert.equal(s.state, STATE.PLAYING)
  },

  // The reported bug (1): the audiobook is paused from the watch, the next status showed the stale read-aloud.
  // The audiobook's stamp was its session's (made when it was loaded), so a read-aloud used after the load outranked the pause.
  'last used: an audiobook paused from the watch is shown paused, not the read-aloud used before the pause': async () => {
    const p = process_({ clock: { t: BASE }, device: { lastPlaybackSession: staleSession(BASE + 100) } })
    await p.ready()
    await audioPlaying(p, BASE + 100)
    await readAloudStarted(p, BASE + 200)
    await readAloudPaused(p, BASE + 210)
    await audioPlaying(p, BASE + 250) // the audiobook is played again on the phone, after the read-aloud
    p.clock.t = BASE + 300
    await command(p, CMD.PLAY_PAUSE) // the audiobook is playing, so this pauses it
    await settle()
    const s = await statusNow(p)
    assert.equal(s.kind, KIND.AUDIO, 'the audiobook was paused last')
    assert.equal(s.state, STATE.PAUSED)
    assert.equal(s.title, 'Book A')
  },

  // The same pause when the phone reports it late: the watch's own pause is the use, so it counts without the event
  'last used: the watch pauses the audiobook and the phone reports nothing: the audiobook is still the one shown': async () => {
    const p = process_({ clock: { t: BASE }, device: { lastPlaybackSession: staleSession(BASE + 100) }, emitOnPause: false })
    await p.ready()
    await audioPlaying(p, BASE + 100)
    await readAloudStarted(p, BASE + 200)
    await readAloudPaused(p, BASE + 210)
    await audioPlaying(p, BASE + 250) // the audiobook is played again on the phone, after the read-aloud
    p.clock.t = BASE + 300
    await command(p, CMD.PLAY_PAUSE)
    await settle()
    const s = await statusNow(p)
    assert.equal(s.kind, KIND.AUDIO)
    assert.equal(s.state, STATE.PAUSED)
  },

  // The watch's app closed and opened again (its UI closed): the book used last is still the one shown
  'last used: the watch app closed and opened again shows the audiobook paused last': async () => {
    const p = process_({ clock: { t: BASE }, device: { lastPlaybackSession: staleSession(BASE + 100) } })
    await p.ready()
    await audioPlaying(p, BASE + 100)
    await readAloudStarted(p, BASE + 200)
    await readAloudPaused(p, BASE + 210)
    await audioPlaying(p, BASE + 250) // the audiobook is played again on the phone, after the read-aloud
    p.clock.t = BASE + 300
    await command(p, CMD.PLAY_PAUSE)
    await settle()
    await p.mod.run('closed')
    const s = await statusNow(p)
    assert.equal(s.kind, KIND.AUDIO, 'after the watch app closed, the audiobook paused last is still shown')
    assert.equal(s.state, STATE.PAUSED)
  },

  // The reported bug (2): after a force-stop the hello showed the audiobook, not the read-aloud played just before.
  // The audiobook's stamp came from the server's clock (its session was made on the server), read-aloud's from the phone's:
  // with the server's clock ahead, the older use won. Both are on the device clock now, and the stamps survive the process.
  'last used: after a force-stop the read-aloud used last is the one shown (the server clock is ahead of the phone)': async () => {
    const store = new Map()
    const p1 = process_({ store, clock: { t: BASE }, device: { lastPlaybackSession: staleSession(BASE + 900) } })
    await p1.ready()
    await audioPlaying(p1, BASE + 100)
    await readAloudStarted(p1, BASE + 200)
    await readAloudPaused(p1, BASE + 210)
    // the app is force-stopped and started again on the same database
    const p2 = process_({ store, clock: { t: BASE + 400 }, device: { lastPlaybackSession: staleSession(BASE + 900) } })
    await p2.ready()
    const s = await statusNow(p2)
    assert.equal(s.kind, KIND.EPUB, 'read-aloud was used last, before the kill')
    assert.equal(s.state, STATE.PAUSED)
  },

  // The reported bug (3): the watch asks for the status while the app starts, before the core has read the saved read-aloud
  // session (the start waits for the old native data). The status is then built without the session and showed the audiobook.
  // The status waits for the restore: the read-aloud used last is shown, the same as once the app has started.
  'last used: a status asked while the app starts waits for the saved read-aloud session (the audiobook is not shown instead)': async () => {
    const store = new Map()
    const p1 = process_({ store, clock: { t: BASE }, device: { lastPlaybackSession: staleSession(BASE + 100) } })
    await p1.ready()
    await audioPlaying(p1, BASE + 100)
    await readAloudStarted(p1, BASE + 200)
    await readAloudPaused(p1, BASE + 210)
    const p2 = process_({ store, clock: { t: BASE + 400 }, device: { lastPlaybackSession: staleSession(BASE + 100) }, holdImport: true })
    const asked = statusNow(p2) // the first answer of the started app: the start is not finished (the import is held)
    await settle()
    p2.w.releaseImport()
    const s = await within(asked, 3000, 'the status')
    assert.equal(s.kind, KIND.EPUB, 'the read-aloud used last is shown, not the audiobook')
    assert.equal(s.state, STATE.PAUSED)
  },

  'last used: after a force-stop the audiobook used last is the one shown': async () => {
    const store = new Map()
    const p1 = process_({ store, clock: { t: BASE }, device: { lastPlaybackSession: staleSession(BASE + 100) } })
    await p1.ready()
    await readAloudStarted(p1, BASE + 200)
    await readAloudPaused(p1, BASE + 210)
    await audioPlaying(p1, BASE + 300)
    p1.w.player = { ...BOOK_A, lazyPlaying: false }
    p1.clock.t = BASE + 310
    p1.emit('paused')
    await settle()
    const p2 = process_({ store, clock: { t: BASE + 400 }, device: { lastPlaybackSession: staleSession(BASE + 100) } })
    await p2.ready()
    const s = await statusNow(p2)
    assert.equal(s.kind, KIND.AUDIO, 'the audiobook was used last, before the kill')
    assert.equal(s.state, STATE.PAUSED)
  },

  // The reported bug (4): the watch's play on a paused read-aloud pauses the audiobook first (the hub: one thing owns playback). That
  // pause is not a use of the audiobook: it was stamped as one, so a read-aloud that had not started yet (its play still pending)
  // was outranked and the audiobook was shown while the read-aloud was the one used last.
  'last used: a play on a paused read-aloud that has not started yet keeps the read-aloud shown (the audiobook pause is not a use)': async () => {
    const p = process_({ clock: { t: BASE }, device: { lastPlaybackSession: staleSession(BASE + 100) } })
    await p.ready()
    await audioPlaying(p, BASE + 100)
    await readAloudStarted(p, BASE + 200)
    await readAloudPaused(p, BASE + 210)
    const usedBefore = p.store.get('lastUse/audiobook').at
    p.w.hangPlay = true // the read-aloud does not start (its native play is pending)
    p.clock.t = BASE + 300
    p.mod.run('handle', [{ [KEY.Command.id]: CMD.PLAY_PAUSE }]).catch(() => {}) // not awaited: the reply waits for the play
    await settle()
    assert.equal(p.store.get('lastUse/audiobook').at, usedBefore, 'the audiobook was not used by the watch play')
    const s = await statusNow(p)
    assert.equal(s.kind, KIND.EPUB, 'the read-aloud was used last, and it is not playing yet')
  },

  // The buttons act on the book that is shown: after the audiobook was paused last, play resumes the audiobook, not the read-aloud
  'last used: play from the watch resumes the book shown (the audiobook paused last), not the read-aloud': async () => {
    const p = process_({ clock: { t: BASE }, device: { lastPlaybackSession: staleSession(BASE + 100) } })
    await p.ready()
    await audioPlaying(p, BASE + 100)
    await readAloudStarted(p, BASE + 200)
    await readAloudPaused(p, BASE + 210)
    await audioPlaying(p, BASE + 250) // the audiobook is played again on the phone, after the read-aloud
    p.clock.t = BASE + 300
    await command(p, CMD.PLAY_PAUSE)
    await settle()
    p.clock.t = BASE + 400
    await command(p, CMD.PLAY_PAUSE)
    await settle()
    assert.ok(p.w.calls.filter((c) => c === 'player.playPause').length === 2, 'the audiobook got both play/pause presses')
    assert.equal(p.readAloud.state().playing, false, 'read-aloud was not started')
    const s = await statusNow(p)
    assert.equal(s.kind, KIND.AUDIO)
    assert.equal(s.state, STATE.PLAYING)
  },

  // The buttons act on the read-aloud when it is the one shown (playing)
  'last used: play/pause from the watch pauses the read-aloud when it is the one playing': async () => {
    const p = process_({ clock: { t: BASE }, device: { lastPlaybackSession: staleSession(BASE + 100) } })
    await p.ready()
    await audioPlaying(p, BASE + 100)
    await readAloudStarted(p, BASE + 200)
    p.clock.t = BASE + 300
    await command(p, CMD.PLAY_PAUSE)
    await settle()
    assert.equal(p.readAloud.state().playing, false, 'the read-aloud shown is paused')
    const s = await statusNow(p)
    assert.equal(s.kind, KIND.EPUB)
    assert.equal(s.state, STATE.PAUSED)
  }
}
const tests = {
  ...lastUsedTests,
  'chapter next while playing: the reply after it shows the chapter the skip went to, not the old one': async () => {
    const p = process_()
    await p.ready()
    await p.readAloud.startFresh({ localLibraryItemId: 'd1', title: 'Dune', cfi: 'c10', serverConnectionConfigId: 'cfg-1' })
    assert.equal(p.readAloud.state().currentChapterIndex, 0, 'starts in chapter One')
    await command(p, CMD.CHAPTER_NEXT)
    const s = lastStatus(p.w)
    assert.equal(s.chapter, 'Two', 'the reply names the new chapter at once')
    assert.equal(s.chapterNumber, 2)
    assert.equal(s.chapterCount, 2)
  },

  'a restored read-aloud session (the app was gone) shows its saved chapter name, number and count, and opens no book at startup': async () => {
    const store = new Map()
    const before = process_({ store })
    await before.ready()
    await before.readAloud.startFresh({ localLibraryItemId: 'd1', title: 'Dune', cfi: 'c160', serverConnectionConfigId: 'cfg-1' })
    await before.readAloud.pause()
    // the app process is gone: a new one starts on the same database
    const after = process_({ store })
    await after.ready()
    // The core opens the book at start for the screen's preview (previewAtStart); the status itself must not open it again
    const opened = after.w.ebook.opens.length
    const s = await within(after.mod.hub.status(), 3000, 'status')
    assert.equal(s.state, STATE.PAUSED)
    assert.equal(s.kind, KIND.EPUB, 'read-aloud (EPUB) kind')
    assert.equal(s.chapter, 'Two', 'the saved chapter name')
    assert.equal(s.chapterNumber, 2)
    assert.equal(s.chapterCount, 2)
    assert.equal(s.title, 'Dune')
    assert.equal(s.position, Math.floor((161 / 300) * 100 * 100), 'the saved place, in hundredths of a percent')
    assert.ok(s.chapterDuration > 0, 'the chapter length is kept: ' + s.chapterDuration)
    assert.ok(s.chapterPosition > 0 && s.chapterPosition < s.chapterDuration, 'the place in the chapter is kept: ' + s.chapterPosition)
    assert.equal(after.w.ebook.opens.length, opened, 'the status did not open the book')
  },

  'a slow chapter skip is still answered in time, with the state the core has': async () => {
    const p = process_()
    await p.ready()
    await p.readAloud.startFresh({ localLibraryItemId: 'd1', title: 'Dune', cfi: 'c10', serverConnectionConfigId: 'cfg-1' })
    p.w.hangRestart = true // the native restart never answers
    const before = sentCount(p.w)
    await command(p, CMD.CHAPTER_NEXT)
    assert.equal(sentCount(p.w), before + 1, 'the command was answered with a status')
    assert.notEqual(lastStatus(p.w).state, STATE.ERROR, lastStatus(p.w).title)
  },

  'a failing chapter skip is answered with an error at once, not left without an answer': async () => {
    const p = process_()
    await p.ready()
    await p.readAloud.startFresh({ localLibraryItemId: 'd1', title: 'Dune', cfi: 'c10', serverConnectionConfigId: 'cfg-1' })
    p.w.failRestart = true
    await command(p, CMD.CHAPTER_NEXT)
    assert.equal(lastStatus(p.w).state, STATE.ERROR)
  },

  'a speech error with no screen open: the watch is sent the error once, and its play clears it': async () => {
    const p = process_()
    await p.ready()
    await p.readAloud.startFresh({ localLibraryItemId: 'd1', title: 'Dune', cfi: 'c10', serverConnectionConfigId: 'cfg-1' })
    const before = sentCount(p.w)
    p.bridge.handleEvent('readAloud', 'error', JSON.stringify({ message: 'Failed to speak sentence' }), 1_000_000)
    await settle()
    // Nothing is pushed at the error itself (no spam): the watch reads the error when it asks for the status, or the watcher sends it once
    assert.equal(sentCount(p.w), before, 'nothing is pushed at the error')
    const s = await p.mod.run('status')
    assert.equal(s.state, STATE.ERROR)
    assert.equal(s.title, 'Failed to speak sentence')
    await command(p, CMD.PLAY_PAUSE)
    assert.notEqual(lastStatus(p.w).state, STATE.ERROR, 'the play answer is not the error')
  },

  'skip sentence while playing: the reply shows the place the skip went to (its progress), not the old one': async () => {
    const p = process_()
    await p.ready()
    await p.readAloud.startFresh({ localLibraryItemId: 'd1', title: 'Dune', cfi: 'c10', serverConnectionConfigId: 'cfg-1' })
    await command(p, CMD.SKIP_FORWARD)
    const cfi = p.readAloud.state().cfi
    assert.notEqual(cfi, 'c10', 'the core moved on')
    const s = lastStatus(p.w)
    assert.equal(s.position, Math.floor(((Number(cfi.slice(1)) + 1) / N) * 100 * 100), 'the reply has the new place')
  },

  'speed up while reading: the reply shows the new speed at once': async () => {
    const p = process_()
    await p.ready()
    await p.readAloud.startFresh({ localLibraryItemId: 'd1', title: 'Dune', cfi: 'c10', serverConnectionConfigId: 'cfg-1' })
    await command(p, CMD.SPEED_UP)
    assert.equal(lastStatus(p.w).speed, 110)
  },

  'play/pause while reading: the reply shows the paused state at once': async () => {
    const p = process_()
    await p.ready()
    await p.readAloud.startFresh({ localLibraryItemId: 'd1', title: 'Dune', cfi: 'c10', serverConnectionConfigId: 'cfg-1' })
    await command(p, CMD.PLAY_PAUSE)
    assert.equal(lastStatus(p.w).state, STATE.PAUSED)
  },

  // ---- a book started from the watch with no screen (the start of the EPUB): the real ebook handle, and the server's answer for the place ----

  'never read (server 404) from the watch: starts from the beginning of the book, the same as the phone with no place': async () => {
    const p = process_({ ebook: realBook(), api: serverApi(NOT_FOUND) })
    await p.ready()
    await startBookFromWatch(p)
    assert.notEqual(lastStatus(p.w).state, STATE.ERROR, 'the watch is not told it cannot find the place: ' + lastStatus(p.w).title)
    const first = p.w.restarts[0]
    assert.ok(first, 'the book was started')
    assert.equal(first.startId, undefined, 'no place to start from')
    assert.equal(first.sentences[0].text, realSentence(0, 0), 'the front matter is read too, from its first sentence')
    // The phone's own start with no place (EpubReader: the reader is at the top of the book) sends the same first batch
    const phone = process_({ ebook: realBook() })
    await phone.ready()
    await phone.readAloud.startFresh({ localLibraryItemId: null, libraryItemId: 'li1', title: 'Dune', cfi: '', keepProgress: true, serverConnectionConfigId: 'cfg-1' })
    assert.deepEqual(first.sentences, phone.w.restarts[0].sentences)
    assert.equal(first.startId, phone.w.restarts[0].startId)
  },

  'a saved place on the server is where the watch starts it': async () => {
    const p = process_({ ebook: realBook(), api: serverApi({ ebookLocation: realCfi(1, 10), ebookProgress: 0.3, lastUpdate: 5, currentTime: 0 }) })
    await p.ready()
    await startBookFromWatch(p)
    assert.equal(p.readAloud.state().cfi, realCfi(1, 10))
    assert.equal(p.w.restarts[0].sentences.find((s) => s.id === p.w.restarts[0].startId).text, realSentence(1, 10))
  },

  'audiobook progress only (no ebook place on the same item) from the watch: starts from the beginning': async () => {
    const p = process_({ ebook: realBook(), api: serverApi({ ebookLocation: '', ebookProgress: 0, currentTime: 120, lastUpdate: 9 }) })
    await p.ready()
    await startBookFromWatch(p)
    assert.notEqual(lastStatus(p.w).state, STATE.ERROR, lastStatus(p.w).title)
    assert.equal(p.w.restarts[0].startId, undefined)
    assert.equal(p.w.restarts[0].sentences[0].text, realSentence(0, 0))
  },

  'a saved place that cannot be read is refused from the watch, and nothing is sent or saved': async () => {
    // not a CFI, and a CFI that does not parse
    for (const ebookLocation of ['bad-place', 'epubcfi(/6/4!/4/']) {
      const p = process_({ ebook: realBook(), api: serverApi({ ebookLocation, ebookProgress: 0.3, lastUpdate: 5 }) })
      await p.ready()
      await startBookFromWatch(p)
      assert.equal(lastStatus(p.w).state, STATE.ERROR, 'refused: ' + ebookLocation + ' (' + JSON.stringify(lastStatus(p.w)) + ')')
      assert.equal(p.w.restarts.length, 0, 'native is not told to speak the book from its top: ' + ebookLocation)
      assert.ok(!p.store.has('readAloud/session'), 'no session is saved over the place: ' + ebookLocation) // the core's record of the session (readAloud.js KEY)
    }
  },

  'the server cannot answer (an error other than not found) from the watch: refused, the book is not started from the top': async () => {
    const p = process_({ ebook: realBook(), api: serverApi(SERVER_ERROR) })
    await p.ready()
    await startBookFromWatch(p)
    assert.equal(lastStatus(p.w).state, STATE.ERROR)
    assert.equal(p.w.restarts.length, 0)
  },

  'offline from the watch, a server book with no download and no place on the device: refused, nothing started (the server place may be further on)': async () => {
    const p = process_({ ebook: realBook(), api: serverApi(NOT_FOUND) })
    await p.ready()
    await watchBrowse(p) // the list was loaded while online
    p.w.connected = false
    await watchStart(p)
    assert.equal(lastStatus(p.w).state, STATE.ERROR)
    assert.equal(lastStatus(p.w).title, 'Could not get your place in the book: try again when online')
    assert.equal(p.w.restarts.length, 0, 'not started from the top')
  },

  'a downloaded book never read, linked to the server (server 404): starts from the beginning': async () => {
    const p = process_({ ebook: realBook(), api: serverApi(NOT_FOUND), localBooks: [LOCAL_EPUB] })
    await p.ready()
    await startBookFromWatch(p, 1, 0) // shelf 1: the downloads, after the server's shelf
    assert.notEqual(lastStatus(p.w).state, STATE.ERROR, lastStatus(p.w).title)
    assert.equal(p.w.restarts[0].sentences[0].text, realSentence(0, 0))
  }
}

// ---- a read-aloud that starts without the server's place: it starts at once, and the place is held until the server answers ----
const HOLD = 'serverPlaceHold/li1'
/** The phone's start of the book with the server's place not known (the screen's start, requestOf: serverPlaceKnown false) */
const phoneStart = (p, cfi = realCfi(0, 3)) => p.readAloud.startFresh({ localLibraryItemId: 'd1', libraryItemId: 'li1', serverConnectionConfigId: 'cfg-1', title: 'Dune', cfi, keepProgress: true, serverPlaceKnown: false })
const deviceStore = () => new Map([['localMediaProgress/d1', DEVICE_PLACE]])
const historyOf = (p) => (p.store.get('ebookHistory/li1') || { events: [] }).events

Object.assign(tests, {
  'offline watch start of a downloaded book: reads at once from the device place, holds the server place, and is paused at the server place when it is further': async () => {
    const live = liveServer()
    const p = process_({ ebook: realBook(), live, localBooks: [LOCAL_EPUB], store: deviceStore() })
    await p.ready()
    await watchBrowse(p) // the shelves are loaded while online
    live.down = true
    await watchStart(p, 1, 0)
    assert.notEqual(lastStatus(p.w).state, STATE.ERROR, lastStatus(p.w).title)
    assert.equal(p.readAloud.state().cfi, realCfi(0, 3), 'starts from the device place')
    assert.equal(p.readAloud.state().restored, false, 'reading now')
    assert.ok(p.store.has(HOLD), 'the server place is held')
    assert.equal(placesPushed(live).length, 0, 'no place is sent while held')
    live.down = false
    live.progress = FURTHER
    p.clock.t = BASE + 1000 // the move is the read-aloud's latest use (the watch shows the last one used)
    await reconnect(p)
    await settle()
    const s = p.readAloud.state()
    assert.equal(s.cfi, realCfi(1, 10), 'moved to the server place')
    assert.equal(s.restored, true, 'paused there')
    assert.equal(s.playing, false)
    assert.ok(!p.store.has(HOLD), 'the hold is released')
    assert.ok(historyOf(p).some((e) => e.cfi === realCfi(0, 3) && e.name === 'Stop'), 'the device place is in the reading history')
    assert.equal(placesPushed(live).length, 0, 'the server place is not written back')
    assert.ok(p.w.ui.some((u) => u.event === 'readAloudNotice'), 'the user is told')
    const st = await statusNow(p)
    assert.equal(st.state, STATE.PAUSED, 'the watch shows it paused')
    assert.equal(st.kind, KIND.EPUB)
  },

  'offline start, the server answers no place (404): the hold ends and the session carries on, the device place is sent': async () => {
    const live = liveServer({ down: true })
    const p = process_({ ebook: realBook(), live, store: deviceStore() })
    await p.ready()
    await phoneStart(p)
    assert.ok(p.store.has(HOLD))
    live.down = false
    live.progress = NOT_FOUND
    await reconnect(p)
    await settle()
    assert.ok(!p.store.has(HOLD), 'released')
    assert.equal(p.readAloud.state().restored, false, 'carries on')
    assert.equal(p.readAloud.state().cfi, realCfi(0, 3))
    assert.equal(placesPushed(live).length, 1, 'the device place is sent as usual')
    assert.equal(placesPushed(live)[0].payload.ebookLocation, realCfi(0, 3))
  },

  'offline start, the server place is behind the device: not moved to, carries on, the device place is sent': async () => {
    const live = liveServer({ down: true })
    const p = process_({ ebook: realBook(), live, store: deviceStore() })
    await p.ready()
    await phoneStart(p)
    live.down = false
    live.progress = { ebookLocation: realCfi(0, 1), ebookProgress: 0.01, lastUpdate: BASE - 500 }
    await reconnect(p)
    await settle()
    assert.ok(!p.store.has(HOLD))
    assert.equal(p.readAloud.state().restored, false)
    assert.equal(p.readAloud.state().cfi, realCfi(0, 3), 'not moved back')
    assert.equal(placesPushed(live).length, 1)
    assert.equal(placesPushed(live)[0].payload.ebookLocation, realCfi(0, 3), 'the device place is what is sent')
  },

  'offline start, the app restarts while held: the held place is still decided, and the moved place is paused after the restart': async () => {
    const first = process_({ ebook: realBook(), live: liveServer({ down: true }), store: deviceStore() })
    await first.ready()
    await phoneStart(first)
    assert.ok(first.store.has(HOLD), 'held before the app is gone')
    const live = liveServer({ progress: FURTHER })
    const second = process_({ ebook: realBook(), live, store: first.store, clock: first.clock })
    await second.ready()
    await settle()
    assert.ok(!second.store.has(HOLD), 'the held place was decided after the restart')
    assert.equal(second.readAloud.state().cfi, realCfi(1, 10))
    assert.equal(second.readAloud.state().restored, true, 'paused at the server place')
    assert.equal(placesPushed(live).length, 0)
  },

  'offline start, reconnect while held: the device place is not sent by sync either, nor by a page turn': async () => {
    const live = liveServer({ progress: { error: 'slow' } }) // /api/me answers, the place does not
    live.me = { mediaProgress: [{ libraryItemId: 'li1', lastUpdate: BASE - 900, ebookLocation: realCfi(0, 0), ebookProgress: 0 }] }
    const p = process_({ ebook: realBook(), live, store: deviceStore() })
    await p.ready()
    await phoneStart(p)
    const sync = syncModule(p.bridge, { log: () => {}, db: p.db, api: p.api })
    await sync.syncLocalMediaProgress({ id: 'cfg-1', name: 'server', address: 'http://a', token: 't' })
    assert.ok(live.calls.includes('GET /api/me'), 'sync asked the server')
    assert.equal(placesPushed(live).length, 0, 'sync did not send the held place')
    const r = await p.progress.updateMedia({ libraryItemId: 'li1', updatePayload: { ebookLocation: realCfi(0, 9), lastUpdate: BASE } })
    assert.ok(r.error, 'a page turn of a held place is refused')
    assert.equal(placesPushed(live).length, 0)
    // The audiobook's progress of the same item is not the place: it is sent as before
    const a = await p.progress.updateMedia({ libraryItemId: 'li1', updatePayload: { currentTime: 42 } })
    assert.ok(!a.error)
    assert.equal(live.patches.filter((x) => x.payload.currentTime === 42).length, 1)
  },

  'a server that does not answer keeps the hold until it does': async () => {
    const live = liveServer({ down: true })
    const p = process_({ ebook: realBook(), live, store: deviceStore() })
    await p.ready()
    await phoneStart(p)
    await reconnect(p)
    await settle()
    assert.ok(p.store.has(HOLD), 'still held while the server does not answer')
    assert.equal(placesPushed(live).length, 0)
    live.down = false
    live.progress = FURTHER
    await reconnect(p)
    await settle()
    assert.ok(!p.store.has(HOLD))
    assert.equal(p.readAloud.state().restored, true)
  },

  'server place arrives while paused: moved to it, and it stays paused there': async () => {
    const live = liveServer({ down: true })
    const p = process_({ ebook: realBook(), live, store: deviceStore() })
    await p.ready()
    await phoneStart(p)
    await readAloudPaused(p, BASE + 10)
    const restarts = p.w.restarts.length
    live.down = false
    live.progress = FURTHER
    await reconnect(p)
    await settle()
    assert.equal(p.readAloud.state().cfi, realCfi(1, 10))
    assert.equal(p.readAloud.state().restored, true)
    assert.equal(p.readAloud.state().playing, false)
    assert.equal(p.w.restarts.length, restarts, 'nothing is spoken on its own')
    assert.ok(p.w.calls.includes('stop'), 'the queue was dropped')
  },

  'read-aloud stopped while held: the server place is further, so the device place goes to the history and the device place moves': async () => {
    const live = liveServer({ down: true })
    const p = process_({ ebook: realBook(), live, store: deviceStore() })
    await p.ready()
    await phoneStart(p)
    await p.readAloud.stop()
    assert.equal(p.readAloud.state().active, false)
    assert.ok(p.store.has(HOLD), 'the hold outlives the stop')
    live.down = false
    live.progress = FURTHER
    await reconnect(p)
    await settle()
    assert.ok(!p.store.has(HOLD))
    assert.ok(historyOf(p).some((e) => e.cfi === realCfi(0, 3)), 'the place it stopped at is in the history')
    assert.equal(p.store.get('localMediaProgress/d1').ebookLocation, realCfi(1, 10), 'the device place is the server place')
  },

  'a finished book on the server: its place is not moved to, the hold ends and the session carries on': async () => {
    const live = liveServer({ down: true })
    const p = process_({ ebook: realBook(), live, store: deviceStore() })
    await p.ready()
    await phoneStart(p)
    live.down = false
    live.progress = { ...FURTHER, isFinished: true }
    await reconnect(p)
    await settle()
    assert.ok(!p.store.has(HOLD))
    assert.equal(p.readAloud.state().restored, false, 'not paused at the end of the book')
    assert.equal(p.readAloud.state().cfi, realCfi(0, 3))
  },

  'a start that already has the server place holds nothing': async () => {
    const live = liveServer()
    const p = process_({ ebook: realBook(), live, store: deviceStore() })
    await p.ready()
    await p.readAloud.startFresh({ localLibraryItemId: 'd1', libraryItemId: 'li1', serverConnectionConfigId: 'cfg-1', title: 'Dune', cfi: realCfi(0, 3), keepProgress: true, serverPlaceKnown: true })
    await settle()
    assert.ok(!p.store.has(HOLD))
  },

  'the audiobook is untouched: no place is held, and its progress is sent as before': async () => {
    const live = liveServer()
    const p = process_({ ebook: realBook(), live })
    await p.ready()
    await audioPlaying(p, BASE + 100)
    assert.ok(![...p.store.keys()].some((k) => k.startsWith('serverPlaceHold/')), 'nothing held')
    const r = await p.progress.updateMedia({ libraryItemId: 'li-a', updatePayload: { currentTime: 12 } })
    assert.ok(!r.error, 'the audiobook progress is sent (the server is answered as before)')
    assert.ok(!live.calls.some((c) => c.includes('/api/me/progress/li-a') && c.startsWith('GET')), 'no place is asked for the audiobook')
  },

  'a book is further when its place is later in the book (spine first, then the place inside it)': async () => {
    const handle = ebookSentencesModule(null, { api: null }).handleOf(realEpubBook(), { compareCfi: (a, b) => new EpubCFI().compare(a, b) })
    assert.ok(isFurther(handle, realCfi(1, 10), realCfi(0, 3)), 'a later spine item')
    assert.ok(!isFurther(handle, realCfi(0, 3), realCfi(1, 10)), 'an earlier spine item')
    assert.ok(isFurther(handle, realCfi(0, 10), realCfi(0, 3)), 'later in the same item')
    assert.ok(!isFurther(handle, realCfi(0, 3), realCfi(0, 3)), 'the same place')
    assert.ok(isFurther(handle, realCfi(0, 3), null), 'no place of the listener: any place is further')
    assert.ok(!isFurther(handle, 'not a cfi', realCfi(0, 3)))
  }
})

let failed = 0
// --- a finished book started again (the restart is kept until the server takes it), and the server answers later ---
const FINISHED_DEVICE = (lastUpdate = BASE - 100) => new Map([['localMediaProgress/d1', { ...DEVICE_PLACE, ebookLocation: realCfi(1, 10), ebookProgress: 1, isFinished: true, lastUpdate }]])
const RESTART = 'finishRestart/li1'
const isFinishedPatches = (live) => live.patches.filter((x) => x.payload && Object.prototype.hasOwnProperty.call(x.payload, 'isFinished'))

Object.assign(tests, {
  'offline restart of a finished book: the restart is kept, and when the server says it is finished (its place is the old end) the session carries on from the beginning and the server ends up unfinished there': async () => {
    const live = liveServer({ down: true })
    const p = process_({ ebook: realBook(), live, store: FINISHED_DEVICE() })
    await p.ready()
    p.clock.t = BASE + 1000
    await phoneStart(p, realCfi(1, 10))
    const started = p.readAloud.state().cfi
    assert.notEqual(started, realCfi(1, 10), 'restarted from the beginning, not from the end')
    assert.equal(p.store.get('localMediaProgress/d1').isFinished, false, 'the restart is kept on the device')
    assert.ok(p.store.has(RESTART), 'the restart is kept until the server takes it')
    assert.ok(p.store.has(HOLD), 'the server place is held')
    live.down = false
    live.progress = { ebookLocation: realCfi(1, 10), ebookProgress: 1, lastUpdate: BASE - 50, isFinished: true }
    await reconnect(p)
    await settle()
    assert.ok(!p.store.has(HOLD), 'the hold ends')
    assert.equal(p.readAloud.state().restored, false, 'carries on, not paused at the end')
    assert.equal(p.readAloud.state().cfi, started, 'carries on from the beginning')
    assert.equal(isFinishedPatches(live).length, 1, 'the server gets its isFinished false once')
    assert.equal(isFinishedPatches(live)[0].payload.isFinished, false)
    assert.equal(placesPushed(live).at(-1).payload.ebookLocation, started, 'the new place is sent')
    assert.ok(!p.store.has(RESTART), 'taken by the server: the marker is cleared')
    assert.ok(historyOf(p).some((e) => e.name === 'Finished' && e.cfi === realCfi(1, 10)), 'the old end is in the history as Finished')
  },

  'an offline restart of a finished book survives an app restart: the marker and the hold are still there, and the answer decides': async () => {
    const live = liveServer({ down: true })
    const p = process_({ ebook: realBook(), live, store: FINISHED_DEVICE() })
    await p.ready()
    p.clock.t = BASE + 1000
    await phoneStart(p, realCfi(1, 10))
    const started = p.readAloud.state().cfi
    // the app is gone and started again on the same store, the server still unknown
    const q = process_({ ebook: realBook(), live, store: p.store })
    await q.ready()
    await settle()
    assert.ok(q.store.has(RESTART), 'the restart is still kept')
    assert.ok(q.store.has(HOLD), 'the server place is still held')
    live.down = false
    live.progress = { ebookLocation: realCfi(1, 10), ebookProgress: 1, lastUpdate: BASE - 50, isFinished: true }
    q.clock.t = BASE + 2000
    await reconnect(q)
    await settle()
    assert.ok(!q.store.has(HOLD), 'decided after the restart')
    assert.equal(isFinishedPatches(live)[0].payload.isFinished, false, 'the server is told it is not finished')
    assert.equal(q.readAloud.state().cfi, started, 'carries on from the beginning, where the restart left it')
  },

  'offline start of a device-unfinished book where only the server says finished: carries on from the device place, and no finished flag is sent': async () => {
    const live = liveServer({ down: true })
    const p = process_({ ebook: realBook(), live, store: deviceStore() })
    await p.ready()
    await phoneStart(p)
    live.down = false
    live.progress = { ebookLocation: realCfi(1, 10), ebookProgress: 1, lastUpdate: BASE + 500, isFinished: true }
    await reconnect(p)
    await settle()
    assert.ok(!p.store.has(HOLD))
    assert.equal(p.readAloud.state().restored, false, 'not jumped to the end')
    assert.equal(p.readAloud.state().cfi, realCfi(0, 3), 'carries on from the device place')
    assert.equal(isFinishedPatches(live).length, 0, 'the server finished flag is not cleared by the device')
    assert.ok(!p.store.has(RESTART))
  },

  'offline restart of a device-finished book, the server shows it was started again and is part way (newer, not finished): rule B applies': async () => {
    const live = liveServer({ down: true })
    const p = process_({ ebook: realBook(), live, store: FINISHED_DEVICE() })
    await p.ready()
    p.clock.t = BASE + 1000
    await phoneStart(p, realCfi(1, 10))
    const started = p.readAloud.state().cfi
    live.down = false
    live.progress = { ebookLocation: realCfi(1, 20), ebookProgress: 0.3, lastUpdate: BASE + 5000, isFinished: false }
    p.clock.t = BASE + 6000
    await reconnect(p)
    await settle()
    const s = p.readAloud.state()
    assert.equal(s.cfi, realCfi(1, 20), 'moved to the server place')
    assert.equal(s.restored, true, 'paused there')
    assert.equal(s.playing, false)
    assert.ok(!p.store.has(RESTART), 'the server state is taken: the restart marker is dropped')
    assert.equal(isFinishedPatches(live).length, 0, 'nothing is sent for the finished flag')
    assert.ok(historyOf(p).some((e) => e.name === 'Stop' && e.cfi === started), 'the restarted place is kept in the history')
    assert.equal(p.store.get('localMediaProgress/d1').isFinished, false)
  },

  'the history of a restarted finished book names its entries: Finished for the old end, then Start': async () => {
    const live = liveServer()
    const p = process_({ ebook: realBook(), live, store: FINISHED_DEVICE() })
    await p.ready()
    p.clock.t = BASE + 1000
    await phoneStart(p, realCfi(1, 10))
    const names = historyOf(p).map((e) => e.name)
    assert.deepStrictEqual(names, ['Finished', 'Start'])
  },
})

for (const [name, fn] of Object.entries(tests)) {
  try {
    await fn()
    console.log('ok - ' + name)
  } catch (e) {
    failed++
    console.log('not ok - ' + name + '\n    ' + (e && e.message))
  }
}
console.log(`pebble read-aloud: ${Object.keys(tests).length - failed} ok, ${failed} failed`)
if (failed) process.exit(1)
