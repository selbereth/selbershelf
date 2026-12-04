/**
 * Regression tests for the watch hub (utils/pebble/hub.js) that need a fuller native stub than hub.test.js.
 * Run with the rest of the core tests: npm run test:core (this file is in utils/pebble).
 *
 * A downloaded EPUB started from the watch takes the newer of its local place and the server's (todo 2026-11-19: hub.js ebookPlace
 * used only the local one). The audiobook start already takes the newer server progress (commit 341dc0fc).
 */
import assert from 'node:assert'
import { createHub } from './hub'
import { CMD, KEY, LEVEL } from './protocol'

const tests = []
const test = (name, fn) => tests.push([name, fn])

/** A downloaded EPUB ("Book B") with a local place at 10 % and a server place at 40 %. */
function downloadedEbookNative({ localUpdate, serverUpdate }) {
  const started = []
  const native = {
    audio: { pause: async () => {}, state: async () => ({ live: false, playing: false, time: 0, speed: 1, session: null }) },
    tts: {
      state: async () => ({ live: true, playing: true, rate: 1, snapshot: null }),
      startNew: async (args) => started.push(args)
    },
    device: { volume: async () => 5, adjustVolume: async () => {} },
    api: {
      get: async (path) => {
        if (path.startsWith('/api/libraries/lib1/personalized')) {
          return { ok: true, json: [{ type: 'book', label: 'Continue Listening', entities: [{ id: 'b', mediaType: 'book', media: { metadata: { title: 'Book B' }, numTracks: 0, ebookFormat: 'epub' } }] }] }
        }
        if (path === '/api/me/progress/b') return { ok: true, json: { ebookLocation: 'epubcfi(/6/40)', ebookProgress: 0.4, lastUpdate: serverUpdate } }
        return { ok: false, status: 500 }
      },
      lastLibraryId: async () => 'lib1'
    },
    local: {
      books: async () => [{ id: 'local_b', libraryItemId: 'b', title: 'Book B', hasAudio: false, hasEpub: true }],
      ebookProgress: async () => ({ ebookLocation: 'epubcfi(/6/2)', ebookProgress: 0.1, lastUpdate: localUpdate })
    },
    pebble: { send: async () => {} }
  }
  return { native, started }
}

async function startDownloadedEbook(args) {
  const { native, started } = downloadedEbookNative(args)
  const hub = createHub(native)
  await hub.handle({ [KEY.Command.id]: CMD.BROWSE, [KEY.ListLevel.id]: LEVEL.SHELVES, [KEY.ArgItem.id]: 0 })
  // shelf 0 is the server's "Continue Listening" (no local id); shelf 1 is "Downloaded", where the local copy is started
  await hub.handle({ [KEY.Command.id]: CMD.START_BOOK, [KEY.ArgShelf.id]: 1, [KEY.ArgItem.id]: 0, [KEY.ArgFormat.id]: 0 })
  assert.strictEqual(started.length, 1, 'read aloud was started')
  return started[0]
}

test('control: a downloaded ebook starts at its local place when that is the newer one', async () => {
  const start = await startDownloadedEbook({ localUpdate: 300, serverUpdate: 200 })
  assert.strictEqual(start.cfi, 'epubcfi(/6/2)')
  assert.strictEqual(start.localLibraryItemId, 'local_b')
})

test('a downloaded ebook starts at the server place when the server place is newer', async () => {
  const start = await startDownloadedEbook({ localUpdate: 100, serverUpdate: 200 })
  assert.strictEqual(start.cfi, 'epubcfi(/6/40)')
  assert.strictEqual(start.localLibraryItemId, 'local_b')
})

// The watch's chapter skip (commands 10 and 11) is merged: next and previous chapter are the chapter start of the audiobook (audio.seek),
// or of the read-aloud session (tts.skipChapter). Skip forward and back stay the app's own jump amount.
test('the watch has chapter skip: commands 10 and 11 are chapter starts; skip forward and back are the audiobook jump', async () => {
  assert.deepStrictEqual(Object.keys(CMD).sort(), ['BOOST_DOWN', 'BOOST_UP', 'BROWSE', 'CHAPTER_NEXT', 'CHAPTER_PREV', 'HELLO', 'PLAY_PAUSE', 'SKIP_BACK', 'SKIP_FORWARD', 'SPEED_DOWN', 'SPEED_UP', 'START_BOOK', 'VOLUME_DOWN', 'VOLUME_UP'])
  assert.deepStrictEqual([CMD.CHAPTER_NEXT, CMD.CHAPTER_PREV], [10, 11])
  const calls = []
  const rec = (name) => async (...args) => { calls.push([name, ...args]) }
  const native = {
    audio: {
      state: async () => ({ live: true, playing: true, time: 125, speed: 1, lastUpdatedAt: 100, session: { title: 'Book One', duration: 3600, chapters: [{ title: 'Intro', start: 0, end: 100 }, { title: 'Two', start: 100, end: 400 }] } }),
      jump: rec('audio.jump'), seek: rec('audio.seek'), pause: rec('audio.pause'), playPause: rec('audio.playPause'), setSpeed: rec('audio.setSpeed')
    },
    tts: { state: async () => ({ live: false, playing: false, rate: 1, snapshot: null }), skip: rec('tts.skip'), skipChapter: rec('tts.skipChapter') },
    device: { volume: async () => 5, adjustVolume: rec('device.adjustVolume') },
    api: { get: async () => ({ ok: false, status: 500 }), lastLibraryId: async () => 'lib1' },
    local: { books: async () => [], ebookProgress: async () => null },
    pebble: { send: async () => {} }
  }
  const hub = createHub(native)
  await hub.handle({ [KEY.Command.id]: CMD.SKIP_FORWARD })
  await hub.handle({ [KEY.Command.id]: CMD.SKIP_BACK })
  await hub.handle({ [KEY.Command.id]: CMD.CHAPTER_PREV }) // 25 s into "Two": back to its start
  await hub.handle({ [KEY.Command.id]: CMD.CHAPTER_NEXT }) // no chapter after "Two"
  const jumps = calls.filter((c) => c[0] === 'audio.jump')
  assert.deepStrictEqual(jumps, [['audio.jump', true, 1], ['audio.jump', false, 1]], 'forward and back are the app jump, one each')
  assert.deepStrictEqual(calls.filter((c) => c[0] === 'audio.seek'), [['audio.seek', 100]], 'the chapter command seeks to the chapter start, once')
  assert.ok(!calls.some((c) => c[0] === 'tts.skipChapter'), 'no read aloud when none is running')
})

let passed = 0
let failed = 0
for (const [name, fn] of tests) {
  try {
    await fn()
    passed++
    console.log('ok    ' + name)
  } catch (error) {
    failed++
    console.log('FAIL  ' + name + '\n' + error.stack)
  }
}
console.log(`pebble regression: ${passed} ok, ${failed} failed`)
if (failed) process.exit(1)
