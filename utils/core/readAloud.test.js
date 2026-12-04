/**
 * Tests for utils/core/modules/readAloud.js (slice S3a): the core owns the read-aloud session. Fake native (the `readAloud`
 * connector, a queue that the test drains with sentenceStart/sentenceDone events), fake EPUB handle, fake db store, fake
 * progress module, fake clock and fake timers. Run: npm run test:core
 */
import assert from 'node:assert'
import { readAloudModule, wordSpan, WORDS_LEASE_MS, LOW_WATER, HIGH_WATER, CHUNK, FIRST_AFTER, SAVE_MS, POSITION_MS, QUIET_MS, KEY, STREAM_STALL_MS } from './modules/readAloud'
import { HISTORY_SENTENCES } from './modules/ttsSentences'
import { ebookSentencesModule } from './modules/ebookSentences'
import { EpubCFI } from 'epubjs'
import { realEpubBook, realCfi, realSentence } from './testing/realEpub'

let passed = 0
const test = async (name, fn) => {
  await fn()
  passed++
  console.log('ok    ' + name)
}

const N = 300
const SENTENCES = Array.from({ length: N }, (_, i) => ({ text: 'Sentence ' + i + '.', cfi: 'c' + i, spine: i < 150 ? 1 : 2 }))
const settle = async () => {
  for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r))
}

/** Fake EPUB: the handle's sentences start like ttsSentences.js (two sentences of history, the start flagged) */
function fakeEbook({ known = false, failOpen = null, failAt = null, hang = false, realHistory = false, real = null } = {}) {
  const opens = []
  const streams = []
  const handles = []
  const ebook = {
    opens,
    streams,
    handles,
    async open(args, opts = {}) {
      if (failOpen) throw new Error(failOpen)
      if (hang) await new Promise(() => {})
      opens.push({ args, opts })
      // real: the handle is ebookSentences.js handleOf over the fake epub.js book (realEpubBook), not a fake handle
      if (real) return ebookSentencesModule(null, { api: null }).handleOf(realEpubBook(real), { savedLocations: opts.savedLocations || null, compareCfi: (a, b) => new EpubCFI().compare(a, b) })
      const handle = {
        closed: false,
        spineOf: (cfi) => (SENTENCES.find((s) => s.cfi === cfi) || { spine: 0 }).spine,
        percentOf: (cfi) => (known && cfi ? (Number(cfi.slice(1)) + 1) / N : null),
        percentOfSpine: (spine) => (known ? (SENTENCES.findIndex((s) => s.spine === spine) + 1) / N : null),
        estimateOf: (spine) => Math.min((spine + 0.5) / 3, 0.99),
        cfiFromPercent: (f) => (known ? 'c' + Math.min(N - 1, Math.round(f * N) - 1) : null),
        compare: (a, b) => Number(a.slice(1)) - Number(b.slice(1)),
        chapters: () => CHAPTERS,
        earlier: (o) => earlierBlocks(o),
        close() {
          this.closed = true
        },
        sentences(o = {}) {
          streams.push(o)
          const k = o.startCfi ? SENTENCES.findIndex((s) => s.cfi === o.startCfi) : o.startAtSpine ? SENTENCES.findIndex((s) => s.spine === o.startSpine) : -1
          const from = k < 0 ? (o.startSpine ? SENTENCES.findIndex((s) => s.spine === o.startSpine) : 0) : k
          // realHistory: as ttsSentences.js, up to HISTORY_SENTENCES sentences before the start come first (none flagged), the start is flagged
          const first = k < 0 ? Math.max(0, from) : realHistory ? Math.max(0, k - HISTORY_SENTENCES) : Math.max(0, k - 2)
          return (async function* () {
            for (let i = first; i < N; i++) {
              if (failAt !== null && i === failAt) throw new Error('the text failed')
              // A cfi that is not in the book has no start sentence (the place cannot be found)
              const notFound = !!o.startCfi && k < 0
              yield { id: i, text: SENTENCES[i].text, cfi: SENTENCES[i].cfi, spine: SENTENCES[i].spine, paragraph: Math.floor(i / 5) + 1, ...(i === (k < 0 ? from : k) && !notFound ? { atStart: true } : {}) }
            }
          })()
        }
      }
      handles.push(handle)
      return handle
    }
  }
  return ebook
}

const CHAPTERS = [
  { id: 'c1', title: 'One', spine: 1, href: 'a' },
  { id: 'c2', title: 'Two', spine: 2, href: 'b' }
]

/** Fake earlierSections: blocks per spine item, last first, the sentences before the place (not the place itself) */
async function* earlierBlocks({ startSpine: spine, startCfi: cfi }) {
  const k = SENTENCES.findIndex((s) => s.cfi === cfi)
  for (let sp = spine; sp >= 0; sp--) {
    const sentences = []
    for (let i = 0; i < (k < 0 ? N : k); i++) if (SENTENCES[i].spine === sp) sentences.push({ id: -1, text: SENTENCES[i].text, cfi: SENTENCES[i].cfi, spine: sp, paragraph: Math.floor(i / 5) + 1 })
    yield { spine: sp, sentences }
  }
}

/** The text of the sentence a native restart starts from */
function restartText(t) {
  const a = t.native.callsOf('restart').at(-1).args
  return a.sentences.find((s) => s.id === a.startId)?.text
}

/** Fake native: the readAloud calls go to `calls`; its queue holds the ids it would speak; events are sent by the test */
function fakeNative({ coreRead = true, failCalls = [] } = {}) {
  const calls = []
  const handlers = new Map()
  const native = { calls, queue: [], alive: true }
  /** The native service is gone (swiped away, destroyed): as ReadAloudConnector.kt answers, play, speak and a pause before a sentence fail */
  native.lose = () => {
    native.alive = false
  }
  native.bridge = {
    call: async (connector, method, args = {}) => {
      if (connector === 'system' && method === 'flags') return { coreRead }
      if (connector !== 'readAloud') throw new Error('unexpected ' + connector + '.' + method)
      calls.push({ method, args: JSON.parse(JSON.stringify(args)) })
      if (failCalls.includes(method)) throw new Error('native refused ' + method)
      if (method === 'restart') native.alive = true
      const gone = !native.alive && (method === 'play' || method === 'speak' || (method === 'pauseBefore' && args.id !== null))
      if (gone) throw new Error('no read-aloud session')
      if (method === 'restart') native.queue = args.sentences.map((s) => s.id).filter((id) => args.startId === undefined || id >= args.startId)
      if (method === 'speak') native.queue.push(...args.sentences.map((s) => s.id))
      if (method === 'stop') native.queue = []
      return {}
    },
    serve: () => {},
    on: (c, e, h) => {
      handlers.set(c + '/' + e, h)
      return () => handlers.delete(c + '/' + e)
    }
  }
  native.emit = (event, data, t) => handlers.get('readAloud/' + event)?.(data, t)
  /** Speaks n sentences of the native queue: a sentenceStart and a sentenceDone for each, with `queued` as native counts it */
  native.step = async (n, t) => {
    for (let i = 0; i < n && native.queue.length; i++) {
      const id = native.queue.shift()
      native.emit('sentenceStart', { id, queued: native.queue.length + 1 }, t)
      await settle()
      native.emit('sentenceDone', { id, queued: native.queue.length }, t)
      await settle()
    }
  }
  native.callsOf = (method) => calls.filter((c) => c.method === method)
  return native
}

function fakeDb(rows = {}, device = { lastServerConnectionConfigId: 'cfg-1', serverConnectionConfigs: [{ id: 'cfg-1' }] }) {
  const data = new Map()
  for (const [id, v] of Object.entries(rows)) data.set('localMediaProgress/' + id, v)
  const writes = { local: [], records: 0, finished: [] }
  const clock = { t: 0 }
  const signOutHooks = []
  const db = {
    onSignOut: (hook) => signOutHooks.push(hook),
    serial: (fn) => fn(),
    store: {
      get: async (c, id) => data.get(c + '/' + id),
      put: async (c, id, v) => {
        if (c === 'readAloud') writes.records++
        data.set(c + '/' + id, JSON.parse(JSON.stringify(v)))
      },
      delete: async (c, id) => data.delete(c + '/' + id),
      list: async (c) => [...data.entries()].filter(([k]) => k.startsWith(c + '/')).map(([, v]) => v)
    },
    methods: {
      getDeviceData: async () => device,
      setLocalMediaProgressFinished: async (a) => {
        writes.finished.push(a)
        return { localMediaProgress: { id: a.localLibraryItemId, isFinished: a.isFinished } }
      },
      updateLocalEbookProgress: async (a) => {
        writes.local.push(a)
        const row = data.get('localMediaProgress/' + a.localLibraryItemId) || { id: a.localLibraryItemId, libraryItemId: a.localLibraryItemId }
        const next = { ...row, ebookLocation: a.ebookLocation, ebookProgress: a.ebookProgress, lastUpdate: clock.t }
        data.set('localMediaProgress/' + a.localLibraryItemId, next)
        return { localMediaProgress: next }
      }
    }
  }
  return { db, data, writes, clock, signOutHooks, device }
}

function fakeProgress({ failServer = null } = {}) {
  const writes = []
  return {
    writes,
    progress: {
      updateMedia: async (a) => {
        writes.push(a)
        if (failServer === 'throw') throw new Error('offline')
        if (failServer === 'error') return { error: 'offline' }
        return {}
      }
    }
  }
}

function fakeTimers() {
  const list = []
  return {
    list,
    set: (fn, ms) => {
      const t = { fn, ms, cleared: false }
      list.push(t)
      return t
    },
    clear: (t) => {
      if (t) t.cleared = true
    },
    /** Runs the timers that are still pending, as the clock would once they are due */
    fire: async () => {
      for (const t of list) {
        if (t.cleared) continue
        t.cleared = true
        await t.fn()
        await settle()
      }
    },
    pending: () => list.filter((t) => !t.cleared).length
  }
}

/** A core with the module on (or off) and the fakes. `saved` is a session record already in the store */
async function setup({ screen = false, coreRead = true, known = false, rows, failServer = null, failOpen = null, failAt = null, failCalls = [], saved = null, now = 1_000_000, hang = false, tts = null, rateSaved = null, device = undefined, realHistory = false, real = null, items = [] } = {}) {
  const clock = { t: now }
  const native = fakeNative({ coreRead, failCalls })
  const ebook = fakeEbook({ known, failOpen, failAt, hang, realHistory, real })
  const dbx = device === undefined ? fakeDb(rows) : fakeDb(rows, device)
  dbx.clock.t = clock.t
  if (rateSaved) dbx.data.set('readAloud/rate', { rate: rateSaved })
  if (saved) dbx.data.set('readAloud/' + KEY, JSON.parse(JSON.stringify(saved)))
  for (const item of items) dbx.data.set('localLibraryItems/' + item.id, item) // before the start: the restore reads them
  const progress = fakeProgress({ failServer })
  const timers = fakeTimers()
  const logs = []
  const emits = []
  const mod = readAloudModule(native.bridge, {
    db: dbx.db,
    progress: progress.progress,
    ebook: ebook,
    now: () => clock.t,
    log: (m) => logs.push(m),
    setTimer: timers.set,
    clearTimer: timers.clear,
    tts,
    // ui.emit answers whether a screen got the event (core.js emitToUi): no screen = not delivered
    emitToUi: (event, data) => {
      emits.push({ event, data })
      return { delivered: screen }
    }
  })
  mod.start()
  // A book that never opens holds the queue until its preview timeout: the test fires it itself
  if (!hang) await mod.ready()
  await settle()
  return { clock, native, ebook, dbx, progress, timers, logs, mod, emits }
}

