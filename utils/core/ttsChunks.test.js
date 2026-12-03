/**
 * Regression tests for utils/core/modules/ttsChunks.js: how sentences are cut into chunks for the native speech queue.
 * Decisions (from the file's comments and constants): the first chunk holds a few sentences after the start so speech starts
 * quickly; later chunks hold up to 50 sentences or 8000 characters; a failure while producing text is not the end of the book.
 * Run: npm run test:core
 */
import assert from 'node:assert'
import { ChunkSender } from './modules/ttsChunks.js'

let passed = 0
const test = async (name, fn) => {
  await fn()
  passed++
  console.log('ok    ' + name)
}

async function* sentences(list) {
  for (const s of list) yield s
}
const make = (count, size = 10, extra = () => ({})) => Array.from({ length: count }, (_, i) => ({ id: i + 1, text: 'x'.repeat(size), ...extra(i + 1) }))

async function runWith(list, options = {}) {
  const chunks = []
  const sender = new ChunkSender({ stream: sentences(list), streamId: 7, send: async (chunk) => chunks.push(chunk), ...options })
  await sender.run()
  return { chunks, sender }
}

await test('a start sentence: the first chunk begins at the start and holds four sentences from it, then the rest follows in order', async () => {
  const list = make(20, 10, (id) => (id === 3 ? { atStart: true } : {}))
  const { chunks, sender } = await runWith(list)
  assert.deepStrictEqual(chunks[0].sentences.map((s) => s.id), [1, 2, 3, 4, 5, 6], 'rewind history 1-2, then four from the start')
  assert.strictEqual(chunks[0].startId, 3)
  assert.strictEqual(chunks[0].seq, 0)
  assert.strictEqual(chunks[0].done, false)
  assert.strictEqual(chunks.length, 2)
  assert.deepStrictEqual(chunks[1].sentences.map((s) => s.id), Array.from({ length: 14 }, (_, i) => i + 7))
  assert.strictEqual(chunks[1].done, true)
  assert.strictEqual(chunks[1].startId, undefined, 'only the first chunk names a start')
  assert.strictEqual(sender.done, true)
  assert.strictEqual(sender.failed, false)
  assert.ok(chunks.every((c) => c.streamId === 7))
})

await test('no start sentence and expectStart false: the first chunk goes out after four sentences', async () => {
  const { chunks } = await runWith(make(60), { expectStart: false })
  assert.deepStrictEqual(chunks.map((c) => c.sentences.length), [4, 50, 6])
  assert.deepStrictEqual(chunks.map((c) => c.done), [false, false, true])
})

await test('later chunks are cut at 8000 characters even before 50 sentences', async () => {
  // 4 sentences (first chunk), 3 (9000 characters), 3 more, then the closing chunk is empty: the end is sent on its own
  const { chunks } = await runWith(make(10, 3000), { expectStart: false })
  assert.deepStrictEqual(chunks.map((c) => c.sentences.length), [4, 3, 3, 0])
  assert.strictEqual(chunks[3].done, true)
})

await test('every sentence is sent once, in order, with increasing sequence numbers', async () => {
  const { chunks } = await runWith(make(123), { expectStart: false })
  const ids = chunks.flatMap((c) => c.sentences.map((s) => s.id))
  assert.deepStrictEqual(ids, Array.from({ length: 123 }, (_, i) => i + 1))
  assert.deepStrictEqual(chunks.map((c) => c.seq), chunks.map((_, i) => i))
})

await test('a failure while the text is produced is reported and the book is not marked as ended', async () => {
  const broken = (async function* () {
    yield { id: 1, text: 'one' }
    yield { id: 2, text: 'two' }
    throw new Error('epub section missing')
  })()
  const errors = []
  const chunks = []
  const originalError = console.error
  console.error = () => {}
  try {
    const sender = new ChunkSender({ stream: broken, streamId: 1, send: async (c) => chunks.push(c), onError: (e) => errors.push(e), expectStart: false })
    await sender.run()
    assert.strictEqual(sender.failed, true)
    assert.strictEqual(sender.done, false)
  } finally {
    console.error = originalError
  }
  assert.strictEqual(errors.length, 1)
  assert.ok(chunks.every((c) => c.done === false), 'no chunk says the book ended')
})

await test('cancel stops the sending: nothing is sent after it', async () => {
  const chunks = []
  let sender
  sender = new ChunkSender({
    stream: sentences(make(200)),
    streamId: 1,
    expectStart: false,
    send: async (chunk) => {
      chunks.push(chunk)
      if (chunks.length === 1) sender.cancel()
    }
  })
  await sender.run()
  assert.strictEqual(chunks.length, 1)
  assert.strictEqual(sender.done, false)
})

console.log(`ttsChunks: ${passed} ok`)
