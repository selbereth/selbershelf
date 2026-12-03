/**
 * Tests for utils/core/modules/readAloud.js (slice S3a): the core owns the read-aloud session. Fake native (the `readAloud`
 * connector, a queue that the test drains with sentenceStart/sentenceDone events), fake EPUB handle, fake db store, fake
 * progress module, fake clock and fake timers. Run: npm run test:core
 */
import assert from 'node:assert'
import { readAloudModule, LOW_WATER, HIGH_WATER, CHUNK, FIRST_AFTER, SAVE_MS, POSITION_MS, QUIET_MS, KEY } from './modules/readAloud'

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
function fakeEbook({ known = false, failOpen = null, failAt = null } = {}) {
  const opens = []
  const streams = []
  const handles = []
  const ebook = {
    opens,
    streams,
    handles,
    async open(args, opts = {}) {
      if (failOpen) throw new Error(failOpen)
      opens.push({ args, opts })
      const handle = {
        closed: false,
        spineOf: (cfi) => (SENTENCES.find((s) => s.cfi === cfi) || { spine: 0 }).spine,
        percentOf: (cfi) => (known && cfi ? (Number(cfi.slice(1)) + 1) / N : null),
        close() {
          this.closed = true
        },
        sentences(o = {}) {
          streams.push(o)
          const k = o.startCfi ? SENTENCES.findIndex((s) => s.cfi === o.startCfi) : -1
          return (async function* () {
            for (let i = k < 0 ? 0 : Math.max(0, k - 2); i < N; i++) {
              if (failAt !== null && i === failAt) throw new Error('the text failed')
              yield { id: i, text: SENTENCES[i].text, cfi: SENTENCES[i].cfi, spine: SENTENCES[i].spine, paragraph: 1, ...(i === k ? { atStart: true } : {}) }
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

/** Fake native: the readAloud calls go to `calls`; its queue holds the ids it would speak; events are sent by the test */
function fakeNative({ coreRead = true, failCalls = [] } = {}) {
  const calls = []
  const handlers = new Map()
  const native = { calls, queue: [] }
  native.bridge = {
    call: async (connector, method, args = {}) => {
      if (connector === 'system' && method === 'flags') return { coreRead }
      if (connector !== 'readAloud') throw new Error('unexpected ' + connector + '.' + method)
      calls.push({ method, args: JSON.parse(JSON.stringify(args)) })
      if (failCalls.includes(method)) throw new Error('native refused ' + method)
      if (method === 'restart') native.queue = args.sentences.map((s) => s.id).filter((id) => args.startId === undefined || id >= args.startId)
      if (method === 'speak') native.queue.push(...args.sentences.map((s) => s.id))
      if (method === 'stop') native.queue = []
      return {}
    },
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

function fakeDb(rows = {}) {
  const data = new Map()
  for (const [id, v] of Object.entries(rows)) data.set('localMediaProgress/' + id, v)
  const writes = { local: [], records: 0 }
  const clock = { t: 0 }
  const db = {
    serial: (fn) => fn(),
    store: {
      get: async (c, id) => data.get(c + '/' + id),
      put: async (c, id, v) => {
        if (c === 'readAloud') writes.records++
        data.set(c + '/' + id, JSON.parse(JSON.stringify(v)))
      },
      delete: async (c, id) => data.delete(c + '/' + id)
    },
    methods: {
      updateLocalEbookProgress: async (a) => {
        writes.local.push(a)
        const row = data.get('localMediaProgress/' + a.localLibraryItemId) || { id: a.localLibraryItemId, libraryItemId: a.localLibraryItemId }
        const next = { ...row, ebookLocation: a.ebookLocation, ebookProgress: a.ebookProgress, lastUpdate: clock.t }
        data.set('localMediaProgress/' + a.localLibraryItemId, next)
        return { localMediaProgress: next }
      }
    }
  }
  return { db, data, writes, clock }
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
async function setup({ coreRead = true, known = false, rows, failServer = null, failOpen = null, failAt = null, failCalls = [], saved = null, now = 1_000_000 } = {}) {
  const clock = { t: now }
  const native = fakeNative({ coreRead, failCalls })
  const ebook = fakeEbook({ known, failOpen, failAt })
  const dbx = fakeDb(rows)
  dbx.clock.t = clock.t
  if (saved) dbx.data.set('readAloud/' + KEY, JSON.parse(JSON.stringify(saved)))
  const progress = fakeProgress({ failServer })
  const timers = fakeTimers()
  const logs = []
  const mod = readAloudModule(native.bridge, {
    db: dbx.db,
    progress: progress.progress,
    ebook: ebook,
    now: () => clock.t,
    log: (m) => logs.push(m),
    setTimer: timers.set,
    clearTimer: timers.clear
  })
  mod.start()
  await mod.ready()
  await settle()
  return { clock, native, ebook, dbx, progress, timers, logs, mod }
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

await test('while the locations are not known the percent is not written: the saved fraction stays', async () => {
  const t = await setup({ known: false, rows: { 'local-1': { id: 'local-1', lastUpdate: 1, ebookProgress: 0.42 } } })
  await t.mod.startFresh({ ...LOCAL, libraryItemId: 'srv-1', cfi: 'c0' })
  t.clock.t += POSITION_MS
  await t.native.step(1, t.clock.t)
  assert.strictEqual(t.mod.state().percent, null)
  assert.strictEqual(t.dbx.writes.local[0].ebookProgress, 0.42, 'kept, not reset to 0')
  assert.strictEqual(t.progress.writes[0].updatePayload.ebookProgress, undefined, 'and not sent to the server')
  assert.strictEqual(t.progress.writes[0].updatePayload.lastUpdate, t.clock.t, 'the server gets the time of the sentence')
})

await test('a restored paused session comes back paused at its place, without opening or sending anything', async () => {
  const t = await setup({ saved: savedRecord() })
  const st = t.mod.state()
  assert.strictEqual(st.active, true)
  assert.strictEqual(st.restored, true)
  assert.strictEqual(st.playing, false)
  assert.strictEqual(st.cfi, 'c40')
  assert.strictEqual(st.percent, 13.3)
  assert.strictEqual(st.rate, 1.5, 'the saved speed')
  assert.strictEqual(t.ebook.opens.length, 0)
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

await test('the app swiped away (state removed) keeps the session paused at its last sentence', async () => {
  const t = await setup({ known: true })
  await t.mod.startFresh({ ...LOCAL, cfi: 'c0' })
  await t.native.step(3, t.clock.t)
  t.native.emit('state', { playing: false, reason: 'removed' }, t.clock.t)
  await settle()
  const st = t.mod.state()
  assert.strictEqual(st.active, true)
  assert.strictEqual(st.playing, false)
  assert.strictEqual(t.dbx.data.get('readAloud/' + KEY).cfi, 'c2')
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

console.log(`\n${passed} readAloud tests passed`)