const BOOK = { libraryItemId: 'srv-1', serverConnectionConfigId: 'cfg-1', title: 'Book' }
const LOCAL = { localLibraryItemId: 'local-1', title: 'Book' }

const savedRecord = (over = {}) => ({
  localLibraryItemId: 'local-1',
  serverLibraryItemId: 'srv-1',
  serverConnectionConfigId: 'cfg-1',
  title: 'Book',
  cfi: 'c40',
  spine: 1,
  sentenceId: 40,
  percent: 13.3,
  rate: 1.5,
  streamSeq: 4,
  playing: true,
  savedAt: 1,
  ...over
})

await test('with the switch off nothing is sent, opened or saved', async () => {
  const t = await setup({ coreRead: false })
  const r = await t.mod.begin({ ...LOCAL })
  assert.deepStrictEqual(r, { off: true })
  await t.mod.pause()
  await t.mod.stop()
  assert.strictEqual(t.native.calls.length, 0)
  assert.strictEqual(t.ebook.opens.length, 0)
  assert.strictEqual(t.dbx.writes.local.length, 0)
  assert.strictEqual(t.dbx.writes.records, 0)
})

await test('a fresh start opens the book, sends the start and the first sentences, then tops the queue up only as it drains', async () => {
  const t = await setup()
  const r = await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  assert.strictEqual(r.playing, true)
  assert.strictEqual(t.ebook.opens[0].args.localLibraryItemId, 'local-1', 'a downloaded copy is read from the file')
  const restart = t.native.callsOf('restart')[0].args
  assert.strictEqual(restart.startId, 10)
  assert.deepStrictEqual(restart.sentences.map((s) => s.id), [8, 9, 10, 11, 12, 13, 14], 'history, the start, then FIRST_AFTER sentences')
  assert.strictEqual(restart.done, false)
  assert.strictEqual(restart.streamId, 1)
  assert.strictEqual(restart.rate, 1)
  // The queue is not filled with the whole book: at most HIGH_WATER sentences are sent before any event
  const sentBefore = t.native.queue.length
  assert.ok(sentBefore <= HIGH_WATER, 'queue ' + sentBefore)
  assert.ok(t.native.queue.length >= LOW_WATER)
  await t.native.step(HIGH_WATER - LOW_WATER + 2)
  assert.ok(t.native.callsOf('speak').length >= 1, 'more is sent as the queue drains')
  const sizes = t.native.callsOf('speak').map((c) => c.args.sentences.length)
  assert.ok(sizes.every((n) => n <= CHUNK), 'no chunk is bigger than CHUNK')
  assert.ok(t.native.queue.length <= HIGH_WATER, 'the queue never grows past HIGH_WATER')
})

await test('the stream starts from the saved cursor when begin() has a saved place for this book', async () => {
  const t = await setup({ saved: savedRecord({ playing: false, cfi: 'c50', spine: 1, localLibraryItemId: null }) })
  assert.strictEqual(t.mod.state().restored, true)
  const r = await t.mod.begin({ ...BOOK })
  assert.strictEqual(r.playing, true)
  assert.strictEqual(t.native.callsOf('restart')[0].args.startId, 50)
  assert.strictEqual(t.ebook.opens[0].args.libraryItemId, 'srv-1', 'a book from the server is opened by its server id')
  assert.strictEqual(t.ebook.opens[0].args.serverConnectionConfigId, 'cfg-1')
  assert.strictEqual(t.ebook.streams[0].startCfi, 'c50')
  assert.strictEqual(t.native.callsOf('restart')[0].args.streamId, 5, 'the stream number goes on from the saved one')
})

await test('each finished sentence moves the cursor and saves the record and the device and server position', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  t.clock.t += SAVE_MS
  await t.native.step(1, t.clock.t)
  const st = t.mod.state()
  assert.strictEqual(st.sentenceId, 0)
  assert.strictEqual(st.cfi, 'c0')
  assert.strictEqual(st.percent, (1 / N) * 100, 'percent of the book from the locations')
  const rec = t.dbx.data.get('readAloud/' + KEY)
  assert.strictEqual(rec.cfi, 'c0')
  assert.strictEqual(rec.sentenceId, 0)
  assert.strictEqual(t.dbx.writes.local.length, 1)
  assert.strictEqual(t.dbx.writes.local[0].ebookLocation, 'c0')
  assert.strictEqual(t.dbx.writes.local[0].ebookProgress, 1 / N)
})

await test('the device and server position is written at POSITION_MS, not at every sentence', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  t.clock.t += POSITION_MS
  await t.native.step(1, t.clock.t)
  assert.strictEqual(t.dbx.writes.local.length, 1)
  t.clock.t += 1000
  await t.native.step(1, t.clock.t)
  assert.strictEqual(t.dbx.writes.local.length, 1, 'one second later: held back')
  assert.strictEqual(t.mod.state().sentenceId, 1, 'the cursor still moves')
})

await test('a catch-up burst of sentenceDone events is coalesced: the first is written, the last one after the quiet time', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  // The app came back: native delivers 40 finished sentences at once, all at the same time
  const burst = t.native.queue.splice(0, 40)
  for (const id of burst) t.native.emit('sentenceDone', { id, queued: 0 }, t.clock.t)
  await settle()
  assert.strictEqual(t.mod.state().sentenceId, burst[burst.length - 1], 'the cursor is the last one')
  assert.strictEqual(t.dbx.writes.local.length, 1, 'only the first of the burst is written')
  await t.timers.fire()
  assert.strictEqual(t.dbx.writes.local.length, 2, 'the trailing write after the quiet time')
  assert.strictEqual(t.dbx.writes.local[1].ebookLocation, 'c' + burst[burst.length - 1])
  assert.ok(t.dbx.writes.records <= 3, 'the record is not written for every event: ' + t.dbx.writes.records)
})

await test('an older position never moves a newer device progress back', async () => {
  const t = await setup({ known: true, rows: { 'local-1': { id: 'local-1', lastUpdate: 1_000_000 + 5000, ebookLocation: 'c99', ebookProgress: 0.9 } } })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  // The sentence was finished at 1_001_000: older than the device row (1_005_000)
  await t.native.step(1, 1_001_000)
  assert.strictEqual(t.dbx.writes.local.length, 0, 'the device row is newer: not written')
  assert.strictEqual(t.progress.writes.length, 0, 'and the server is not sent the older one either')
  assert.ok(t.logs.some((m) => /not moved back/.test(m)))
  assert.strictEqual(t.dbx.data.get('localMediaProgress/local-1').ebookLocation, 'c99')
})

await test('while the locations are not known the percent moves by the chapter estimate (not frozen at the saved fraction), and both saves carry it', async () => {
  const t = await setup({ known: false, rows: { 'local-1': { id: 'local-1', lastUpdate: 1, ebookProgress: 0.42 } } })
  await t.mod.startFresh({ ...LOCAL, libraryItemId: 'srv-1', cfi: 'c0' }) // chapter one (spine 1): the middle of the book's second third
  t.clock.t += POSITION_MS
  await t.native.step(1, t.clock.t)
  assert.strictEqual(t.mod.state().percent, 50, 'the estimate of the chapter, not null and not the stale saved fraction')
  assert.strictEqual(t.dbx.writes.local[0].ebookProgress, 0.5)
  assert.strictEqual(t.progress.writes[0].updatePayload.ebookProgress, 0.5, 'sent to the server too')
  assert.strictEqual(t.progress.writes[0].updatePayload.lastUpdate, t.clock.t, 'the server gets the time of the sentence')
})

await test('a restored paused session comes back paused at its place; at start its book is previewed (opened), and nothing is sent', async () => {
  const t = await setup({ saved: savedRecord() })
  const st = t.mod.state()
  assert.strictEqual(st.active, true)
  assert.strictEqual(st.restored, true)
  assert.strictEqual(st.playing, false)
  assert.strictEqual(st.cfi, 'c40')
  assert.strictEqual(st.percent, 13.3)
  assert.strictEqual(st.rate, 1.5, 'the saved speed')
  assert.strictEqual(t.ebook.opens.length, 1, 'the preview at start opens the book')
  assert.strictEqual(t.native.calls.length, 0)
  const pv = t.emits.find((e) => e.event === 'readAloudPreview')
  assert.ok(pv, 'the preview is emitted to the UI at start')
  assert.strictEqual(pv.data.state, 'ready')
  assert.strictEqual(pv.data.currentId, 40)
})

await test('a restored session is paused in the store record too: the record saved while it played says playing false after the restore', async () => {
  const t = await setup({ saved: savedRecord({ playing: true }) })
  assert.strictEqual(t.mod.state().playing, false, 'the core says paused')
  const rec = t.dbx.data.get('readAloud/' + KEY)
  assert.strictEqual(rec.playing, false, 'the record the store holds must agree with the core')
  assert.strictEqual(rec.cfi, 'c40', 'the place is kept')
  assert.strictEqual(rec.sentenceId, 40, 'the place is kept')
})

await test('with the switch off, nothing is previewed or emitted at start', async () => {
  const t = await setup({ coreRead: false, saved: savedRecord() })
  assert.strictEqual(t.ebook.opens.length, 0)
  assert.strictEqual(t.emits.length, 0)
  assert.strictEqual(t.native.calls.length, 0)
})

await test('resume() on a restored session opens the book again and restarts native at the saved sentence', async () => {
  const t = await setup({ saved: savedRecord() })
  const r = await t.mod.resume()
  assert.strictEqual(r.playing, true)
  assert.strictEqual(r.restored, false)
  assert.strictEqual(t.ebook.opens.length, 1)
  assert.strictEqual(t.native.callsOf('restart')[0].args.startId, 40)
  assert.strictEqual(t.native.callsOf('restart')[0].args.rate, 1.5)
})

await test('a core restart in the middle of a session: the saved record has the last sentence, and a new core resumes from it', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  t.clock.t += SAVE_MS
  await t.native.step(5, t.clock.t)
  // The record is throttled: the trailing write has to run before the core is killed (up to QUIET_MS of sentences may be lost)
  await t.timers.fire()
  const rec = t.dbx.data.get('readAloud/' + KEY)
  assert.strictEqual(rec.cfi, 'c4', 'the record holds the fifth sentence')
  // A new core on the same store, the native queue is gone with the old core
  const again = await setup({ saved: rec })
  assert.strictEqual(again.mod.state().cfi, 'c4')
  assert.strictEqual(again.mod.state().restored, true)
  await again.mod.resume()
  assert.strictEqual(again.native.callsOf('restart')[0].args.startId, 4)
  assert.strictEqual(again.native.callsOf('restart')[0].args.streamId, rec.streamSeq + 1, 'the stream number is not reused')
})

