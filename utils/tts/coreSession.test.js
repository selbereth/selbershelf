/**
 * Tests for the screen's read-aloud adapter while the core owns it (utils/tts/coreSession.js) and the choice between the two
 * owners (utils/tts/readAloudSession.js). The core is a fake that answers the readAloud.* commands; the store is the real
 * Vuex mutations of store/tts.js. Run: npm run test:js
 */
import assert from 'node:assert'
import { createCoreSession, QUIET_MS } from './coreSession.js'
import { chooseReadAloud, resetReadAloudChoice, usesCore } from './readAloudSession.js'
import { state as ttsState, mutations } from '../../store/tts.js'

let passed = 0
const test = async (name, fn) => {
  await fn()
  passed++
  console.log('ok    ' + name)
}

/** A Vuex-like store: commit runs the real mutation on the real state */
const makeStore = () => {
  const store = { state: { tts: ttsState(), user: { user: null } }, getters: { 'user/getServerConnectionConfigId': 'cfg-1', 'globals/getLibraryItemCoverSrcById': () => '' } }
  store.commit = (name, payload) => mutations[name.slice('tts/'.length)](store.state.tts, payload)
  return store
}

/** Timers that run when the test says so */
const makeTimers = () => {
  let seq = 0
  const pending = new Map()
  const intervals = new Map()
  return {
    set: (fn) => {
      const id = ++seq
      pending.set(id, fn)
      return id
    },
    clear: (id) => pending.delete(id),
    every: (fn) => {
      const id = ++seq
      intervals.set(id, fn)
      return id
    },
    stopEvery: (id) => intervals.delete(id),
    /** Runs every interval once (the renewals of the screen's words) */
    runEvery: () => [...intervals.values()].forEach((f) => f()),
    intervalCount: () => intervals.size,
    /** Runs every timer waiting (the quiet timer of a burst) */
    runAll: () => {
      const fns = [...pending.values()]
      pending.clear()
      fns.forEach((f) => f())
    },
    count: () => pending.size
  }
}

const CHAPTERS = [{ id: 'c1', title: 'One', spine: 1 }, { id: 'c2', title: 'Two', spine: 4 }]

/** The fake core: each readAloud command is recorded; `answers` gives the reply (default: an active session) */
const makeCore = (answers = {}) => {
  const calls = []
  let handler = null
  const callCore = async (method, args = {}) => {
    calls.push({ method, args })
    if (method in answers) return typeof answers[method] === 'function' ? answers[method](args) : answers[method]
    return { active: true, playing: false, restored: false, cfi: 'epubcfi(/6/4)', spine: 1, rate: 1, chapters: CHAPTERS, currentChapterIndex: 0, percent: 10 }
  }
  const onCore = async (h) => {
    handler = h
    return () => {}
  }
  return { calls, callCore, onCore, emit: (event, data) => handler(event, data), methods: () => calls.map((c) => c.method) }
}

const makeVisibility = () => {
  const listeners = []
  return { hidden: false, isHidden() { return this.hidden }, subscribe: (fn) => listeners.push(fn), set(hidden) { this.hidden = hidden; if (!hidden) listeners.forEach((l) => l()) } }
}

