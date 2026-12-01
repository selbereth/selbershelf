/**
 * Regression tests for the read-aloud session (utils/tts/ttsSession.js).
 * Problem: after the app came back from the background, the missed sentences arrived as a burst and the reader turned
 * through every page read meanwhile (Pixel, 2026-11-20, log 15:39: 15 page redraws and 22 progress saves in about 6 s).
 * Fix (commit cd4557bb, merged): keep the newest sentence and show it once the burst is quiet for 700 ms.
 * The native plugins are stubbed (utils/tts/test-stubs); the session itself is the real module.
 * Run: npm run test:js
 */
import assert from 'node:assert'
import session from './ttsSession.js'
import { AbsTts } from './test-stubs/capacitor.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let passed = 0
const test = async (name, fn) => {
  await fn()
  passed++
  console.log('ok    ' + name)
}

const memory = {}
globalThis.localStorage = { getItem: (k) => (k in memory ? memory[k] : null), setItem: (k, v) => { memory[k] = String(v) }, removeItem: (k) => { delete memory[k] } }

const commits = []
session.init(
  {
    state: { tts: { active: true, libraryItemId: 'li-1', chapters: [], currentChapterIndex: -1, progress: 0, rate: 1, restored: false }, user: { user: { id: 'u' } } },
    getters: { 'user/getServerAddress': 'http://server.test' },
    commit: (name, payload) => commits.push([name, payload])
  },
  {},
  {}
)
const seen = []
session.sentenceHandlers.add({ onSentence: (data) => seen.push(data.id) })
const reset = () => {
  seen.length = 0
  commits.length = 0
  session.catchingUp = false
  session.pendingSentence = null
  session.droppedSentences = 0
  clearTimeout(session.catchUpTimer)
  session.catchUpTimer = null
  session.lastSavedAt = Date.now() // no progress save during these tests
}
const sentence = (id) => ({ id, cfi: `epubcfi(/6/${id})`, spine: 0 })

await test('outside a resume, each sentence is shown when it arrives', async () => {
  reset()
  session.onSentence(sentence(1))
  session.onSentence(sentence(2))
  assert.deepStrictEqual(seen, [1, 2])
})

await test('after the app comes back, a burst of sentences shows only the newest, once, when it is quiet', async () => {
  reset()
  session.catchingUp = true
  session.armCatchUp()
  for (let id = 5; id <= 9; id++) session.onSentence(sentence(id))
  assert.deepStrictEqual(seen, [], 'nothing is shown during the burst')
  await sleep(800)
  assert.deepStrictEqual(seen, [9], 'only the newest sentence is shown')
  assert.strictEqual(session.catchingUp, false)
  assert.strictEqual(session.droppedSentences, 0, 'the dropped count is handed over and cleared')
  assert.deepStrictEqual(commits.filter(([name]) => name === 'tts/setCurrentSentence'), [['tts/setCurrentSentence', 9]])
})

await test('the quiet time restarts with each sentence, so a slow trickle is still one update at the end', async () => {
  reset()
  session.catchingUp = true
  session.armCatchUp()
  session.onSentence(sentence(20))
  await sleep(400)
  session.onSentence(sentence(21))
  await sleep(400) // 800 ms since the first, but only 400 ms quiet
  assert.deepStrictEqual(seen, [], 'not yet: the quiet time counts from the last sentence')
  await sleep(400)
  assert.deepStrictEqual(seen, [21])
})

await test('the place and the speed are saved as the session moves, so a restore (or the watch start) has them', async () => {
  reset()
  session.meta = { keepProgress: true, libraryItem: { id: 'li-1', media: { metadata: { title: 'Book' } } }, localLibraryItem: null, url: 'http://server.test/epub', isLocal: false, serverLibraryItemId: 'li-1', localLibraryItemId: null }
  session.currentCfi = 'epubcfi(/6/8)'
  session.lastPersistedAt = 0
  session.store.state.tts.rate = 1.5
  session.store.state.tts.progress = 42
  session.persist(true)
  const saved = JSON.parse(memory.ttsLastSession)
  assert.strictEqual(saved.cfi, 'epubcfi(/6/8)')
  assert.strictEqual(saved.rate, 1.5, 'the reading speed survives the session being started without the app screen')
  assert.strictEqual(saved.progress, 42)
  assert.strictEqual(saved.serverLibraryItemId, 'li-1')
  assert.strictEqual(saved.userId, 'u', 'the session belongs to the signed in user only')
  assert.strictEqual(saved.serverAddress, 'http://server.test')
  session.meta = null
})