await test('pause flushes at once and native pauses; a second begin() plays again without opening the book', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  await t.native.step(2, t.clock.t)
  const paused = await t.mod.pause()
  assert.strictEqual(paused.playing, false)
  assert.strictEqual(t.native.callsOf('pause').length, 1)
  assert.strictEqual(t.dbx.data.get('readAloud/' + KEY).playing, false)
  assert.ok(t.dbx.writes.local.length >= 1, 'the position is written on pause')
  const opened = t.ebook.opens.length
  const played = await t.mod.begin({ ...LOCAL })
  assert.strictEqual(played.playing, true)
  assert.strictEqual(t.native.callsOf('play').length, 1)
  assert.strictEqual(t.ebook.opens.length, opened, 'the book is not opened again')
})

await test('a speed change is kept and sent to native only while it plays', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  await t.mod.setRate(2)
  assert.strictEqual(t.native.callsOf('play').at(-1).args.rate, 2)
  assert.strictEqual(t.dbx.data.get('readAloud/' + KEY).rate, 2, 'kept in the store, not in localStorage')
  await t.mod.pause()
  const before = t.native.callsOf('play').length
  await t.mod.setRate(0.5)
  assert.strictEqual(t.native.callsOf('play').length, before, 'paused: nothing is sent')
  assert.strictEqual(t.mod.state().rate, 0.5)
})

await test('stop clears the native queue, closes the book and forgets the session', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  await t.native.step(1, t.clock.t)
  const st = await t.mod.stop()
  assert.strictEqual(st.active, false)
  assert.strictEqual(t.native.callsOf('stop').length, 1)
  assert.strictEqual(t.ebook.handles[0].closed, true)
  assert.strictEqual(t.dbx.data.has('readAloud/' + KEY), false)
  assert.ok(t.dbx.writes.local.length >= 1, 'the last position was saved before the forget')
})

await test('stop also reaches native for a restored session (its queue may be left from before the core restart)', async () => {
  const t = await setup({ saved: savedRecord() })
  await t.mod.stop()
  assert.strictEqual(t.native.callsOf('stop').length, 1)
  assert.strictEqual(t.dbx.data.has('readAloud/' + KEY), false)
})

await test('the book read to the end is saved as read (fraction 1) and the session is forgotten', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  await t.native.emit('ended', {}, t.clock.t)
  await settle()
  assert.strictEqual(t.dbx.writes.local.at(-1).ebookProgress, 1)
  assert.strictEqual(t.mod.state().active, false)
  assert.strictEqual(t.dbx.data.has('readAloud/' + KEY), false)
})

await test('a server that is offline does not stop reading or the device save', async () => {
  for (const failServer of ['throw', 'error']) {
    const t = await setup({ known: true, failServer })
    await t.mod.startFresh({ ...LOCAL, serverLibraryItemId: 'srv-1', cfi: 'c0' })
    t.clock.t += POSITION_MS
    await t.native.step(3, t.clock.t)
    assert.strictEqual(t.mod.state().sentenceId, 2, failServer)
    assert.strictEqual(t.dbx.writes.local.length, 1, failServer)
    assert.strictEqual(t.progress.writes.length, 1, failServer)
    assert.ok(t.logs.some((m) => /server progress not saved/.test(m)), failServer)
  }
})

await test('a server book that is offline cannot be opened: the start fails, nothing is left running', async () => {
  const t = await setup({ failOpen: 'no network' })
  await assert.rejects(() => t.mod.begin({ ...BOOK }), /no network/)
  assert.strictEqual(t.mod.state().active, false)
  assert.strictEqual(t.native.callsOf('restart').length, 0)
})

await test('a text that fails while it is read stops sending: no end is reported, speech already queued is kept', async () => {
  const t = await setup({ failAt: 20 })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  await t.native.step(HIGH_WATER + 5, t.clock.t)
  assert.strictEqual(t.mod.state().failed, true)
  assert.ok(t.native.callsOf('speak').every((c) => c.args.done === false), 'done is never sent')
  assert.ok(t.logs.some((m) => /the text could not be read/.test(m)))
})

await test('a restart sends a new stream: the native queue is replaced and the old one is not spoken again', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c100' })
  const restarts = t.native.callsOf('restart')
  assert.strictEqual(restarts.length, 2)
  assert.strictEqual(restarts[1].args.startId, 100)
  assert.strictEqual(restarts[1].args.streamId, restarts[0].args.streamId + 1)
  assert.strictEqual(t.ebook.handles[0].closed, true, 'the first book is closed')
})

await test('the native error keeps the session and pauses it; the state event that says stopped forgets it', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  t.native.emit('error', { message: 'speech engine died' }, t.clock.t)
  await settle()
  assert.strictEqual(t.mod.state().playing, false)
  assert.strictEqual(t.mod.state().active, true)
  t.native.emit('state', { playing: false, reason: 'stopped' }, t.clock.t)
  await settle()
  assert.strictEqual(t.mod.state().active, false)
  assert.strictEqual(t.dbx.data.has('readAloud/' + KEY), false)
})

await test('a speech error with a screen open: the screen gets the message, the session is paused and restored at its saved sentence, the place does not move', async () => {
  const t = await setup({ screen: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  await t.native.step(3, t.clock.t)
  const before = t.mod.state()
  t.native.emit('error', { message: 'No voice available for language xx' }, t.clock.t)
  await settle()
  assert.deepStrictEqual(t.emits.filter((e) => e.event === 'readAloudError').map((e) => e.data), [{ message: 'No voice available for language xx' }])
  const after = t.mod.state()
  assert.strictEqual(after.playing, false)
  assert.strictEqual(after.restored, true, 'paused at the saved sentence: a play restarts there')
  assert.strictEqual(after.error, null, 'the screen shows it, the watch gets no error status')
  assert.strictEqual(after.cfi, before.cfi, 'the saved place does not move')
  assert.strictEqual(after.sentenceId, before.sentenceId)
})

await test('a speech error with no screen open: the state carries the error once, and the next play clears it', async () => {
  const t = await setup({ screen: false })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  t.native.emit('error', { message: 'Text-to-speech engine failed to initialize' }, t.clock.t)
  await settle()
  assert.strictEqual(t.mod.state().error, 'Text-to-speech engine failed to initialize')
  assert.strictEqual(t.emits.filter((e) => e.event === 'readAloudError').length, 1)
  await t.mod.resume({})
  await settle()
  assert.strictEqual(t.mod.state().error, null)
})

await test('an error without a message gets the generic text', async () => {
  const t = await setup({ screen: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  t.native.emit('error', {}, t.clock.t)
  await settle()
  assert.deepStrictEqual(t.emits.filter((e) => e.event === 'readAloudError').map((e) => e.data), [{ message: 'Text to speech error' }])
})

await test('the app swiped away (state removed) releases the native session: not running, kept paused at its last sentence', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  await t.native.step(3, t.clock.t)
  t.native.emit('state', { playing: false, reason: 'removed' }, t.clock.t)
  await settle()
  const st = t.mod.state()
  assert.strictEqual(st.active, true)
  assert.strictEqual(st.restored, true, 'not running any more: restored, as after a core restart')
  assert.strictEqual(st.playing, false)
  assert.strictEqual(st.cfi, 'c2')
  assert.strictEqual(t.mod.active(), false)
  assert.strictEqual(t.ebook.handles[0].closed, true, 'the book is closed until it is needed again')
  const rec = t.dbx.data.get('readAloud/' + KEY)
  assert.ok(rec, 'the session is kept')
  assert.strictEqual(rec.cfi, 'c2')
  assert.strictEqual(rec.playing, false)
})

const SWIPE_CASES = [
  ['play', (t) => t.mod.play()],
  ['playPause', (t) => t.mod.playPause()],
  ['a media key PLAY', (t) => t.native.emit('mediaKey', { keyCode: 126 }, t.clock.t)]
]
for (const [name, again] of SWIPE_CASES) {
  await test('after the swipe, ' + name + ' speaks again from the saved sentence (native is restarted, play is never sent)', async () => {
    const t = await setup({ known: true })
    await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
    await t.native.step(3, t.clock.t)
    t.native.emit('state', { playing: false, reason: 'removed' }, t.clock.t)
    await settle()
    await again(t)
    await settle()
    assert.strictEqual(t.mod.state().playing, true)
    assert.strictEqual(t.mod.state().restored, false)
    assert.strictEqual(t.native.callsOf('play').length, 0, 'no play is sent to the gone session')
    const restarts = t.native.callsOf('restart')
    assert.strictEqual(restarts.length, 2)
    assert.strictEqual(restarts[1].args.startId, 2)
    assert.strictEqual(t.native.queue[0], 2)
    assert.strictEqual(t.ebook.opens.length, 2, 'the book is opened again')
  })
}

await test('a system destroy of the service (state destroyed) keeps the session like the swipe; only stopped forgets it', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  await t.native.step(2, t.clock.t)
  t.native.emit('state', { playing: false, reason: 'destroyed' }, t.clock.t)
  await settle()
  assert.strictEqual(t.mod.state().active, true)
  assert.strictEqual(t.mod.state().restored, true)
  assert.strictEqual(t.dbx.data.get('readAloud/' + KEY).cfi, 'c1')
  await t.mod.play()
  assert.strictEqual(t.mod.state().playing, true)
})

await test('a lost native session on play restarts at the saved sentence once: no error, no loop, the saved place stays', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  await t.native.step(3, t.clock.t)
  await t.mod.pause()
  t.native.lose()
  const st = await t.mod.play()
  assert.strictEqual(st.playing, true)
  assert.strictEqual(t.native.callsOf('play').length, 1, 'the one play that found no session')
  const restarts = t.native.callsOf('restart')
  assert.strictEqual(restarts.length, 2, 'one restart at the saved place, no more')
  assert.strictEqual(restarts[1].args.startId, 2)
  await t.timers.fire()
  assert.strictEqual(t.dbx.data.get('readAloud/' + KEY).cfi, 'c2')
})

await test('a lost native session while speech goes on (speak refused): restarts once at the saved sentence, never earlier', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  await t.native.step(5, t.clock.t)
  t.native.alive = false
  await t.native.step(45, t.clock.t)
  await t.timers.fire()
  const restarts = t.native.callsOf('restart')
  assert.strictEqual(restarts.length, 2, 'one restart after the refused speak, no loop')
  const at = restarts[1].args.startId
  assert.ok(at >= 4 && at <= 45, 'the restart is at a sentence already read, not from the top: ' + at)
  assert.ok(Number(t.dbx.data.get('readAloud/' + KEY).cfi.slice(1)) >= at, 'the saved place is not moved back')
  assert.strictEqual(t.mod.state().playing, true)
})

await test('a saved place that cannot be found: play fails, nothing is sent and the saved record is not written', async () => {
  const t = await setup({ known: true, saved: savedRecord({ cfi: 'nowhere', sentenceId: null, playing: false }) })
  const before = JSON.stringify(t.dbx.data.get('readAloud/' + KEY))
  await assert.rejects(t.mod.play(), /could not be found/)
  assert.strictEqual(t.native.calls.length, 0)
  assert.strictEqual(JSON.stringify(t.dbx.data.get('readAloud/' + KEY)), before)
  assert.strictEqual(t.mod.state().restored, true)
})

await test('a chapter jump on a restored session restarts native at the chapter start', async () => {
  const t = await setup({ known: true, saved: savedRecord() })
  await t.mod.jumpToChapter(1)
  let st = t.mod.state()
  assert.strictEqual(st.playing, true)
  assert.strictEqual(st.restored, false)
  assert.strictEqual(t.native.callsOf('restart').at(-1).args.startId, 150, 'the first sentence of chapter 2')
})