/** Builds a screen session on the fake core, initialised with the store and a reader */
const setup = (answers) => {
  const core = makeCore(answers)
  const store = makeStore()
  const timers = makeTimers()
  const visibility = makeVisibility()
  const logs = []
  const session = createCoreSession({ callCore: core.callCore, onCore: core.onCore, log: (m) => logs.push(m), timers, visibility })
  session.init(store, { error: () => {}, info: () => {} }, { $strings: {} })
  const shown = []
  const reader = { onSentence: (d) => shown.push(d.id), onStopped: () => shown.push('stopped') }
  session.attachReader(reader)
  return { core, store, timers, visibility, session, shown, logs }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

const PROGRESS_LIKE = /progress|save|sync/i

await test('no-save rule: every call the screen makes is a readAloud command, and none saves or syncs progress', async () => {
  const t = setup({ readAloud: undefined })
  await t.session.restore()
  await t.session.start({ meta: { localLibraryItemId: 'l1', serverLibraryItemId: 's1', libraryItem: { id: 's1', media: { metadata: { title: 'T', authorName: 'A' } } } }, startCfi: 'epubcfi(/6/4)' })
  await t.session.playPause()
  await t.session.skip(1)
  await t.session.setRate(1.5)
  await t.session.jumpToChapter({ id: 'c1' })
  await t.session.skipChapter(1)
  await t.session.seekToPercent(20)
  await t.session.seekToPercentInChapter(50)
  await t.session.readFrom('epubcfi(/6/8)')
  await t.session.setSleepTimer({ ms: 60000, isChapterTime: false })
  await t.session.adjustSleepTimer(-300000)
  await t.session.cancelSleepTimer()
  await t.session.markHistory('s1', 'Jump', 'epubcfi(/6/4)', 0.1)
  await t.session.getState()
  await t.session.stop()
  assert.ok(t.core.calls.length > 10)
  for (const c of t.core.calls) {
    assert.ok(c.method.startsWith('readAloud.'), 'only the core read-aloud commands: ' + c.method)
    assert.ok(!PROGRESS_LIKE.test(c.method), 'no save or sync of progress from the screen: ' + c.method)
  }
  assert.ok(!t.core.calls.some((c) => 'ebookLocation' in (c.args || {}) || 'ebookProgress' in (c.args || {})), 'no progress is sent in any argument')
})

await test('start sends the book and the reader place, with the core ids and the book language', async () => {
  const t = setup({ 'readAloud.startFresh': { active: true, playing: false, restored: false, title: 'Book', author: 'Writer', serverLibraryItemId: 's1', localLibraryItemId: 'l1', chapters: CHAPTERS, rate: 1, percent: 0 } })
  await t.session.start({
    book: { packaging: { metadata: { title: 'Book', creator: 'Writer', language: 'de' } } },
    startCfi: 'epubcfi(/6/4)',
    meta: { localLibraryItemId: 'l1', serverLibraryItemId: 's1', keepProgress: false, libraryItem: { id: 's1', media: { metadata: { title: 'Book', authorName: 'Writer' } } } }
  })
  const call = t.core.calls.find((c) => c.method === 'readAloud.startFresh')
  assert.ok(call, 'startFresh is called')
  assert.strictEqual(call.args.localLibraryItemId, 'l1')
  assert.strictEqual(call.args.libraryItemId, 's1')
  assert.strictEqual(call.args.serverConnectionConfigId, 'cfg-1')
  assert.strictEqual(call.args.cfi, 'epubcfi(/6/4)')
  assert.strictEqual(call.args.chosenPlace, true, 'the reader chose this place: a finished book keeps it')
  assert.strictEqual(call.args.lang, 'de')
  assert.strictEqual(call.args.keepProgress, false)
  assert.strictEqual(t.store.state.tts.active, true, 'the store shows the session the core answered')
  assert.strictEqual(t.store.state.tts.title, 'Book')
})

await test('the core state (readAloudState) drives the store: playing, rate, chapters, chapter, percent', async () => {
  const t = setup()
  t.core.emit('readAloudState', {
    active: true,
    restored: false,
    playing: true,
    title: 'Book',
    serverLibraryItemId: 's1',
    rate: 1.25,
    percent: 42,
    chapters: [{ id: 'c1', title: 'One', spine: 1 }, { id: 'c2', title: 'Two', spine: 2 }],
    currentChapterIndex: 1,
    chapterStart: 30,
    chapterEnd: 60
  })
  const tts = t.store.state.tts
  assert.strictEqual(tts.active, true)
  assert.strictEqual(tts.playing, true)
  assert.strictEqual(tts.rate, 1.25)
  assert.strictEqual(tts.progress, 42)
  assert.strictEqual(tts.chapters.length, 2)
  assert.strictEqual(tts.currentChapterIndex, 1)
  assert.deepStrictEqual([tts.chapterStart, tts.chapterEnd], [30, 60])
  t.core.emit('readAloudState', { active: false })
  assert.strictEqual(t.store.state.tts.active, false, 'the core said no session: the store is cleared')
  assert.deepStrictEqual(t.shown.slice(-1), ['stopped'], 'and the reader is told it stopped')
})

await test('a speech error from the core is a toast: its message, or the generic text when it has none', async () => {
  const core = makeCore({})
  const toasts = []
  const session = createCoreSession({ callCore: core.callCore, onCore: core.onCore, log: () => {}, timers: makeTimers(), visibility: makeVisibility() })
  session.init(makeStore(), { error: (m) => toasts.push(m), info: () => {} }, { $strings: {} })
  core.emit('readAloudError', { message: 'No voice available for language xx' })
  core.emit('readAloudError', {})
  assert.deepStrictEqual(toasts, ['No voice available for language xx', 'MessageTtsError'])
})

await test('a sentence event reaches the reader once; the highlight follows it in the store', async () => {
  const t = setup()
  t.core.emit('readAloudSentence', { id: 7, cfi: 'epubcfi(/6/14)', spine: 2 })
  assert.deepStrictEqual(t.shown, [7])
  assert.strictEqual(t.store.state.tts.currentSentenceId, 7)
  assert.strictEqual(t.session.currentCfi, 'epubcfi(/6/14)')
})

await test('after the app comes back, a burst of sentences turns the page once: only the newest is shown after it is quiet', async () => {
  const t = setup()
  t.visibility.set(false) // back in the foreground
  for (let i = 1; i <= 5; i++) t.core.emit('readAloudSentence', { id: i, cfi: 'epubcfi(/6/' + i + ')', spine: 1 })
  assert.deepStrictEqual(t.shown, [], 'nothing is shown while the burst goes on')
  t.timers.runAll()
  assert.deepStrictEqual(t.shown, [5], 'only the newest sentence is shown once it is quiet')
  assert.ok(QUIET_MS >= 700)
})

await test('a detached reader gets nothing; the reader is told what the core gives it, not a replay of old events', async () => {
  const t = setup()
  const handler = { onSentence: () => t.shown.push('late') }
  t.session.attachReader(handler)
  t.session.detachReader(handler)
  t.core.emit('readAloudSentence', { id: 1, cfi: 'epubcfi(/6/2)', spine: 1 })
  assert.ok(!t.shown.includes('late'))
})

await test('commands: skip, speed, chapter jump (by index), chapter skip, percent seek and the sleep timer', async () => {
  const t = setup({ 'readAloud.setRate': (a) => ({ active: true, rate: a.rate, chapters: CHAPTERS, currentChapterIndex: 0, spine: 1 }) })
  t.store.state.tts.chapters = [{ id: 'c1', spine: 1 }, { id: 'c2', spine: 4 }]
  t.store.state.tts.currentChapterIndex = 0
  t.store.state.tts.restored = false
  await t.session.skip(-1)
  await t.session.setRate(1.75)
  assert.strictEqual(t.store.state.tts.rate, 1.75, 'the speed the core answered is shown')
  await t.session.jumpToChapter({ id: 'c2' })
  await t.session.skipChapter(1)
  await t.session.seekToPercent(30)
  await t.session.setSleepTimer({ isChapterTime: true })
  await t.session.adjustSleepTimer(300000)
  await t.session.cancelSleepTimer()
  const byMethod = (m) => t.core.calls.filter((c) => c.method === m)
  assert.deepStrictEqual(byMethod('readAloud.skip')[0].args, { by: 'sentence', count: -1 })
  assert.deepStrictEqual(byMethod('readAloud.jumpToChapter')[0].args, { index: 1 })
  assert.deepStrictEqual(byMethod('readAloud.skipChapter')[0].args, { direction: 1 })
  assert.deepStrictEqual(byMethod('readAloud.seekToPercent')[0].args, { percent: 30 })
  const sleep = byMethod('readAloud.sleep')
  assert.deepStrictEqual(sleep[0].args, { op: 'set', ms: undefined, isChapterTime: true, untilSpine: 4, currentSpine: 1 })
  assert.deepStrictEqual(sleep[1].args, { op: 'increase', ms: 300000 })
  assert.deepStrictEqual(sleep[2].args, { op: 'cancel' })
})

await test('a restored session: skip is not sent and the sleep timer asks to press play first', async () => {
  const t = setup()
  t.store.state.tts.restored = true
  await t.session.skip(1)
  await t.session.setSleepTimer({ ms: 1000, isChapterTime: false })
  assert.ok(!t.core.calls.some((c) => c.method === 'readAloud.skip' || c.method === 'readAloud.sleep'))
})

await test('a restored session the screen did not open carries its cover: the item stub has the cover path the core sent', async () => {
  const t = setup({
    'readAloud.state': { active: true, restored: true, playing: false, title: 'Book', serverLibraryItemId: 's1', coverPath: '/library/s1/cover.jpg', percent: 5, chapters: [], rate: 1 }
  })
  await t.session.restore()
  assert.strictEqual(t.store.state.tts.libraryItem.id, 's1')
  assert.strictEqual(t.store.state.tts.libraryItem.media.coverPath, '/library/s1/cover.jpg')
})

await test('restore shows the core state and, when restored, its preview', async () => {
  const t = setup({
    'readAloud.state': { active: true, restored: true, playing: false, title: 'Book', serverLibraryItemId: 's1', percent: 5, chapters: [], rate: 1 },
    'readAloud.preview': { state: 'ready', items: [{ id: 3, text: 'Hi', paragraph: 1 }], currentId: 3, chapters: [{ id: 'c1', spine: 1 }], chapterIndex: 0, chapterRange: { start: 0, end: 50 } }
  })
  await t.session.restore()
  assert.strictEqual(t.store.state.tts.restored, true)
  assert.strictEqual(t.store.state.tts.preview, 'ready')
  assert.strictEqual(t.store.state.tts.currentSentenceId, 3)
  assert.strictEqual(t.store.state.tts.chapterEnd, 50)
})

await test('the app comes back after a swipe: the state that turns the session restored asks for its preview (the text is shown)', async () => {
  const t = setup({
    'readAloud.preview': { state: 'ready', items: [{ id: 7, text: 'Still here', paragraph: 1 }], currentId: 7, chapters: [{ id: 'c1', spine: 1 }], chapterIndex: 0, chapterRange: { start: 0, end: 50 } }
  })
  t.core.emit('readAloudState', { active: true, restored: false, playing: true, title: 'Book', serverLibraryItemId: 's1', percent: 5, chapters: [], rate: 1 })
  await flush()
  t.core.emit('readAloudState', { active: true, restored: true, playing: false, title: 'Book', serverLibraryItemId: 's1', percent: 5, chapters: [], rate: 1 })
  await flush()
  assert.strictEqual(t.store.state.tts.restored, true)
  assert.strictEqual(t.store.state.tts.playing, false)
  assert.strictEqual(t.store.state.tts.preview, 'ready')
  assert.strictEqual(t.store.state.tts.currentSentenceId, 7)
  assert.ok(t.core.methods().filter((m) => m === 'readAloud.preview').length === 1, 'the preview is asked once')
})

await test('history comes from the core: the reader reads it and marks jumps there, not in localStorage', async () => {
  const t = setup({ 'readAloud.history': [{ name: 'Start', cfi: 'epubcfi(/6/4)', progress: 0.1, timestamp: 1 }] })
  const events = await t.session.loadHistory('s1')
  assert.strictEqual(events[0].name, 'Start')
  await t.session.markHistory('s1', 'Jump', 'epubcfi(/6/9)', 0.3)
  const mark = t.core.calls.find((c) => c.method === 'readAloud.historyMark')
  assert.deepStrictEqual(mark.args, { itemId: 's1', name: 'Jump', cfi: 'epubcfi(/6/9)', progress: 0.3 })
})

await test('Android and iOS have the core as the owner, with no switch to ask; the browser keeps the screen session', async () => {
  resetReadAloudChoice()
  const android = makeCore({})
  assert.strictEqual(await chooseReadAloud({ platform: 'android', callCore: android.callCore, onCore: android.onCore }), true)
  assert.strictEqual(usesCore(), true)
  assert.ok(!android.calls.some((c) => c.method === 'readAloud.switch'), 'the switch is not asked any more')
  resetReadAloudChoice()
  const ios = makeCore({})
  assert.strictEqual(await chooseReadAloud({ platform: 'ios', callCore: ios.callCore, onCore: ios.onCore }), true)
  assert.strictEqual(usesCore(), true)
  assert.ok(!ios.calls.some((c) => c.method === 'readAloud.switch'), 'iOS does not ask the switch either')
  resetReadAloudChoice()
  const web = makeCore({})
  assert.strictEqual(await chooseReadAloud({ platform: 'web', callCore: web.callCore, onCore: web.onCore }), false)
  assert.strictEqual(usesCore(), false)
  assert.ok(web.calls.length === 0, 'no core call in the browser')
})

await test('a word of the sentence being read reaches the store; a clear (id null) clears it; a word of another sentence is dropped', async () => {
  const t = setup()
  await t.session.restore()
  t.core.emit('readAloudSentence', { id: 4, cfi: 'epubcfi(/6/8)', spine: 1 })
  t.core.emit('readAloudWord', { id: 4, start: 9, end: 11 })
  assert.strictEqual(t.store.state.tts.wordStart, 9)
  assert.strictEqual(t.store.state.tts.wordEnd, 11)
  t.core.emit('readAloudWord', { id: 3, start: 0, end: 5 })
  assert.strictEqual(t.store.state.tts.wordStart, 9, 'another sentence does not move the word')
  t.core.emit('readAloudWord', { id: null })
  assert.strictEqual(t.store.state.tts.wordStart, 0)
  assert.strictEqual(t.store.state.tts.wordEnd, 0)
})

await test('the screen asks the core for words with readAloud.wantWords, and only while it wants them', async () => {
  const t = setup()
  await t.session.restore()
  await t.session.wantWords(true)
  await t.session.wantWords(false)
  const calls = t.core.calls.filter((c) => c.method === 'readAloud.wantWords')
  assert.deepStrictEqual(calls.map((c) => c.args), [{ on: true }, { on: false }])
})

await test('the screen renews its ask for words while its view is mounted, and stops renewing when it leaves', async () => {
  const t = setup()
  await t.session.restore()
  await t.session.wantWords(true)
  t.timers.runEvery()
  t.timers.runEvery()
  const asks = t.core.calls.filter((c) => c.method === 'readAloud.wantWords' && c.args.on === true).length
  assert.strictEqual(asks, 3, 'asked at once, and on each renewal')
  await t.session.wantWords(false)
  assert.strictEqual(t.timers.intervalCount(), 0, 'no renewal once the view has left')
  t.timers.runEvery()
  assert.strictEqual(t.core.calls.filter((c) => c.method === 'readAloud.wantWords' && c.args.on === true).length, 3)
})

console.log(`coreSession: ${passed} ok`)
