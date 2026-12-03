// Browser side of the golden test (bundled by run-golden.mjs). Runs the real ttsSentences.js against the real epubjs
// on the fixture EPUBs and writes everything it yields as JSON into <script id="golden-out">.
import ePub from 'epubjs'
import { sentenceStream as sentenceStreamCore, earlierSections as earlierSectionsCore } from '../../core/modules/ttsSentences.js'
import structureBase64 from './fixtures/structure.epub'
import intlBase64 from './fixtures/intl.epub'

const FIXTURES = { structure: structureBase64, intl: intlBase64 }

// The app's epub.js CFI compare, passed in by the caller (ttsSentences.js does not import epub.js)
const compareCfi = (a, b) => new ePub.CFI().compare(a, b)
const sentenceStream = (book, opts = {}) => sentenceStreamCore(book, { ...opts, compareCfi })
const earlierSections = (book, opts) => earlierSectionsCore(book, { ...opts, compareCfi })

function toBuffer(base64) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
  return bytes.buffer
}

async function collect(gen) {
  const out = []
  for await (const item of gen) out.push(item)
  return out
}

// The cases run for every fixture. Each records the output of one call to sentenceStream or earlierSections.
async function runFixture(name, base64) {
  const cases = {}
  const open = async () => {
    const book = new ePub(toBuffer(base64), { openAs: 'binary' })
    await book.ready
    return book
  }

  cases.all = await collect(sentenceStream(await open()))
  cases.allFootnotes = await collect(sentenceStream(await open(), { readFootnotes: true }))
  cases.fromSpine1 = await collect(sentenceStream(await open(), { startSpine: 1, startAtSpine: true }))
  // A location in the middle of the first section (the sentence at or after the CFI is the start, with history before it)
  const mid = cases.all.find((s) => s.spine === 0 && s.paragraph === 3)
  if (mid) cases.fromCfi = await collect(sentenceStream(await open(), { startSpine: 0, startCfi: mid.cfi }))
  // A new feeder taking over the stream after a sentence already sent
  const after = cases.all[4]
  if (after) cases.continueAfter = await collect(sentenceStream(await open(), { continueAfterCfi: after.cfi, firstId: after.id + 1 }))
  const historyCfis = new Set()
  if (mid) {
    const startBook = await open()
    const forward = await collect(sentenceStream(startBook, { startSpine: 0, startCfi: mid.cfi, historyCfis }))
    cases.historyFlags = forward.filter((s) => s.atStart || historyCfis.has(s.cfi)).map((s) => ({ id: s.id, cfi: s.cfi, atStart: !!s.atStart }))
    cases.earlier = await collect(earlierSections(await open(), { startSpine: 1, startCfi: mid.cfi, historyCfis }))
  }
  cases.earlierFromLast = await collect(earlierSections(await open(), { startSpine: 2, historyCfis: new Set() }))
  return cases
}

async function main() {
  const result = {}
  for (const [name, base64] of Object.entries(FIXTURES)) result[name] = await runFixture(name, base64)
  return result
}

main()
  .then((result) => write({ ok: true, result }))
  .catch((error) => write({ ok: false, error: String((error && error.stack) || error) }))

function write(payload) {
  // '<' is escaped so the JSON cannot close the script element
  const json = JSON.stringify(payload).replace(/</g, '\\u003c')
  const el = document.createElement('script')
  el.id = 'golden-out'
  el.type = 'application/json'
  el.textContent = json
  document.body.appendChild(el)
}