await test('reading history: a read-aloud start and stop are marks in the book\'s history (same place twice is one mark)', async () => {
  session.meta = { keepProgress: true, serverLibraryItemId: 'li-1', localLibraryItemId: null }
  session.book = null
  session.addHistory('Start', 'epubcfi(/6/4)')
  session.addHistory('Stop', 'epubcfi(/6/4)')
  session.addHistory('Stop', 'epubcfi(/6/10)')
  const events = JSON.parse(memory['ebookHistory-li-1'])
  assert.deepStrictEqual(events.map((e) => [e.name, e.cfi]), [['Stop', 'epubcfi(/6/4)'], ['Stop', 'epubcfi(/6/10)']], 'the stop replaces the start in the same place')
  session.meta = null
})

await test('reading history: no marks when progress is not kept for the book (no history is written)', async () => {
  delete memory['ebookHistory-li-2']
  session.meta = { keepProgress: false, serverLibraryItemId: 'li-2' }
  session.addHistory('Start', 'epubcfi(/6/4)')
  assert.strictEqual(memory['ebookHistory-li-2'], undefined)
  session.meta = null
})

await test('the stored snapshot carries the cfi of each sentence on screen, so the watch resumes there', async () => {
  reset()
  const snapshots = []
  AbsTts.saveSnapshot = async (snapshot) => {
    snapshots.push(snapshot)
  }
  session.meta = { keepProgress: true, libraryItem: { id: 'li-1', media: { metadata: { title: 'Book' } } }, localLibraryItem: null, url: 'http://server.test/epub', isLocal: false, serverLibraryItemId: 'li-1', localLibraryItemId: null }
  session.lastPersistedAt = 0
  session.applySentence({ id: 30, cfi: 'epubcfi(/6/30)', spine: 0 })
  session.lastPersistedAt = 0
  session.applySentence({ id: 31, cfi: 'epubcfi(/6/31)', spine: 0 })
  await sleep(0)
  assert.strictEqual(snapshots.length, 2)
  assert.strictEqual(JSON.parse(snapshots[1].session).cfi, 'epubcfi(/6/31)', 'the session JSON names the newest cfi')
  assert.strictEqual(JSON.parse(memory.ttsLastSession).cfi, 'epubcfi(/6/31)')
  session.meta = null
})

await test('locations still being generated: no ebookProgress is saved (a 0 would wipe the real progress), it is saved once they are ready', async () => {
  reset()
  const writes = []
  session.app = {
    $db: { updateLocalEbookProgress: async (payload) => (writes.push(payload), { localMediaProgress: null }) },
    $store: { commit() {} },
    $nativeHttp: { patch: async () => ({}) }
  }
  session.meta = { keepProgress: true, localLibraryItemId: 'local-1', serverLibraryItemId: null }
  session.currentCfi = 'epubcfi(/6/12)'
  // epub.js reports a length and percentages from a part of the book while the locations are generated
  session.book = { locationsDone: false, locations: { length: () => 40, percentageFromCfi: () => 0 } }
  session.saveProgressNow()
  await sleep(0)
  assert.strictEqual(writes.length, 1)
  assert.strictEqual(writes[0].ebookLocation, 'epubcfi(/6/12)', 'the place is saved')
  assert.ok(!('ebookProgress' in writes[0]), 'the percentage is left out, not saved as 0')

  session.book = { locationsDone: true, locations: { length: () => 40, percentageFromCfi: () => 0.37 } }
  session.saveProgressNow()
  await sleep(0)
  assert.strictEqual(writes[1].ebookProgress, 0.37)
  session.book = null
  session.meta = null
  session.app = {}
})

console.log(`ttsSession: ${passed} ok`)
