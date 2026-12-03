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
import { CMD, KEY, KIND, STATE } from '../pebble/protocol'

const N = 300
// Sentences 0-149 are in chapter 1 (spine 1), 150-299 in chapter 2 (spine 2). The cfi of sentence i is 'c' + i
const SENTENCES = Array.from({ length: N }, (_, i) => ({ text: 'Sentence ' + i + '.', cfi: 'c' + i, spine: i < 150 ? 1 : 2 }))
const CHAPTERS = [
  { id: 'c1', title: 'One', spine: 1, href: 'a' },
  { id: 'c2', title: 'Two', spine: 2, href: 'b' }
]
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
function process_({ store = new Map() } = {}) {
  const w = { sent: [], calls: [], hangRestart: false, failRestart: false, ebook: fakeEbook() }
  const answer = async (connector, method, args) => {
    if (connector === 'system') return method === 'flags' ? { coreRead: true } : { connected: true }
    if (connector === 'readAloud') {
      w.calls.push(method)
      if (method === 'restart' && w.hangRestart) return new Promise(() => {})
      if (method === 'restart' && w.failRestart) throw new Error('native refused restart')
      return {}
    }
    if (connector === 'player') return method === 'bind' ? { live: false } : method === 'getState' ? { live: false, loaded: false, idle: false, session: null } : {}
    if (connector === 'pebble') {
      if (method === 'savedRate') return 1
      if (method === 'device.volume') return 0
      if (method === 'pebble.send') { w.sent.push(args.items); return {} }
      if (method === 'local.books') return []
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
  const db = {
    onSignOut: () => {},
    serial: (fn) => fn(),
    store: {
      get: async (c, id) => store.get(c + '/' + id) ?? null,
      put: async (c, id, v) => { store.set(c + '/' + id, JSON.parse(JSON.stringify(v))) },
      delete: async (c, id) => { store.delete(c + '/' + id) }
    },
    methods: {
      getDeviceData: async () => DEVICE,
      getLocalLibraryItem: async () => ({}),
      updateLocalEbookProgress: async (a) => ({ localMediaProgress: { id: a.localLibraryItemId, ebookLocation: a.ebookLocation, ebookProgress: a.ebookProgress, lastUpdate: 1 } })
    }
  }
  const timers = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t }
  const readAloud = readAloudModule(bridge, { db, progress: { updateMedia: async () => ({}) }, ebook: w.ebook, now: () => 1_000_000, log: () => {}, setTimer: timers, clearTimer: clearTimeout, tts: null, emitToUi: () => {} })
  readAloud.start()
  const api = { resolveServer: async () => null, request: async () => ({ error: 'offline' }) }
  const mod = pebbleModule(bridge, { api, server: {}, db, readAloud, log: () => {}, sleep: async () => {}, applyWaitMs: 50 })
  return { w, bridge, mod, readAloud, store, ready: async () => { await readAloud.ready(); await settle() } }
}

/** The watch's command, as the native side hands it to the core (`run` is the entry point the core serves) */
const command = (p, c) => within(p.mod.run('handle', [{ [KEY.Command.id]: c }]), 3000, 'command ' + c)
/** The last status the watch was sent, by name */
function lastStatus(w) {
  const items = w.sent.filter((items) => items.some(([id]) => id === KEY.State.id)).pop()
  assert.ok(items, 'a status was sent')
  return Object.fromEntries(items.map(([id, , v]) => [NAME[id], v]))
}
const sentCount = (w) => w.sent.filter((items) => items.some(([id]) => id === KEY.State.id)).length

const tests = {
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
    assert.notEqual(lastStatus(p.w).state, STATE.ERROR)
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
  }
}

let failed = 0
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
