/**
 * Test helper (not a test: run-tests.mjs runs only *.test.js): a real EPUB stand-in for the real ebook handle, as readAloud.test.js uses it.
 * The handle is ebookSentences.js handleOf over this book (the section loads are the fake part).
 */
import { parseHTML } from 'linkedom'

export const REAL_SIZES = [30, 70, 70]
export const realSentence = (spine, k) => `Chapter ${spine} sentence ${k} is here.`
export const realCfi = (spine, k) => `epubcfi(/6/${2 * (spine + 1)}!/4/${2 * (k + 1)}:0)`
export function realEpubBook({ stallSpine = null, noLocations = false } = {}) {
  const sections = REAL_SIZES.map((size, spine) => {
    let k = 0
    const body = []
    for (let p = 0; p < size / 5; p++) body.push('<p>' + [0, 1, 2, 3, 4].map((j) => realSentence(spine, p * 5 + j)).join(' ') + '</p>')
    return {
      index: spine,
      href: `s${spine}.xhtml`,
      async load() {
        if (stallSpine === spine) return new Promise(() => {})
        k = 0
        const doc = parseHTML('<html><body>' + body.join('') + '</body></html>').document
        // linkedom has no Range.setStart; the fake cfiFromRange ignores the range, so an inert one is enough
        doc.createRange = () => ({ setStart() {}, setEnd() {} })
        this.document = doc
      },
      unload() {},
      // readSection asks once per sentence, in reading order, so the n-th call is the n-th sentence of the section
      cfiFromRange: () => realCfi(spine, k++)
    }
  })
  const bySpine = (x) => {
    if (typeof x === 'number') return sections[x]
    const m = /^epubcfi\(\/6\/(\d+)/.exec(String(x))
    if (m) return sections[Number(m[1]) / 2 - 1]
    return sections.find((s) => s.href === x)
  }
  return {
    spine: { length: sections.length, get: bySpine },
    packaging: { metadata: { language: 'en' } },
    navigation: { toc: [{ id: 'one', label: 'One', href: 's1.xhtml' }, { id: 'two', label: 'Two', href: 's2.xhtml' }] },
    load: async () => {},
    // noLocations: the background generation never finishes (a restored session that was swiped away; its locations are not known)
    locations: { load() {}, generate: noLocations ? () => new Promise(() => {}) : async () => {}, length: () => 1, percentageFromCfi: () => 0, cfiFromPercentage: () => null },
    destroy() {}
  }
}
