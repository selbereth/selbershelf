// The golden cases run through the iOS ebook bundle (dist/core-ios/ebook-bundle.js), with no DOM in the page.
// Plain JavaScript on purpose: the same file runs in plain node (vm) and in JavaScriptCore (jsc, run-golden-ios.mjs).
// It needs the global __FIXTURES ({name: base64 EPUB}) and the factory on globalThis.__ebookFactory (the bundle sets it).
// It opens each book through the factory's module API (book.js reads the bytes through the `book` connector, as on the device),
// and returns the same records as golden-entry.mjs, so the output is compared with ./golden.json.
async function runCases() {
  const factory = globalThis.__ebookFactory
  if (!factory) throw new Error('the ebook bundle did not set __ebookFactory')

  // A stand-in for native's `book` connector: the bytes of one fixture, in pieces, as book.js asks for them
  function bridgeFor(bytes) {
    return {
      call(connector, method, args) {
        if (connector !== 'book') return Promise.reject(new Error('no connector ' + connector))
        if (method === 'open') return Promise.resolve({ size: bytes.length, handle: 1 })
        if (method === 'read') {
          let bin = ''
          for (let i = args.offset; i < args.offset + args.length; i++) bin += String.fromCharCode(bytes[i])
          return Promise.resolve({ base64: btoaPolyfill(bin) })
        }
        if (method === 'release') return Promise.resolve({})
        return Promise.reject(new Error('no method ' + method))
      }
    }
  }

  async function openBook(name, bytes) {
    const e = factory(bridgeFor(bytes), { api: {} })
    return e.open({ localLibraryItemId: name })
  }

  async function collect(gen) {
    const out = []
    for await (const item of gen) out.push(item)
    return out
  }

  async function runFixture(name, bytes) {
    const cases = {}
    const open = () => openBook(name, bytes)

    cases.all = await collect((await open()).sentences({}))
    cases.allFootnotes = await collect((await open()).sentences({ readFootnotes: true }))
    cases.fromSpine1 = await collect((await open()).sentences({ startSpine: 1, startAtSpine: true }))
    const mid = cases.all.find((s) => s.spine === 0 && s.paragraph === 3)
    if (mid) cases.fromCfi = await collect((await open()).sentences({ startSpine: 0, startCfi: mid.cfi }))
    const after = cases.all[4]
    if (after) cases.continueAfter = await collect((await open()).sentences({ continueAfterCfi: after.cfi, firstId: after.id + 1 }))
    const historyCfis = new Set()
    if (mid) {
      const forward = await collect((await open()).sentences({ startSpine: 0, startCfi: mid.cfi, historyCfis }))
      cases.historyFlags = forward.filter((s) => s.atStart || historyCfis.has(s.cfi)).map((s) => ({ id: s.id, cfi: s.cfi, atStart: !!s.atStart }))
      cases.earlier = await collect((await open()).earlier({ startSpine: 1, startCfi: mid.cfi, historyCfis }))
    }
    cases.earlierFromLast = await collect((await open()).earlier({ startSpine: 2, historyCfis: new Set() }))
    return cases
  }

  const result = {}
  for (const name of Object.keys(globalThis.__FIXTURES)) {
    result[name] = await runFixture(name, base64ToBytes(globalThis.__FIXTURES[name]))
  }
  return result
}

// Plain base64 helpers (the driver must not depend on the atob that the bundle installs)
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
function base64ToBytes(b64) {
  const out = []
  let acc = 0
  let bits = 0
  for (const ch of b64.replace(/=+$/, '')) {
    acc = (acc << 6) | B64.indexOf(ch)
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out.push((acc >> bits) & 0xff)
    }
  }
  return Uint8Array.from(out)
}
function btoaPolyfill(bin) {
  let out = ''
  for (let i = 0; i < bin.length; i += 3) {
    const a = bin.charCodeAt(i), b = bin.charCodeAt(i + 1), c = bin.charCodeAt(i + 2)
    out += B64[a >> 2] + B64[((a & 3) << 4) | (b >> 4)]
    out += i + 1 < bin.length ? B64[((b & 15) << 2) | (c >> 6)] : '='
    out += i + 2 < bin.length ? B64[c & 63] : '='
  }
  return out
}
