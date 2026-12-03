import assert from 'assert'
import { bookModule, BOOK_PIECE_BYTES } from './modules/book'

// Fake native `book` connector over an in-memory book, and a fake api.js refresh
function setup({ size, refresh = { result: 'success' }, openFails = [] }) {
  const data = new Uint8Array(size).map((_, i) => (i * 31) & 0xff)
  const calls = []
  const refreshCalls = []
  let handles = 0
  const bridge = {
    call: async (connector, method, a) => {
      assert.strictEqual(connector, 'book')
      calls.push([method, a])
      if (method === 'open') {
        if (openFails.length) throw new Error(openFails.shift())
        return { size, handle: 'h' + ++handles }
      }
      if (method === 'read') {
        // The native side clamps like BookConnector.pieceLength
        const n = Math.min(a.length, BOOK_PIECE_BYTES, size - a.offset)
        return { base64: Buffer.from(data.subarray(a.offset, a.offset + n)).toString('base64') }
      }
      if (method === 'release') return {}
      throw new Error('unexpected ' + method)
    }
  }
  const api = { refreshAuthTokens: async (a) => { refreshCalls.push(a); return refresh } }
  return { ...bookModule(bridge, { api }), data, calls, refreshCalls }
}

// Node 18 has atob, so the core's own decode runs here
const fake = setup({ size: 3 * BOOK_PIECE_BYTES + 77 })
const bytes = await fake.readBook({ libraryItemId: 'li-1', serverConnectionConfigId: 'c1' })
assert.strictEqual(bytes.length, fake.data.length)
assert.deepStrictEqual(Buffer.from(bytes), Buffer.from(fake.data))
const reads = fake.calls.filter(([m]) => m === 'read')
assert.strictEqual(reads.length, 4, 'three full pieces and one short one')
assert.ok(reads.every(([, a]) => a.length <= BOOK_PIECE_BYTES), 'no read asks for more than a piece')
assert.deepStrictEqual(reads.map(([, a]) => a.offset), [0, BOOK_PIECE_BYTES, 2 * BOOK_PIECE_BYTES, 3 * BOOK_PIECE_BYTES])
assert.strictEqual(fake.calls.at(-1)[0], 'release', 'the book is released at the end')
assert.strictEqual(fake.calls[0][1].serverConnectionConfigId, 'c1', 'the core names the server by id only')
console.log('ok    the pieces reassemble to the whole book, each read at most one piece, then released')

// Small book, one piece, local copy (no refresh)
const small = setup({ size: 10 })
const b2 = await small.readBook({ localLibraryItemId: 'local-1' })
assert.deepStrictEqual(Buffer.from(b2), Buffer.from(small.data))
assert.strictEqual(small.calls.filter(([m]) => m === 'read').length, 1)
assert.strictEqual(small.refreshCalls.length, 0)
console.log('ok    a small local book is one read')

// Empty book: nothing read, still released
const empty = setup({ size: 0 })
assert.strictEqual((await empty.readBook({ localLibraryItemId: 'x' })).length, 0)
assert.deepStrictEqual(empty.calls.map(([m]) => m), ['open', 'release'])
console.log('ok    an empty book is opened and released with no reads')

// 401: the core refreshes the login once and asks again; the token never comes to the core
const expired = setup({ size: 5, openFails: ['unauthorized'] })
const b3 = await expired.readBook({ libraryItemId: 'li-2', serverConnectionConfigId: 'c9' })
assert.strictEqual(b3.length, 5)
assert.deepStrictEqual(expired.refreshCalls, [{ serverConnectionConfigId: 'c9' }])
assert.strictEqual(expired.calls.filter(([m]) => m === 'open').length, 2)
console.log('ok    unauthorized: one refresh through api.js, then the open is retried')

// Refresh rejected: the error reaches the caller, nothing is read
const rejected = setup({ size: 5, openFails: ['unauthorized'], refresh: { result: 'rejected' } })
await assert.rejects(rejected.readBook({ libraryItemId: 'li-3', serverConnectionConfigId: 'c3' }), /login again/)
assert.strictEqual(rejected.calls.filter(([m]) => m === 'read').length, 0)
console.log('ok    unauthorized with a rejected refresh: the caller gets the error, no read')

// Other open errors are not retried
const broken = setup({ size: 5, openFails: ['No server connection'] })
await assert.rejects(broken.readBook({ libraryItemId: 'li-4', serverConnectionConfigId: 'c4' }), /No server connection/)
assert.strictEqual(broken.refreshCalls.length, 0)
console.log('ok    any other open error is passed on without a refresh')

// A short piece from native stops the read (the file would be wrong otherwise), and the book is still released
const short = setup({ size: 100 })
const realCall = short.calls
const shortBridge = {
  call: async (c, m, a) => {
    if (m === 'read') return { base64: Buffer.from(new Uint8Array(3)).toString('base64') }
    if (m === 'open') return { size: 100, handle: 'hs' }
    realCall.push([m, a])
    return {}
  }
}
const { readBook } = bookModule(shortBridge, { api: { refreshAuthTokens: async () => ({ result: 'success' }) } })
await assert.rejects(readBook({ localLibraryItemId: 'x' }), /ended early/)
assert.strictEqual(realCall.at(-1)[0], 'release')
console.log('ok    a short piece stops the read and the book is still released')