await test('a skip on a restored session restarts native at the saved sentence, then moves one sentence on', async () => {
  const t = await setup({ known: true, saved: savedRecord() })
  await t.mod.skip('sentence', 1)
  const st = t.mod.state()
  assert.strictEqual(st.playing, true)
  assert.strictEqual(st.restored, false)
  assert.strictEqual(t.native.callsOf('restart').at(-1).args.startId, 41, 'the sentence after the saved one')
})

await test('the last send says done, and only then can native report the end of the book', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c285' })
  for (let i = 0; i < 40 && t.native.queue.length; i++) await t.native.step(CHUNK, t.clock.t)
  const sends = [...t.native.callsOf('restart'), ...t.native.callsOf('speak')]
  assert.strictEqual(sends.at(-1).args.done, true, 'the book ends in the last call')
  assert.strictEqual(sends.slice(0, -1).some((c) => c.args.done), false)
})

await test('the sentences a restored session shows (its percent) come from the saved record, without the locations', async () => {
  const t = await setup({ saved: savedRecord({ percent: null, cfi: 'c3' }) })
  assert.strictEqual(t.mod.state().percent, null)
  assert.strictEqual(t.mod.state().cfi, 'c3')
})

await test('with the switch on, begin() with nothing to read is a clear error', async () => {
  const t = await setup()
  await assert.rejects(() => t.mod.begin({ title: 'x' }), /needs a book/)
})

await test('the timers and the stored record go away when stopped (no timer left to write after the stop)', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  t.clock.t += QUIET_MS
  await t.native.step(1, t.clock.t)
  await t.mod.stop()
  const before = t.dbx.writes.local.length
  await t.timers.fire()
  assert.strictEqual(t.dbx.writes.local.length, before)
  assert.strictEqual(t.timers.pending(), 0)
})

// ---- S3b: seeks, skips, chapters, chapter sleep, speed, preview, history ----
const sentIds = (c) => c.args.sentences.map((x) => x.id)

await test('a skip by sentence moves from the sentence being read, inside the buffer: no book read, the chapter sleep stays', async () => {
  const sleep = { sentenceDone: [], resets: 0 }
  const t = await setup({ tts: { sentenceDone: (n) => sleep.sentenceDone.push(n), resetChapter: () => sleep.resets++ } })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  await t.mod.armChapter(2)
  await t.native.step(3, t.clock.t)
  const opens = t.ebook.streams.length
  await t.mod.skip('sentence', 2)
  const last = t.native.callsOf('restart').at(-1).args
  // 3 sentences were spoken (10, 11, 12): the one being read is 13, two on is 15
  assert.strictEqual(last.startId, 15)
  assert.strictEqual(t.ebook.streams.length, opens, 'nothing read from the book')
  assert.strictEqual(sleep.resets, 0, 'a skip does not clear the chapter sleep')
  assert.strictEqual(t.native.callsOf('pauseBefore').length, 0, 'the sentence of the chapter is not queued yet')
  for (let i = 0; i < 30 && t.native.queue.length; i++) await t.native.step(CHUNK, t.clock.t)
  assert.deepStrictEqual(t.native.callsOf('pauseBefore').map((c) => c.args), [{ id: 150 }], 'the chapter pause is sent once it is queued')
})

await test('a skip by paragraph goes to the first sentence of the next paragraph; back goes to the start of this one, or of the previous one from its start (Kotlin skip)', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c12' }) // paragraph 3 holds 10-14, so 12 is in its middle
  await t.mod.skip('paragraph', 1)
  assert.strictEqual(t.native.callsOf('restart').at(-1).args.startId, 15, 'paragraph 4 starts at 15')
  await t.mod.skip('paragraph', -1)
  assert.strictEqual(t.native.callsOf('restart').at(-1).args.startId, 10, 'at the start of paragraph 4: back is paragraph 3')
  await t.mod.skip('paragraph', -1)
  assert.strictEqual(t.native.callsOf('restart').at(-1).args.startId, 5, 'at the start of paragraph 3: back is paragraph 2')
  const u = await setup()
  await u.mod.startFresh({ ...LOCAL, cfi: 'c12' })
  await u.mod.skip('paragraph', -1)
  assert.strictEqual(u.native.callsOf('restart').at(-1).args.startId, 10, 'the middle of a paragraph: back to its start')
})

await test('a rewind past the buffer reads the earlier sections and restarts at that sentence with its history', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c200' }) // spine 2; buffer begins at 198
  const r = await t.mod.skip('sentence', -150)
  const restart = t.native.callsOf('restart').at(-1).args
  const streamStart = t.ebook.streams.at(-1)
  assert.strictEqual(streamStart.startCfi, 'c50', 'the restart reads from the target sentence')
  assert.ok(restart.sentences.length > 0)
  assert.ok(r.cfi === 'c50' || r.cfi === 'c200', 'answers the state')
})

await test('REAL handle: the previous sentence from the start of the loaded window is in the earlier section, across the chapter boundary', async () => {
  const t = await setup({ real: {} })
  await t.mod.startFresh({ ...LOCAL, cfi: realCfi(1, 60) }) // the window: chapter one from its first sentence, chapter two after it
  await t.mod.skip('sentence', -60) // to the first sentence of the window
  await t.mod.skip('sentence', -1)
  assert.strictEqual(restartText(t), realSentence(0, 29), 'the last sentence of the front matter, read from the earlier sections')
})

await test('REAL handle: the previous paragraph from the start of the loaded window starts the paragraph before it, in the earlier section', async () => {
  const t = await setup({ real: {} })
  await t.mod.startFresh({ ...LOCAL, cfi: realCfi(1, 60) })
  await t.mod.skip('sentence', -60)
  await t.mod.skip('paragraph', -1)
  assert.strictEqual(restartText(t), realSentence(0, 25), 'the paragraph of sentences 25-29 of the front matter')
})

await test('REAL handle: a rewind of ten sentences from the start of the loaded window reads back across the boundary', async () => {
  const t = await setup({ real: {} })
  await t.mod.startFresh({ ...LOCAL, cfi: realCfi(1, 60) })
  await t.mod.skip('sentence', -60)
  await t.mod.skip('sentence', -10)
  assert.strictEqual(restartText(t), realSentence(0, 20))
})

await test('REAL handle: back by paragraph while paused moves the place without speaking, and walks back across the chapter boundary', async () => {
  const t = await setup({ real: {} })
  await t.mod.startFresh({ ...LOCAL, cfi: realCfi(1, 60) }) // a paragraph start in chapter two
  await t.mod.pause()
  const restarts = t.native.callsOf('restart').length
  for (let i = 0; i < 14; i++) {
    await t.mod.skip('paragraph', -1)
    // the native queue plays what it was sent: nothing is, while paused, so the place only moves by the skips
    await t.native.step(10, t.clock.t)
  }
  assert.strictEqual(t.native.callsOf('restart').length, restarts, 'a paused skip sends no restart (nothing is spoken)')
  assert.strictEqual(t.mod.state().playing, false)
  assert.strictEqual(t.mod.state().cfi, realCfi(0, 20), 'the fourteenth paragraph back is the paragraph of sentences 20-24 in chapter one')
  await t.mod.play()
  assert.strictEqual(restartText(t), realSentence(0, 20), 'play speaks from the place the skips reached')
})

await test('REAL handle: back by paragraph while playing walks on when the last press landed on a paragraph start, even after that sentence was read', async () => {
  const t = await setup({ real: {} })
  await t.mod.startFresh({ ...LOCAL, cfi: realCfi(2, 2) }) // sentence 102: the middle of the paragraph that starts at 100 (chapter three)
  const speak = async (id) => {
    t.native.emit('sentenceStart', { id, queued: 1 }, t.clock.t)
    await settle()
  }
  const done = async (id) => {
    t.native.emit('sentenceDone', { id, queued: 0 }, t.clock.t)
    await settle()
  }
  await speak(t.native.callsOf('restart').at(-1).args.startId)
  // Press 1 (102 being read): back to the start of its paragraph, 100
  await t.mod.skip('paragraph', -1)
  assert.strictEqual(restartText(t), realSentence(2, 0), 'the middle of a paragraph returns to its start')
  // Native reads 100 (short: it is done) and 101 is read when the next press comes: that is still the paragraph 100 was the start of
  const first = t.native.callsOf('restart').at(-1).args.startId
  await speak(first)
  await done(first)
  await speak(first + 1)
  // Press 2: the previous paragraph (sentences 95-99, in chapter two) starts at 95, not 100 again
  await t.mod.skip('paragraph', -1)
  assert.strictEqual(restartText(t), realSentence(1, 65), 'the second press walks back to the paragraph before')
  // Press 3, the same way: 90-94
  const second = t.native.callsOf('restart').at(-1).args.startId
  await speak(second)
  await done(second)
  await speak(second + 1)
  await t.mod.skip('paragraph', -1)
  assert.strictEqual(restartText(t), realSentence(1, 60), 'and the next press the one before that')
})

await test('REAL handle: back by paragraph while playing from the start of the next paragraph walks on past the landing (the speech rolled over it)', async () => {
  const t = await setup({ real: {} })
  await t.mod.startFresh({ ...LOCAL, cfi: realCfi(2, 2) }) // sentence 102, paragraph 100-104
  const speak = async (id) => {
    t.native.emit('sentenceStart', { id, queued: 1 }, t.clock.t)
    await settle()
  }
  const done = async (id) => {
    t.native.emit('sentenceDone', { id, queued: 0 }, t.clock.t)
    await settle()
  }
  const first = t.native.callsOf('restart').at(-1).args.startId
  await speak(first)
  await t.mod.skip('paragraph', -1) // 102 -> the start of its paragraph, 100
  const landed = t.native.callsOf('restart').at(-1).args.startId
  assert.strictEqual(restartText(t), realSentence(2, 0))
  // Native reads paragraph 100-104 through: 100 is read, then 105 (the next paragraph) is being read when the next press comes
  for (let k = 0; k < 5; k++) {
    await speak(landed + k)
    await done(landed + k)
  }
  await speak(landed + 5)
  await t.mod.skip('paragraph', -1)
  assert.strictEqual(restartText(t), realSentence(1, 65), 'the paragraph before the landing (95-99), not the landing again')
})

await test('REAL handle: a section that never loads ends the read in the error path instead of hanging', async () => {
  const t = await setup({ real: { stallSpine: 1 } })
  let settled = false
  const started = t.mod.startFresh({ ...LOCAL, cfi: realCfi(2, 0) }).then(() => (settled = true), () => (settled = true))
  await settle()
  const stalls = t.timers.list.filter((x) => x.ms === STREAM_STALL_MS && !x.cleared)
  assert.ok(stalls.length > 0, 'the read arms a stall timer while it waits for the text')
  for (const s of stalls) {
    s.cleared = true
    await s.fn()
  }
  await started
  await settle()
  assert.strictEqual(settled, true, 'the start ends')
  assert.strictEqual(t.mod.active(), false, 'no session runs without its text')
})

