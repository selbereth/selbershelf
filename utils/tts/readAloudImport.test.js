/**
 * Tests for the screen's hand-over of the old read-aloud values (utils/tts/readAloudImport.js). The storage has the old formats the
 * old code writes (ttsSession.js persist, setRate, ebookHistory.js addHistoryEvent). The core is a fake that records the calls.
 * Run: npm run test:js
 */
import assert from 'node:assert'
import { readOldWebValues, importOldReadAloud } from './readAloudImport.js'

let passed = 0
const test = async (name, fn) => {
  await fn()
  passed++
  console.log('ok    ' + name)
}

/** A localStorage with the same API (getItem, key, length) */
function fakeStorage(entries = {}) {
  const map = new Map(Object.entries(entries))
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size
    },
    setItem: (k, v) => map.set(k, String(v)),
    map
  }
}

// ttsSession.js persist(): the object JSON-stringified under 'ttsLastSession'
const lastSession = {
  libraryItem: { id: 'li_srv1', mediaType: 'book', media: { metadata: { title: 'Dune', authorName: 'Frank Herbert' } } },
  url: 'https://abs.example.test/api/items/li_srv1/file/3',
  isLocal: false,
  serverLibraryItemId: 'li_srv1',
  localLibraryItemId: null,
  keepProgress: true,
  userId: 'usr-1',
  serverAddress: 'https://abs.example.test',
  cfi: 'epubcfi(/6/14[chap05]!/4/2/10:0)',
  progress: 13.3,
  rate: 1.5,
  savedAt: 1_700_000_000_000
}
// ebookHistory.js addHistoryEvent(): an array of {timestamp, name, cfi, progress} under 'ebookHistory-<id>'
const history = [
  { timestamp: 1_699_000_000_000, name: 'Start', cfi: 'epubcfi(/6/4!/4/2:0)', progress: 0.02 },
  { timestamp: 1_699_500_000_000, name: 'Stop', cfi: 'epubcfi(/6/14[chap05]!/4/2/10:0)', progress: 0.133 }
]

await test('the old localStorage values are read in their old format: the session, the speed and each book history', () => {
  const s = fakeStorage({
    ttsLastSession: JSON.stringify(lastSession),
    ttsRate: '1.7',
    'ebookHistory-li_srv1': JSON.stringify(history),
    'ebookHistory-li_srv2': JSON.stringify([{ timestamp: 1, name: 'Start', cfi: 'not-a-cfi', progress: null }]),
    unrelated: 'x'
  })
  const v = readOldWebValues(s)
  assert.deepStrictEqual(v.session, lastSession)
  assert.strictEqual(v.rate, 1.7)
  assert.deepStrictEqual(Object.keys(v.history), ['li_srv1'], 'a history with no usable place is not sent')
  assert.deepStrictEqual(v.history.li_srv1, history)
})

await test('an empty storage gives nothing to hand over (no session, no speed, no history)', () => {
  assert.deepStrictEqual(readOldWebValues(fakeStorage({})), { session: null, rate: null, history: {} })
  assert.deepStrictEqual(readOldWebValues(fakeStorage({ ttsRate: '0', ttsLastSession: 'not json' })), { session: null, rate: null, history: {} })
})

await test('a storage that cannot be read gives nothing and does not throw', () => {
  const broken = {
    getItem: () => {
      throw new Error('denied')
    },
    key: () => null,
    length: 0
  }
  assert.deepStrictEqual(readOldWebValues(broken), { session: null, rate: null, history: {} })
})

await test('the screen sends the values once: the core is asked first, and a done source gets no values again', async () => {
  const s = fakeStorage({ ttsLastSession: JSON.stringify(lastSession), ttsRate: '1.7', 'ebookHistory-li_srv1': JSON.stringify(history) })
  const calls = []
  let done = false
  const callCore = async (method, args) => {
    calls.push({ method, args })
    if (method === 'readAloud.importDone') return { done }
    return { session: 'written', rate: true, history: 1 }
  }
  const first = await importOldReadAloud({ callCore, storage: s })
  assert.strictEqual(first.session, 'written')
  assert.deepStrictEqual(calls.map((c) => c.method), ['readAloud.importDone', 'readAloud.importOld'])
  assert.strictEqual(calls[1].args.source, 'web')
  assert.deepStrictEqual(calls[1].args.session, lastSession)
  assert.strictEqual(calls[1].args.rate, 1.7)
  done = true
  calls.length = 0
  const second = await importOldReadAloud({ callCore, storage: s })
  assert.deepStrictEqual(second, { done: true })
  assert.deepStrictEqual(calls.map((c) => c.method), ['readAloud.importDone'], 'the values are not read or sent again')
})

await test('iOS sends its own source: an earlier done mark for web does not stop it, and the values go out as web-ios', async () => {
  const s = fakeStorage({ ttsLastSession: JSON.stringify(lastSession), ttsRate: '1.7' })
  const calls = []
  const callCore = async (method, args) => {
    calls.push({ method, args })
    if (method === 'readAloud.importDone') return { done: args.source === 'web' ? true : false }
    return { session: 'written', rate: true, history: 0 }
  }
  await importOldReadAloud({ callCore, storage: s, source: 'web-ios' })
  assert.deepStrictEqual(calls.map((c) => c.method), ['readAloud.importDone', 'readAloud.importOld'])
  assert.strictEqual(calls[0].args.source, 'web-ios')
  assert.strictEqual(calls[1].args.source, 'web-ios')
  assert.strictEqual(calls[1].args.rate, 1.7)
})

console.log(`readAloudImport (screen): ${passed} ok`)
