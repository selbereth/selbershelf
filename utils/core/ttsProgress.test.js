import assert from 'assert'
import { ttsProgressModule, SNAPSHOT_MS, PROGRESS_MS } from './modules/ttsProgress'

// Fake native (the stored snapshot, the tts/sentenceDone event), the db write queue and the server progress module.
// The clock is the test's: each sentence is delivered at the time the test sets.
function setup({ session = { localLibraryItemId: 'local-1', serverLibraryItemId: 'srv-1', keepProgress: true, progress: 0, cfi: 'epubcfi(/6/2)', savedAt: 1 }, rows = {}, failServer = false } = {}) {
  const clock = { t: 1_000_000 }
  const stored = { session: session === null ? null : JSON.stringify(session) }
  const handlers = new Map()
  const calls = []
  const localWrites = []
  const serverWrites = []
  const bridge = {
    call: async (connector, method, args) => {
      calls.push(connector + '.' + method)
      if (connector === 'tts' && method === 'getSnapshot') return { session: stored.session }
      if (connector === 'tts' && method === 'updateSnapshot') {
        const s = JSON.parse(stored.session)
        stored.session = JSON.stringify({ ...s, cfi: args.cfi, savedAt: args.savedAt })
        return undefined
      }
      throw new Error('unexpected ' + connector + '.' + method)
    },
    on: (c, e, h) => handlers.set(c + '/' + e, h)
  }
  const db = {
    serial: (fn) => fn(),
    store: { get: async (collection, id) => (collection === 'localMediaProgress' ? rows[id] : undefined) },
    methods: {
      updateLocalEbookProgress: async (a) => {
        localWrites.push(a)
        return { localMediaProgress: a }
      }
    }
  }
  const progress = {
    updateMedia: async (a) => {
      serverWrites.push(a)
      if (failServer) throw new Error('offline')
      return {}
    }
  }
  const logs = []
  const mod = ttsProgressModule(bridge, { progress, db, now: () => clock.t, log: (m) => logs.push(m) })
  mod.start()
  const fire = async (cfi, spine = 1) => {
    const h = handlers.get('tts/sentenceDone')
    h({ id: 1, cfi, spine, nextSpine: spine })
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
  }
  return { clock, stored, calls, localWrites, serverWrites, fire, logs, handlers, mod }
}