await test('seekToPercent needs the locations: without them nothing moves; with them the restart is at that place', async () => {
  const t = await setup({ known: false })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  const before = t.native.callsOf('restart').length
  await t.mod.seekToPercent(50)
  assert.strictEqual(t.native.callsOf('restart').length, before, 'no locations, no seek')

  const k = await setup({ known: true })
  await k.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  await k.mod.seekToPercent(50)
  const restart = k.native.callsOf('restart').at(-1).args
  assert.strictEqual(restart.sentences[restart.sentences.length - 1].id >= 149, true, 'the seek sends the text from the place on')
  assert.strictEqual(k.ebook.streams.at(-1).startCfi, 'c149', '50% of 300 sentences is the 150th')
})

await test('a chapter jump restarts at the first sentence of the chapter; the chapter sleep is cleared (a restart, not a buffer seek)', async () => {
  const sleep = { resets: 0 }
  const t = await setup({ tts: { sentenceDone: () => {}, resetChapter: () => sleep.resets++ } })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  const st = t.mod.state()
  assert.deepStrictEqual(st.chapters.map((c) => c.title), ['One', 'Two'])
  assert.strictEqual(st.currentChapterIndex, 0)
  await t.mod.jumpToChapter(1)
  const restart = t.native.callsOf('restart').at(-1).args
  assert.strictEqual(restart.startId, 150)
  assert.strictEqual(sleep.resets, 1)
  assert.strictEqual(t.mod.state().currentChapterIndex, 0, 'the chapter is only known once its sentence is spoken')
  await t.native.step(1, t.clock.t)
  assert.strictEqual(t.mod.state().currentChapterIndex, 1)
})

await test('skipChapter: a chapter start when already well into the chapter, else the previous chapter (ttsSession.js skipChapter)', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c160' }) // chapter 2
  await t.native.step(6, t.clock.t) // 6 sentences into chapter 2
  await t.mod.skipChapter(-1)
  assert.strictEqual(t.native.callsOf('restart').at(-1).args.startId, 150, 'more than 3 in: the start of this chapter')
})

await test('the chapter sleep: the core arms a pause before the first sentence of the spine; cancelling sends id null', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  await t.mod.armChapter(2)
  assert.strictEqual(t.native.callsOf('pauseBefore').length, 0, 'not sent yet: the sentence is not in the native queue')
  for (let i = 0; i < 30 && t.native.queue.length; i++) await t.native.step(CHUNK, t.clock.t)
  const pb = t.native.callsOf('pauseBefore')
  assert.deepStrictEqual(pb.map((c) => c.args), [{ id: 150 }], 'the pause is sent once the sentence is queued')
  await t.mod.armChapter(null)
  assert.deepStrictEqual(t.native.callsOf('pauseBefore').at(-1).args, { id: null })
})

await test('a chapter sleep whose sentence is already queued is sent at once: the next sentence of that spine', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  await t.mod.armChapter(1) // spine 1 is where the reading is: the next sentence (11) is the first one of it
  assert.deepStrictEqual(t.native.callsOf('pauseBefore').map((c) => c.args), [{ id: 11 }])
})

await test('the speed is kept in the core store: a new session starts with the saved one, and a change is written', async () => {
  const t = await setup({ rateSaved: 1.7 })
  assert.strictEqual(t.mod.state().rate, 1.7)
  await t.mod.setRate(2.2)
  assert.deepStrictEqual(t.dbx.data.get('readAloud/rate'), { rate: 2.2 })
  assert.strictEqual(t.mod.state().rate, 2.2)
})

await test('a start writes a START mark in the history of the book, a pause a STOP at the same place', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  const hist = t.dbx.data.get('ebookHistory/local-1')
  assert.deepStrictEqual(hist.events.map((e) => e.name), ['Start'])
  await t.mod.pause()
  const after = t.dbx.data.get('ebookHistory/local-1')
  assert.deepStrictEqual(after.events.map((e) => [e.name, e.cfi]), [['Stop', 'c10']], 'the same place: one event, the newer name')
})

await test('no history is written when progress is not kept for the book', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10', keepProgress: false })
  await t.mod.pause()
  assert.strictEqual(t.dbx.data.get('ebookHistory/local-1'), undefined)
})

await test('preview of a restored session opens the book once, shows the sentences around the cursor and the chapters, and sends nothing', async () => {
  const t = await setup({ saved: savedRecord({ playing: false, cfi: 'c160', spine: 2 }) })
  const p = await t.mod.preview()
  assert.strictEqual(p.state, 'ready')
  assert.strictEqual(p.currentId, 160)
  assert.strictEqual(p.items[0].id, 158, 'the fake book gives two sentences before the cursor (the real one gives up to PREVIEW_BEFORE)')
  assert.strictEqual(p.chapterIndex, 1)
  assert.strictEqual(t.native.calls.length, 0, 'nothing sent to native')
  assert.strictEqual(t.ebook.opens.length, 1)
  await t.mod.resume()
  assert.strictEqual(t.ebook.opens.length, 1, 'play uses the book the preview opened')
  assert.strictEqual(t.native.callsOf('restart').length, 1)
})

await test('a restored session whose book does not open in time shows the cover (failed), and nothing is sent', async () => {
  const t = await setup({ hang: true, saved: savedRecord({ playing: false, cfi: 'c160', spine: 2 }) })
  await t.timers.fire() // the preview at start gives up on the book
  await settle()
  assert.strictEqual(t.native.calls.length, 0)
  assert.strictEqual(t.emits.find((e) => e.event === 'readAloudPreview').data.state, 'failed')
})

await test('with the switch off, the new calls answer off and send nothing', async () => {
  const t = await setup({ coreRead: false })
  assert.deepStrictEqual(await t.mod.skip('sentence', 1), { off: true })
  await t.mod.armChapter(2)
  assert.strictEqual(t.native.calls.length, 0)
})

// ---- contract items of the read-core branch (S5a): media keys, restart fields, focus, sleep, speed, preview at start ----
const KEYS = { HEADSETHOOK: 79, STOP: 86, NEXT: 87, PREVIOUS: 88, REWIND: 89, FAST_FORWARD: 90, PLAY: 126, PAUSE: 127, PLAY_PAUSE: 85 }
const key = (t, keyCode) => t.native.emit('mediaKey', { keyCode }, t.clock.t)

await test('restart carries title, author, coverUri, voiceId and lang (null voice when the caller has none)', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10', title: 'Book', author: 'Writer', coverUri: 'file:///c.jpg', lang: 'en' })
  const a = t.native.callsOf('restart')[0].args
  assert.strictEqual(a.title, 'Book')
  assert.strictEqual(a.author, 'Writer')
  assert.strictEqual(a.coverUri, 'file:///c.jpg')
  assert.strictEqual(a.lang, 'en')
  assert.strictEqual(a.voiceId, null)
  await t.mod.pause()
  await t.mod.skip('sentence', 1)
  const b = t.native.callsOf('restart').at(-1).args
  assert.strictEqual(b.title, 'Book', 'a seek restart carries them too')
  assert.strictEqual(b.author, 'Writer')
})

await test('a restored session keeps the notification fields and sends them at its restart', async () => {
  const t = await setup({ saved: savedRecord({ author: 'Writer', coverUri: 'file:///c.jpg', lang: 'de', voiceId: 'v1' }) })
  await t.mod.resume()
  const a = t.native.callsOf('restart')[0].args
  assert.deepStrictEqual([a.title, a.author, a.coverUri, a.lang, a.voiceId], ['Book', 'Writer', 'file:///c.jpg', 'de', 'v1'])
})

await test('a seek into the buffer counts only what native queues: the history before the start is not counted', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  // the first send filled the queue to HIGH_WATER (60): the buffer holds 60 sentences from id 10 (ids 10..69)
  await settle()
  // skip to id 30: a restart from it inside the buffer
  t.native.calls.length = 0
  await t.mod.skip('sentence', 20) // from id 10 (the one being read) to id 30: inside the buffer, a restart from it
  const sent = t.native.callsOf('speak').reduce((n, c) => n + c.args.sentences.length, 0)
  // the buffer starts at id 8 (two sentences of history), so id 30 is index 22: native queues 60 - 22 = 38 of it (history not
  // counted), and the top-up is 60 - 38 = 22 sentences. Counting the history as queued would send none
  assert.strictEqual(sent, 22, 'the top-up after the seek is HIGH_WATER minus what native queues (history is not queued)')
})

await test('a media key: play resumes, pause pauses, play/pause and headset toggle, next/previous are sentences, stop stops, other keys nothing', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  await settle()
  key(t, KEYS.PAUSE); await settle()
  assert.strictEqual(t.native.callsOf('pause').length, 1, 'PAUSE pauses')
  key(t, KEYS.PLAY); await settle()
  assert.strictEqual(t.native.callsOf('play').length, 1, 'PLAY plays when paused')
  key(t, KEYS.PLAY); await settle()
  assert.strictEqual(t.native.callsOf('play').length, 1, 'PLAY while playing is nothing')
  key(t, KEYS.PLAY_PAUSE); await settle()
  assert.strictEqual(t.native.callsOf('pause').length, 2, 'PLAY_PAUSE pauses when playing')
  key(t, KEYS.HEADSETHOOK); await settle()
  assert.strictEqual(t.native.callsOf('play').length, 2, 'HEADSETHOOK plays when paused')
  const restarts = t.native.callsOf('restart').length
  key(t, KEYS.NEXT); await settle()
  assert.strictEqual(t.native.callsOf('restart').at(-1).args.startId, 11, 'NEXT: the sentence after the one being read (10)')
  key(t, KEYS.PREVIOUS); await settle()
  assert.strictEqual(t.native.callsOf('restart').at(-1).args.startId, 10, 'PREVIOUS: back one sentence')
  assert.ok(t.native.callsOf('restart').length > restarts)
  key(t, KEYS.FAST_FORWARD); await settle()
  key(t, KEYS.REWIND); await settle()
  const before = t.native.calls.length
  key(t, 24); await settle() // KEYCODE_VOLUME_UP: not read aloud's
  assert.strictEqual(t.native.calls.length, before, 'an unknown key does nothing')
  key(t, KEYS.STOP); await settle()
  assert.strictEqual(t.native.callsOf('stop').length, 1, 'STOP stops')
  assert.strictEqual(t.mod.state().active, false)
})

await test('a media key with no session does nothing and sends nothing', async () => {
  const t = await setup()
  key(t, KEYS.PLAY); await settle()
  key(t, KEYS.STOP); await settle()
  assert.strictEqual(t.native.calls.length, 0)
})

await test('a media key PLAY on a restored session resumes it (opens the book, restarts native at the cursor)', async () => {
  const t = await setup({ saved: savedRecord() })
  key(t, KEYS.PLAY); await settle()
  assert.strictEqual(t.native.callsOf('restart').length, 1)
  assert.strictEqual(t.mod.state().playing, true)
})

await test('a transient focus loss: focusGained resumes once; the user pausing meanwhile means no resume', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  await settle()
  t.native.emit('state', { playing: false, reason: 'focus' }, t.clock.t); await settle()
  assert.strictEqual(t.mod.state().playing, false)
  t.native.emit('focusGained', {}, t.clock.t); await settle()
  assert.strictEqual(t.native.callsOf('play').length, 1, 'focus back: play is sent')
  assert.strictEqual(t.mod.state().playing, true)
  t.native.emit('focusGained', {}, t.clock.t); await settle()
  assert.strictEqual(t.native.callsOf('play').length, 1, 'a second focusGained with nothing paused by focus: nothing')

  t.native.emit('state', { playing: false, reason: 'focus' }, t.clock.t); await settle()
  await t.mod.pause() // the user paused meanwhile
  t.native.emit('focusGained', {}, t.clock.t); await settle()
  assert.strictEqual(t.native.callsOf('play').length, 1, 'the user paused: focus back does not resume')
})

await test('a pause that is not for focus (reason removed or sleep) is not resumed by focusGained', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  await settle()
  t.native.emit('state', { playing: false, reason: 'removed' }, t.clock.t); await settle()
  t.native.emit('focusGained', {}, t.clock.t); await settle()
  assert.strictEqual(t.native.callsOf('play').length, 0)
})

await test('a chapter sleep armed before a session starts is kept for it, and sent once its sentence is queued', async () => {
  const t = await setup()
  await t.mod.armChapter(2)
  assert.strictEqual(t.native.calls.length, 0)
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  for (let i = 0; i < 30 && t.native.queue.length; i++) await t.native.step(CHUNK, t.clock.t)
  assert.deepStrictEqual(t.native.callsOf('pauseBefore').map((c) => c.args), [{ id: 150 }])
})

await test('a chapter sleep is armed on a restored (paused) session and sent at its restart', async () => {
  const t = await setup({ saved: savedRecord({ cfi: 'c40', spine: 1 }) })
  await t.mod.armChapter(2)
  assert.strictEqual(t.native.callsOf('pauseBefore').length, 0)
  await t.mod.resume()
  for (let i = 0; i < 30 && t.native.queue.length; i++) await t.native.step(CHUNK, t.clock.t)
  assert.deepStrictEqual(t.native.callsOf('pauseBefore').map((c) => c.args), [{ id: 150 }])
})

await test('native pauseBefore reached (state sleep): the chapter pause is used up; the next play does not pause it again', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  await t.mod.armChapter(2)
  for (let i = 0; i < 30 && t.native.queue.length; i++) await t.native.step(CHUNK, t.clock.t)
  t.native.emit('state', { playing: false, reason: 'sleep' }, t.clock.t); await settle()
  assert.strictEqual(t.mod.state().playing, false)
  assert.strictEqual(t.mod.state().chapterSleep, null, 'the pause is used up')
  const n = t.native.callsOf('pauseBefore').length
  await t.mod.play()
  for (let i = 0; i < 30 && t.native.queue.length; i++) await t.native.step(CHUNK, t.clock.t)
  assert.strictEqual(t.native.callsOf('pauseBefore').length, n, 'no new pause for the same chapter')
})

await test('a native speed change (rate event) is kept by the core, stored, and sent to native nothing', async () => {
  const t = await setup()
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  await settle()
  const calls = t.native.calls.length
  t.native.emit('rate', { rate: 2 }, t.clock.t); await settle()
  assert.strictEqual(t.mod.state().rate, 2)
  assert.strictEqual(t.native.calls.length, calls, 'nothing sent back')
  assert.strictEqual(t.dbx.data.get('readAloud/rate').rate, 2, 'saved as the speed')
  await t.mod.pause()
  await t.mod.play()
  assert.strictEqual(t.native.callsOf('play').at(-1).args.rate, 2, 'the next play uses it')
})

await test('the session says when the core last changed it: a restored one from its record, a running one from the sentences', async () => {
  const restored = await setup({ known: true, saved: savedRecord({ savedAt: 777 }) })
  assert.strictEqual(restored.mod.state().updatedAt, 777)
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  assert.strictEqual(t.mod.state().updatedAt, t.clock.t)
  t.clock.t += 5000
  await t.native.step(1, t.clock.t)
  assert.strictEqual(t.mod.state().updatedAt, t.clock.t)
})

await test('enabled() is the switch: true with coreRead on, false with it off', async () => {
  assert.strictEqual(await (await setup({ coreRead: true })).mod.enabled(), true)
  assert.strictEqual(await (await setup({ coreRead: false })).mod.enabled(), false)
})

await test('playPause toggles a running session: pause when playing, play when paused', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  await t.mod.playPause()
  assert.strictEqual(t.native.callsOf('pause').length, 1)
  assert.strictEqual(t.mod.state().playing, false)
  await t.mod.playPause()
  assert.strictEqual(t.native.callsOf('play').length, 1)
  assert.strictEqual(t.mod.state().playing, true)
})

console.log(`\n${passed} readAloud tests passed`)

// ---- the last read session: the account it belongs to, sign-out, and the cover ----

await test('a restored session of another account is forgotten at start: nothing is previewed and the record is gone', async () => {
  const t = await setup({ saved: savedRecord({ serverConnectionConfigId: 'cfg-2' }) })
  assert.strictEqual(t.mod.state().active, false)
  assert.strictEqual(t.dbx.data.has('readAloud/' + KEY), false)
  assert.strictEqual(t.ebook.opens.length, 0, 'the book is not opened')
  assert.strictEqual(t.emits.find((e) => e.event === 'readAloudPreview'), undefined, 'nothing is previewed')
})

await test('nobody signed in: a restored session of a server account is forgotten; a record with no account is kept', async () => {
  const t = await setup({ saved: savedRecord(), device: { lastServerConnectionConfigId: null, serverConnectionConfigs: [] } })
  assert.strictEqual(t.mod.state().active, false)
  assert.strictEqual(t.dbx.data.has('readAloud/' + KEY), false)
  const local = await setup({ saved: savedRecord({ serverConnectionConfigId: undefined, serverLibraryItemId: null }), device: { lastServerConnectionConfigId: null, serverConnectionConfigs: [] } })
  assert.strictEqual(local.mod.state().active, true, 'a downloaded book with no account on the record stays')
})

await test('the signed-in account matches: the restored session is kept and previewed', async () => {
  const t = await setup({ saved: savedRecord() })
  assert.strictEqual(t.mod.state().active, true)
  assert.strictEqual(t.dbx.data.has('readAloud/' + KEY), true)
})

await test('sign-out forgets a restored session of the account and its record (via the db sign-out hook)', async () => {
  const t = await setup({ saved: savedRecord() })
  assert.strictEqual(t.dbx.signOutHooks.length, 1, 'the core registers its sign-out rule')
  t.dbx.signOutHooks[0]()
  await settle()
  await t.mod.ready()
  assert.strictEqual(t.mod.state().active, false)
  assert.strictEqual(t.dbx.data.has('readAloud/' + KEY), false)
  assert.strictEqual(t.native.calls.length, 0, 'a restored session has nothing running natively: nothing is stopped')
})

await test('sign-out stops a running session of the account natively, closes its book and sends nothing else', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...BOOK, cfi: 'c0' })
  await t.native.step(1, t.clock.t)
  await t.mod.signOut()
  assert.strictEqual(t.mod.state().active, false)
  assert.strictEqual(t.native.callsOf('stop').length, 1)
  assert.strictEqual(t.ebook.handles[0].closed, true)
  assert.strictEqual(t.dbx.data.has('readAloud/' + KEY), false)
})

await test('sign-out leaves a session with no account (a downloaded book started with no server) alone', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  await t.mod.signOut()
  assert.strictEqual(t.mod.state().active, true)
})

await test('the cover path of a session is kept in the record and carried in the state (the screen builds the cover from it)', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...BOOK, cfi: 'c0', coverPath: '/library/srv-1/cover.jpg' })
  assert.strictEqual(t.mod.state().coverPath, '/library/srv-1/cover.jpg')
  assert.strictEqual(t.dbx.data.get('readAloud/' + KEY).coverPath, '/library/srv-1/cover.jpg')
  await t.mod.pause()
  const again = await setup({ saved: t.dbx.data.get('readAloud/' + KEY) })
  assert.strictEqual(again.mod.state().restored, true)
  assert.strictEqual(again.mod.state().coverPath, '/library/srv-1/cover.jpg', 'a restored session has its cover path')
})

await test('a resume from a saved place speaks the start sentence first, even with the real history (60 sentences) before it; no position is saved from the history', async () => {
  // ttsSentences.js holds the sentences before the start back and yields them first, unflagged, then the start. The first send
  // used to stop at four sentences, before the start was seen: native got no startId and spoke the history from its first sentence,
  // and each finished history sentence moved the saved place back to the top of that stretch
  const t = await setup({ saved: savedRecord({ cfi: 'c100', spine: 1, sentenceId: 100, playing: false }), realHistory: true })
  const r = await t.mod.resume()
  assert.strictEqual(r.playing, true)
  const restart = t.native.callsOf('restart')[0].args
  assert.strictEqual(restart.startId, 100, 'the restart names the saved sentence')
  assert.strictEqual(t.native.queue[0], 100, 'native speaks from the saved sentence, not from the history')
  await t.native.step(3, t.clock.t)
  await t.timers.fire()
  const saved = t.progress.writes.map((w) => w.updatePayload.ebookLocation)
  assert.ok(saved.length > 0, 'the position is saved as sentences are read')
  assert.ok(saved.every((cfi) => Number(cfi.slice(1)) >= 100), 'the saved place never goes back before the saved one: ' + saved.join(' '))
})

// ---- chapter skip (the watch's commands 10 and 11): while playing, and while paused or restored. A paused skip moves the saved
// place to the chapter's start and speaks nothing; a place that cannot be found changes nothing and saves nothing ----

await test('a chapter skip while playing restarts at the next chapter and saves that place at once', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  await t.mod.skipChapter(1)
  assert.strictEqual(t.native.callsOf('restart').at(-1).args.startId, 150)
  assert.strictEqual(t.dbx.data.get('readAloud/' + KEY).cfi, 'c150', 'the new place is saved')
})

await test('a chapter skip while paused (running, not restored) moves the place without speaking; play starts there', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  await t.mod.pause()
  const restarts = t.native.callsOf('restart').length
  await t.mod.skipChapter(1)
  assert.strictEqual(t.mod.state().cfi, 'c150')
  assert.strictEqual(t.mod.state().playing, false)
  assert.strictEqual(t.native.callsOf('restart').length, restarts, 'nothing is spoken')
  assert.strictEqual(t.dbx.data.get('readAloud/' + KEY).cfi, 'c150', 'the new place is saved')
  await t.mod.resume()
  assert.strictEqual(t.native.callsOf('restart').at(-1).args.startId, 150, 'play starts at the chapter start')
})

await test('a chapter skip while paused releases the paused native queue (stop), so the old chapter is not kept; play restarts at the new one', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c10' })
  await t.mod.pause()
  const stops = t.native.callsOf('stop').length
  await t.mod.skipChapter(1)
  assert.strictEqual(t.native.callsOf('stop').length, stops + 1, 'native is told to stop the paused queue')
  assert.strictEqual(t.mod.state().active, true, 'the session is kept')
  assert.strictEqual(t.mod.state().playing, false)
  await t.mod.resume()
  assert.strictEqual(t.native.callsOf('restart').at(-1).args.startId, 150, 'the new queue starts at the new chapter')
})