const tests = {
  async 'a finished sentence saves the snapshot cfi and the device and server progress'() {
    const t = setup()
    await t.fire('epubcfi(/6/10!/4/2)')
    assert.ok(t.calls.includes('tts.updateSnapshot'), 'the stored snapshot is updated')
    assert.strictEqual(JSON.parse(t.stored.session).cfi, 'epubcfi(/6/10!/4/2)')
    assert.strictEqual(t.localWrites.length, 1)
    assert.strictEqual(t.localWrites[0].localLibraryItemId, 'local-1')
    assert.strictEqual(t.localWrites[0].ebookLocation, 'epubcfi(/6/10!/4/2)')
    assert.strictEqual(t.serverWrites.length, 1)
    assert.strictEqual(t.serverWrites[0].libraryItemId, 'srv-1')
    assert.strictEqual(t.serverWrites[0].updatePayload.ebookLocation, 'epubcfi(/6/10!/4/2)')
  },

  async 'the local ebookLocation is the last cfi after a run of sentences, and progress is written at its interval'() {
    const t = setup()
    await t.fire('cfi-a')
    for (let i = 1; i <= 30; i++) {
      t.clock.t += 1000
      await t.fire('cfi-' + i)
    }
    const last = t.localWrites[t.localWrites.length - 1]
    assert.strictEqual(last.ebookLocation, 'cfi-30')
    assert.strictEqual(JSON.parse(t.stored.session).cfi, 'cfi-30')
    // 30 s of sentences: the first save, then one each PROGRESS_MS
    assert.strictEqual(t.localWrites.length, 3)
    assert.strictEqual(t.serverWrites.length, 3)
  },

  async 'throttling: sentences inside the snapshot interval are not written; the snapshot follows SNAPSHOT_MS'() {
    const t = setup()
    await t.fire('cfi-0')
    const snapshots = () => t.calls.filter((c) => c === 'tts.updateSnapshot').length
    assert.strictEqual(snapshots(), 1)
    t.clock.t += SNAPSHOT_MS - 1
    await t.fire('cfi-early')
    assert.strictEqual(snapshots(), 1, 'a sentence inside the interval does not write')
    assert.strictEqual(JSON.parse(t.stored.session).cfi, 'cfi-0')
    t.clock.t += 1
    await t.fire('cfi-due')
    assert.strictEqual(snapshots(), 2)
    assert.strictEqual(JSON.parse(t.stored.session).cfi, 'cfi-due')
    assert.strictEqual(t.localWrites.length, 1, 'progress is not due yet')
  },

  async 'the progress interval is PROGRESS_MS, not the snapshot interval'() {
    const t = setup()
    await t.fire('cfi-0')
    t.clock.t += PROGRESS_MS - 1
    await t.fire('cfi-1')
    assert.strictEqual(t.localWrites.length, 1)
    t.clock.t += 1
    await t.fire('cfi-2')
    assert.strictEqual(t.localWrites.length, 2)
    assert.strictEqual(t.localWrites[1].ebookLocation, 'cfi-2')
  },

  async 'a stored ebook progress is kept: the cfi is saved without writing 0 over it'() {
    const t = setup({ rows: { 'local-1': { id: 'local-1', ebookProgress: 0.42 } } })
    await t.fire('cfi-x')
    assert.strictEqual(t.localWrites[0].ebookProgress, 0.42)
    assert.strictEqual(t.serverWrites[0].updatePayload.ebookProgress, 0.42)
  },

  async 'with no stored progress the screen\'s saved progress is used, and nothing is sent for an unknown one'() {
    const t = setup({ session: { localLibraryItemId: 'local-1', serverLibraryItemId: null, keepProgress: true, progress: 37.5 } })
    await t.fire('cfi-y')
    assert.strictEqual(t.localWrites[0].ebookProgress, 0.375)
    assert.strictEqual(t.serverWrites.length, 0, 'no server item, no server write')
  },

  async 'no stored session (nothing read aloud): nothing is written and nothing is updated'() {
    const t = setup({ session: null })
    await t.fire('cfi-z')
    assert.strictEqual(t.localWrites.length, 0)
    assert.strictEqual(t.serverWrites.length, 0)
    assert.ok(!t.calls.includes('tts.updateSnapshot'))
  },

  async 'keepProgress off: nothing is written'() {
    const t = setup({ session: { localLibraryItemId: 'local-1', serverLibraryItemId: 'srv-1', keepProgress: false } })
    await t.fire('cfi-q')
    assert.strictEqual(t.localWrites.length, 0)
    assert.strictEqual(t.serverWrites.length, 0)
  },

  async 'a failing server write is logged, the local save and the next sentences still go on'() {
    const t = setup({ failServer: true })
    await t.fire('cfi-1')
    assert.strictEqual(t.localWrites.length, 1, 'the device save is not held up by the server')
    assert.ok(t.logs.some((m) => m.includes('offline')), 'the failure is logged')
    t.clock.t += SNAPSHOT_MS
    await t.fire('cfi-2')
    assert.strictEqual(JSON.parse(t.stored.session).cfi, 'cfi-2')
  }
}

let failed = 0
for (const [name, fn] of Object.entries(tests)) {
  try {
    await fn()
    console.log('ok - ' + name)
  } catch (e) {
    failed++
    console.log('FAIL - ' + name + '\n  ' + (e && e.stack))
  }
}
console.log(`${Object.keys(tests).length - failed} passed, ${failed} failed`)
if (failed) process.exitCode = 1