await test('a chapter skip on a restored paused session (app closed or swiped away) moves and saves the place; nothing is sent', async () => {
  const t = await setup({ known: true, saved: savedRecord({ playing: false, cfi: 'c40', spine: 1, sentenceId: 40 }) })
  const emitted = t.emits.length
  await t.mod.skipChapter(1)
  const st = t.mod.state()
  assert.strictEqual(st.cfi, 'c150')
  assert.strictEqual(st.currentChapterIndex, 1)
  assert.strictEqual(st.restored, true)
  assert.strictEqual(st.playing, false)
  assert.strictEqual(t.native.calls.length, 0, 'nothing sent to native')
  assert.strictEqual(t.dbx.data.get('readAloud/' + KEY).cfi, 'c150', 'the saved place is the chapter start')
  const pv = t.emits.slice(emitted).find((e) => e.event === 'readAloudPreview')
  assert.ok(pv, 'the screen gets the sentences of the new place')
  assert.strictEqual(pv.data.currentId, 150)
  await t.mod.resume()
  assert.strictEqual(t.native.callsOf('restart').at(-1).args.startId, 150, 'play starts at the chapter start')
})

await test('a chapter skip back while paused: the start of this chapter when the place is past it, else the chapter before', async () => {
  const t = await setup({ known: true, saved: savedRecord({ playing: false, cfi: 'c160', spine: 2, sentenceId: 160 }) })
  await t.mod.skipChapter(-1)
  assert.strictEqual(t.mod.state().cfi, 'c150')
  await t.mod.skipChapter(-1)
  assert.strictEqual(t.mod.state().cfi, 'c0', 'at the start of chapter two: chapter one')
  assert.strictEqual(t.dbx.data.get('readAloud/' + KEY).cfi, 'c0')
})

await test('a chapter skip forward on the last chapter changes nothing and saves nothing', async () => {
  const t = await setup({ known: true, saved: savedRecord({ playing: false, cfi: 'c160', spine: 2, sentenceId: 160 }) })
  const before = JSON.stringify(t.dbx.data.get('readAloud/' + KEY))
  await t.mod.skipChapter(1)
  assert.strictEqual(t.mod.state().cfi, 'c160')
  assert.strictEqual(JSON.stringify(t.dbx.data.get('readAloud/' + KEY)), before)
  assert.strictEqual(t.native.calls.length, 0)
})

await test('a chapter skip without the locations reads the chapter start from the book text (the first sentence of the section)', async () => {
  const t = await setup({ known: false, saved: savedRecord({ playing: false, cfi: 'c40', spine: 1, sentenceId: 40 }) })
  await t.mod.skipChapter(1)
  assert.strictEqual(t.mod.state().cfi, 'c150')
  assert.strictEqual(t.dbx.data.get('readAloud/' + KEY).cfi, 'c150')
  assert.strictEqual(t.native.calls.length, 0)
})

await test('REAL handle: a chapter next on a restored paused session works when the locations are not known (app swiped away): the chapter start is read from the book', async () => {
  const t = await setup({ real: { noLocations: true }, saved: savedRecord({ playing: false, cfi: realCfi(1, 10), spine: 1, sentenceId: null }) })
  await t.mod.skipChapter(1)
  assert.strictEqual(t.mod.state().cfi, realCfi(2, 0), 'the place is the start of chapter two')
  assert.strictEqual(t.mod.state().currentChapterIndex, 1)
  assert.strictEqual(t.dbx.data.get('readAloud/' + KEY).cfi, realCfi(2, 0), 'and it is saved')
  assert.strictEqual(t.native.calls.length, 0, 'nothing sent to native')
})

await test('REAL handle: a chapter back on a restored paused session without locations: the start of this chapter, then the one before', async () => {
  const t = await setup({ real: { noLocations: true }, saved: savedRecord({ playing: false, cfi: realCfi(2, 10), spine: 2, sentenceId: null }) })
  await t.mod.skipChapter(-1)
  assert.strictEqual(t.mod.state().cfi, realCfi(2, 0), 'past the start of chapter two: its start')
  await t.mod.skipChapter(-1)
  assert.strictEqual(t.mod.state().cfi, realCfi(1, 0), 'at the start: chapter one')
  assert.strictEqual(t.dbx.data.get('readAloud/' + KEY).cfi, realCfi(1, 0))
})

await test('REAL handle: locations that fail once are generated again: the percent is the sentence\'s place, not frozen at null', async () => {
  const t = await setup({ real: { locatedSentences: true, generateFails: 1 } })
  await t.mod.startFresh({ ...LOCAL, cfi: realCfi(0, 0) })
  await t.native.step(3, t.clock.t)
  assert.strictEqual(t.mod.state().percent, (2 / 170) * 100, 'the place of the third sentence of the book (170 sentences)')
})

await test('REAL handle: saved locations that do not load are generated instead: the percent is the sentence\'s place', async () => {
  const t = await setup({ real: { locatedSentences: true, loadFails: true } })
  await t.mod.startFresh({ ...LOCAL, cfi: realCfi(0, 0), savedLocations: ['epubcfi(/6/2!/4/2)'] })
  await t.native.step(3, t.clock.t)
  assert.strictEqual(t.mod.state().percent, (2 / 170) * 100)
})

await test('REAL handle: when the locations never come the percent moves with the chapters, never reads 100 before the end, and never goes back while reading on', async () => {
  const t = await setup({ real: { locatedSentences: true, generateFails: Infinity } })
  await t.mod.startFresh({ ...LOCAL, cfi: realCfi(0, 0) })
  await t.native.step(3, t.clock.t)
  assert.strictEqual(t.mod.state().percent, (0.5 / 3) * 100, 'the chapter one estimate (the middle of the first of three chapters)')
  await t.native.step(28, t.clock.t) // sentence 30: the first of chapter two
  assert.strictEqual(t.mod.state().percent, (1.5 / 3) * 100)
  let last = t.mod.state().percent
  for (let i = 0; i < 140; i++) {
    await t.native.step(1, t.clock.t)
    const p = t.mod.state().percent
    if (p === null) break
    assert.ok(p >= last, 'the percent does not go back while reading on')
    assert.ok(p < 100, 'no 100 before the end')
    last = p
  }
})

await test('a chapter skip with no session does nothing', async () => {
  const t = await setup({ known: true })
  const r = await t.mod.skipChapter(1)
  assert.strictEqual(r.active, false)
  assert.strictEqual(t.native.calls.length, 0)
})


// ---- word highlight (the native word range of the sentence being spoken; the core owns the meaning, the screen only draws) ----

const wordEmits = (t) => t.emits.filter((e) => e.event === 'readAloudWord').map((e) => e.data)

await test('wordSpan: the native range is clamped to the sentence and trimmed to the word; a range with no word is nothing', async () => {
  assert.deepStrictEqual(wordSpan('Sentence 0.', 9, 11), { start: 9, end: 11 })
  assert.deepStrictEqual(wordSpan('Sentence 0.', 8, 99), { start: 9, end: 11 }, 'the leading space and the end are cut')
  assert.deepStrictEqual(wordSpan('Sentence 0.', -4, 3), { start: 0, end: 3 })
  assert.strictEqual(wordSpan('Sentence 0.', 8, 9), null, 'a space is not a word')
  assert.strictEqual(wordSpan('Sentence 0.', 'x', 3), null)
  assert.strictEqual(wordSpan('Sentence 0.', 5, 5), null)
})

await test('word events are not forwarded to the screen unless a screen asked for them, and the restart says so', async () => {
  const t = await setup({ known: true })
  await t.mod.begin({ ...LOCAL })
  assert.strictEqual(t.native.callsOf('restart')[0].args.words, false)
  t.native.emit('word', { id: 0, start: 9, end: 11 }, 0)
  await settle()
  assert.deepStrictEqual(wordEmits(t), [])
})

await test('a screen that asks for words: the restart carries the flag, and the word of the sentence being read reaches the screen', async () => {
  const t = await setup({ known: true })
  await t.mod.wantWords(true)
  await t.mod.begin({ ...LOCAL })
  assert.strictEqual(t.native.callsOf('restart')[0].args.words, true)
  t.native.emit('word', { id: 0, start: 9, end: 11 }, 0)
  await settle()
  assert.deepStrictEqual(wordEmits(t), [{ id: 0, start: 9, end: 11 }])
})

await test('a word of a sentence that is not the one being spoken, or a range with no word, is dropped', async () => {
  const t = await setup({ known: true })
  await t.mod.wantWords(true)
  await t.mod.begin({ ...LOCAL })
  t.native.emit('word', { id: 5, start: 0, end: 4 }, 0)
  t.native.emit('word', { id: 0, start: 8, end: 9 }, 0)
  t.native.emit('word', { id: 0, start: 'x', end: 3 }, 0)
  await settle()
  assert.deepStrictEqual(wordEmits(t), [])
})

await test('a word never changes the saved position, writes nothing and sends no state to the screen', async () => {
  const t = await setup({ known: true })
  await t.mod.wantWords(true)
  await t.mod.begin({ ...LOCAL })
  t.native.emit('sentenceStart', { id: 0, queued: 3 }, 0)
  t.native.emit('sentenceDone', { id: 0, queued: 2 }, 0)
  await settle()
  const cfi = t.mod.state().cfi
  const percent = t.mod.state().percent
  const records = t.dbx.writes.records
  const local = t.dbx.writes.local.length
  const saves = t.progress.writes.length
  const states = t.emits.filter((e) => e.event === 'readAloudState').length
  t.native.emit('word', { id: 0, start: 9, end: 11 }, 0)
  t.native.emit('word', { id: 0, start: 0, end: 8 }, 0)
  await settle()
  assert.strictEqual(wordEmits(t).length, 2)
  assert.strictEqual(t.mod.state().cfi, cfi)
  assert.strictEqual(t.mod.state().percent, percent)
  assert.strictEqual(t.dbx.writes.records, records)
  assert.strictEqual(t.dbx.writes.local.length, local)
  assert.strictEqual(t.progress.writes.length, saves)
  assert.strictEqual(t.emits.filter((e) => e.event === 'readAloudState').length, states, 'a word is not a state change')
})

await test('the word is cleared on pause, skip and stop (not sent again when nothing was shown)', async () => {
  for (const action of ['pause', 'skip', 'stop']) {
    const t = await setup({ known: true })
    await t.mod.wantWords(true)
    await t.mod.begin({ ...LOCAL })
    t.native.emit('word', { id: 0, start: 9, end: 11 }, 0)
    await settle()
    if (action === 'pause') await t.mod.pause()
    else if (action === 'skip') await t.mod.skip('sentence', 1)
    else await t.mod.stop()
    assert.deepStrictEqual(wordEmits(t).at(-1), { id: null }, 'cleared on ' + action)
  }
  const quiet = await setup({ known: true })
  await quiet.mod.wantWords(true)
  await quiet.mod.begin({ ...LOCAL })
  await quiet.mod.pause()
  assert.deepStrictEqual(wordEmits(quiet), [], 'no clear is sent when no word was shown')
})

await test('a word is not shown while paused, and turning words off clears the word and tells native', async () => {
  const t = await setup({ known: true })
  await t.mod.wantWords(true)
  await t.mod.begin({ ...LOCAL })
  t.native.emit('word', { id: 0, start: 9, end: 11 }, 0)
  await settle()
  await t.mod.wantWords(false)
  assert.deepStrictEqual(t.native.callsOf('words').at(-1).args, { on: false })
  assert.deepStrictEqual(wordEmits(t).at(-1), { id: null })
  const before = wordEmits(t).length
  t.native.emit('word', { id: 0, start: 0, end: 8 }, 0)
  await settle()
  assert.strictEqual(wordEmits(t).length, before, 'no word after words are turned off')
})

await test('turning words on while a session plays tells native (readAloud.words) at once', async () => {
  const t = await setup({ known: true })
  await t.mod.begin({ ...LOCAL })
  assert.strictEqual(t.native.callsOf('words').length, 0)
  await t.mod.wantWords(true)
  assert.deepStrictEqual(t.native.callsOf('words').map((c) => c.args), [{ on: true }])
})

await test('words go off in the core when the screen stops asking (its view is gone), and on again when it asks', async () => {
  const t = await setup({ known: true })
  await t.mod.wantWords(true)
  await t.mod.begin({ ...LOCAL })
  t.native.emit('word', { id: 0, start: 9, end: 11 }, 0)
  await settle()
  const leases = () => t.timers.list.filter((x) => x.ms === WORDS_LEASE_MS && !x.cleared)
  assert.strictEqual(leases().length, 1, 'a lease is armed while words are wanted')
  // The screen renews: the lease is replaced, not stacked
  await t.mod.wantWords(true)
  assert.strictEqual(leases().length, 1, 'a renewal replaces the lease')
  // The view is gone (WebView, swipe, UI disconnect): nothing renews, the lease runs out
  const lease = leases()[0]
  lease.cleared = true
  await lease.fn()
  await settle()
  assert.deepStrictEqual(t.native.callsOf('words').at(-1).args, { on: false }, 'native is told to stop the words')
  assert.deepStrictEqual(wordEmits(t).at(-1), { id: null }, 'the word is cleared')
  const shown = wordEmits(t).length
  t.native.emit('word', { id: 0, start: 0, end: 8 }, 0)
  await settle()
  assert.strictEqual(wordEmits(t).length, shown, 'no word once the lease ran out')
  // The screen returns and asks again: words are on again
  await t.mod.wantWords(true)
  assert.deepStrictEqual(t.native.callsOf('words').at(-1).args, { on: true })
  t.native.emit('word', { id: 0, start: 0, end: 8 }, 0)
  await settle()
  assert.deepStrictEqual(wordEmits(t).at(-1), { id: 0, start: 0, end: 8 })
})

await test('turning words off by the screen drops its lease', async () => {
  const t = await setup({ known: true })
  await t.mod.wantWords(true)
  await t.mod.wantWords(false)
  assert.strictEqual(t.timers.list.filter((x) => x.ms === WORDS_LEASE_MS && !x.cleared).length, 0)
})

// ---- a server book with a downloaded copy: the copy is read and its progress is saved on it (the watch starts a book by its server id) ----
const DOWNLOAD = { id: 'local-1', libraryItemId: 'srv-1', serverConnectionConfigId: 'cfg-1', media: { ebookFile: { ino: '1' } } }

await test('REAL handle: a server book that has a downloaded ebook is read from the download, and the place is saved on the download too', async () => {
  const t = await setup({ real: {}, known: true, items: [DOWNLOAD] })
  await t.mod.startFresh({ ...BOOK, cfi: realCfi(1, 60) })
  assert.strictEqual(t.ebook.opens[0].args.localLibraryItemId, 'local-1', 'the download is opened, not the server item')
  t.clock.t += POSITION_MS
  await t.native.step(3, t.clock.t)
  await settle()
  assert.ok(t.dbx.writes.local.length >= 1, 'the device progress is written while the session plays')
  assert.strictEqual(t.dbx.writes.local.at(-1).localLibraryItemId, 'local-1')
  assert.ok(t.progress.writes.length >= 1, 'and the server progress')
})

await test('a server book with no downloaded ebook keeps reading the server item', async () => {
  const t = await setup({ real: {}, items: [{ id: 'local-2', libraryItemId: 'srv-1', media: {} }] })
  await t.mod.startFresh({ ...BOOK, cfi: realCfi(1, 60) })
  assert.strictEqual(t.ebook.opens[0].args.libraryItemId, 'srv-1')
  assert.strictEqual(t.ebook.opens[0].args.localLibraryItemId, undefined)
})

await test('a saved session of a server book is resumed from the download when one exists', async () => {
  const t = await setup({ real: {}, items: [DOWNLOAD], saved: savedRecord({ localLibraryItemId: null, playing: false, cfi: realCfi(1, 60), spine: 1 }) })
  await t.mod.begin({ ...BOOK })
  assert.strictEqual(t.ebook.opens[0].args.localLibraryItemId, 'local-1')
})

await test('the book read to the end is marked finished on the download (the local copy of a local book)', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  await t.native.emit('ended', {}, t.clock.t)
  await settle()
  assert.deepStrictEqual(t.dbx.writes.finished, [{ localLibraryItemId: 'local-1', isFinished: true }])
})

await test('a book read to its end on the server only: marked finished on the server, no download to mark', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...BOOK, cfi: 'c0' })
  await t.native.emit('ended', {}, t.clock.t)
  await settle()
  assert.deepStrictEqual(t.dbx.writes.finished, [])
  assert.strictEqual(t.progress.writes.at(-1).updatePayload.isFinished, true)
  assert.strictEqual(t.progress.writes.at(-1).libraryItemId, 'srv-1')
})

// ---- a finished book starts again from its beginning (isFinished, or the saved place at the last sentence); a place the user chose is honored ----
const LAST = realCfi(2, 69) // the book's last sentence (chapter three, the 70th of 140)
const FIRST = realSentence(0, 0)
/** The first sentence native is sent from the top of the book (no start id: nothing is flagged as the start) */
const fromTop = (t) => t.native.callsOf('restart').at(-1).args.sentences[0].text
const finishedRow = (over = {}) => ({ id: 'local-1', localLibraryItemId: 'local-1', isFinished: true, progress: 1, ebookLocation: realCfi(1, 60), ebookProgress: 0.5, lastUpdate: 500, ...over })

await test('FINISHED: a download flagged finished starts again from the beginning, and the flag is cleared on the download', async () => {
  const t = await setup({ real: {}, rows: { 'local-1': finishedRow() } })
  await t.mod.startFresh({ ...LOCAL, cfi: realCfi(1, 60) })
  assert.strictEqual(fromTop(t), FIRST, 'the first sentence of the book is spoken, not the saved place')
  assert.deepStrictEqual(t.dbx.writes.finished, [{ localLibraryItemId: 'local-1', isFinished: false }])
  assert.strictEqual(t.progress.writes.length, 0, 'a download with no server link asks no server')
})

await test('FINISHED: the old finished place goes to the reading history, and the start is recorded from the top', async () => {
  const t = await setup({ real: {}, rows: { 'local-1': finishedRow() } })
  await t.mod.startFresh({ ...LOCAL, cfi: realCfi(1, 60) })
  const events = t.dbx.data.get('ebookHistory/local-1').events
  assert.deepStrictEqual(events.map((e) => [e.name, e.cfi]), [['Finished', realCfi(1, 60)], ['Start', realCfi(0, 0)]])
})

await test('FINISHED: a saved place at the last sentence counts as finished, with no flag: it starts again and the server flag is cleared', async () => {
  const t = await setup({ real: {} })
  await t.mod.startFresh({ ...BOOK, cfi: LAST })
  assert.strictEqual(fromTop(t), FIRST)
  const up = t.progress.writes.find((w) => w.updatePayload.isFinished === false)
  assert.ok(up, 'the server is told the book is not finished')
  assert.strictEqual(up.libraryItemId, 'srv-1')
  assert.strictEqual(up.serverConnectionConfigId, 'cfg-1')
  assert.strictEqual(up.updatePayload.lastUpdate, t.clock.t)
  assert.deepStrictEqual(t.dbx.writes.finished, [], 'no download: nothing to clear on the device')
})

await test('FINISHED: after the restart the place is the start with a new time, so the server place (the last sentence, older) is not further ahead', async () => {
  const t = await setup({ real: {} })
  await t.mod.startFresh({ ...BOOK, cfi: LAST })
  await settle()
  const last = t.progress.writes.at(-1).updatePayload
  assert.strictEqual(last.ebookLocation, realCfi(0, 0), 'the server place is moved to the start')
  assert.strictEqual(last.lastUpdate, t.clock.t, 'with the time of the restart, newer than the server place it replaces')
  assert.strictEqual(t.mod.state().cfi, realCfi(0, 0))
})

await test('FINISHED: a deliberate place on a finished book is honored (the reader page start), and the flag is left as it is', async () => {
  const t = await setup({ real: {}, rows: { 'local-1': finishedRow({ ebookLocation: LAST }) } })
  await t.mod.startFresh({ ...LOCAL, cfi: LAST, chosenPlace: true })
  assert.strictEqual(restartText(t), realSentence(2, 69), 'the chosen sentence is spoken')
  assert.deepStrictEqual(t.dbx.writes.finished, [])
  assert.deepStrictEqual(t.dbx.data.get('ebookHistory/local-1').events.map((e) => e.name), ['Start'], 'no restart: no Finished entry')
})

await test('FINISHED: a start that brings the finished flag from the server (finished: true) restarts it, with no local copy', async () => {
  const t = await setup({ real: {} })
  await t.mod.startFresh({ ...BOOK, cfi: realCfi(1, 60), finished: true })
  assert.strictEqual(fromTop(t), FIRST)
  assert.ok(t.progress.writes.some((w) => w.updatePayload.isFinished === false))
})

await test('FINISHED: a place mid-book that is not finished is started where it is (no restart)', async () => {
  const t = await setup({ real: {}, rows: { 'local-1': finishedRow({ isFinished: false, ebookLocation: realCfi(1, 60) }) } })
  await t.mod.startFresh({ ...LOCAL, cfi: realCfi(1, 60) })
  assert.strictEqual(restartText(t), realSentence(1, 60))
  assert.deepStrictEqual(t.dbx.writes.finished, [])
})

await test('FINISHED: a restored session at the last sentence (play after the app was closed) starts again from the beginning', async () => {
  const t = await setup({ real: {}, saved: savedRecord({ cfi: LAST, spine: 2, sentenceId: 139, playing: false }) })
  await t.mod.resume({})
  assert.strictEqual(fromTop(t), FIRST)
  assert.ok(t.progress.writes.some((w) => w.updatePayload.isFinished === false))
})

await test('FINISHED: a restored finished session whose chapter the user moved to while paused keeps that chapter', async () => {
  const t = await setup({ real: {}, rows: { 'local-1': finishedRow() }, saved: savedRecord({ cfi: LAST, spine: 2, sentenceId: 139, playing: false }) })
  await t.mod.skipChapter(-1) // paused: the start of chapter three (the place the user chose), nothing spoken
  assert.strictEqual(t.native.callsOf('restart').length, 0)
  await t.mod.resume({})
  assert.strictEqual(restartText(t), realSentence(2, 0), 'the chapter the user chose is read, not the book from the top')
})

await test('NOTHING TO READ: a start that finds no text sends nothing to native and leaves no session', async () => {
  const t = await setup({ failAt: 0 })
  await assert.rejects(() => t.mod.startFresh({ ...LOCAL, cfi: 'c0' }))
  assert.strictEqual(t.native.callsOf('restart').length, 0, 'native is not told to start')
  assert.strictEqual(t.mod.state().active, false)
})
