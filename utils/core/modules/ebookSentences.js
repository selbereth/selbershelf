/**
 * Opens an EPUB through the native `book` connector (book.js) and yields its read-aloud sentences (ttsSentences.js).
 * This is the only core module that imports epub.js. The Android core bundles it (build:core); the iOS core aliases
 * `epubjs` to utils/core/platform/epubjs-unavailable.js (build:core-ios), so opening a book there rejects with
 * "not on this platform" and nothing else changes.
 *
 * `open(args, opts) -> handle` (S3a, readAloud.js): the book is read once and kept until `handle.close()`. The handle has
 *   sentences(opts)       AsyncGenerator of sentences (ttsSentences.js options: startSpine, startCfi, ...)
 *   spineOf(cfi)          spine index of a CFI (0 when unknown)
 *   percentOf(cfi)        the position as a fraction 0-1 of the whole book, or null while the locations are not known
 *   estimateOf(spine)     a fallback fraction 0-1 for a chapter while the locations are not known (never 1)
 *   close()               destroys the book
 * `opts.savedLocations` (a JSON array of CFIs, the reader's location data) is loaded when given; otherwise the locations are
 * generated in the background (ttsSession.js openBook does the same): percentOf is null until they are done. Saved locations that
 * do not load are generated instead, and a failed generation is tried again (LOCATION_TRIES).
 *
 * `sentences(args, opts)` is the same as before: it opens, yields the sentences and closes.
 * Args are the book's ids (`localLibraryItemId`, or `libraryItemId` with `serverConnectionConfigId`, as book.js).
 */
import ePub from 'epubjs'
import { bookModule } from './book'
import { sentenceStream, earlierSections } from './ttsSentences'

const defaultCompareCfi = (a, b) => new ePub.CFI().compare(a, b)

/** Table of contents entries that point into the spine, in reading order (ttsSession.js buildChapters) */
function chaptersOf(book) {
  const chapters = []
  const seen = new Set()
  const walk = (items) => {
    for (const item of items || []) {
      const href = String(item.href || '').split('#')[0]
      const section = href ? book.spine.get(href) : null
      if (section && !seen.has(section.index)) {
        seen.add(section.index)
        chapters.push({ id: item.id || href, title: String(item.label || '').trim() || href, spine: section.index, href })
      }
      walk(item.subitems)
    }
  }
  walk(book.navigation?.toc)
  return chapters.sort((a, b) => a.spine - b.spine)
}

/** How many times the locations are generated before giving up (a failed generation is not the end of the percent) */
export const LOCATION_TRIES = 3

/**
 * ttsSession.js locationsKnown: the locations are the whole book's only once they are loaded or generated. Saved locations that do
 * not load (or are empty) are generated instead, and a failed generation is tried again (LOCATION_TRIES in all); when every try
 * fails the locations stay unknown and the percent is the chapter estimate (handle.estimateOf)
 */
function locationsOf(book, savedLocations) {
  let done = false
  const generate = (tries) =>
    book.locations.generate(100).then(
      () => {
        done = true
      },
      (error) => {
        console.warn('[readAloud] failed to generate locations', error)
        if (tries > 1) return generate(tries - 1)
      }
    )
  let ready = Promise.resolve()
  if (savedLocations) {
    try {
      book.locations.load(savedLocations)
      done = book.locations.length() > 0
    } catch (error) {
      console.warn('[readAloud] failed to load the saved locations', error)
    }
  }
  if (!done) ready = generate(LOCATION_TRIES)
  const known = () => done && book.locations.length() > 0
  return {
    ready,
    known,
    percentOf(cfi) {
      if (!known() || !cfi) return null
      try {
        const pct = book.locations.percentageFromCfi(cfi)
        return typeof pct === 'number' && !isNaN(pct) && pct >= 0 ? pct : null
      } catch (error) {
        return null
      }
    },
    percentOfSpine(spine) {
      if (!known()) return null
      const section = book.spine.get(spine)
      if (!section) return null
      try {
        const pct = book.locations.percentageFromCfi(`epubcfi(${section.cfiBase}!/4/1:0)`)
        return typeof pct === 'number' && !isNaN(pct) && pct >= 0 ? pct : null
      } catch (error) {
        return null
      }
    },
    cfiFromPercent(fraction) {
      if (!known()) return null
      try {
        return book.locations.cfiFromPercentage(Math.min(Math.max(fraction, 0), 1)) || null
      } catch (error) {
        return null
      }
    }
  }
}

export function ebookSentencesModule(bridge, { api }) {
  const { readBook } = bookModule(bridge, { api })

  async function open(args = {}, { savedLocations = null } = {}) {
    const { localLibraryItemId, libraryItemId, serverConnectionConfigId } = args
    const bytes = await readBook({ localLibraryItemId, libraryItemId, serverConnectionConfigId })
    const book = new ePub(bytes.buffer, { openAs: 'binary' })
    try {
      await book.ready
    } catch (error) {
      book.destroy?.()
      throw error
    }
    return handleOf(book, { savedLocations })
  }

  /** The handle over an opened epub.js book (the same object open() returns; tests build it over a fake book) */
  function handleOf(book, { savedLocations = null, compareCfi = defaultCompareCfi } = {}) {
    const locations = locationsOf(book, savedLocations)
    const spineCount = () => book.spine.length || 1
    return {
      ready: locations.ready,
      percentOf: locations.percentOf,
      /** The first place of a spine item as a fraction 0-1 of the book, or null while the locations are not known */
      percentOfSpine: locations.percentOfSpine,
      /**
       * A fallback fraction for a spine item while the locations are not known: the middle of the item among the book's items.
       * It moves with the chapters and is never 1 (the end of the book is the queue running out, see readAloud.js onEnded)
       */
      estimateOf: (spine) => Math.min((Math.min(Math.max(spine, 0), spineCount() - 1) + 0.5) / spineCount(), 0.99),
      /** A CFI at a fraction 0-1 of the book, or null while the locations are not known */
      cfiFromPercent: locations.cfiFromPercent,
      spineOf: (cfi) => book.spine.get(cfi)?.index ?? 0,
      compare: compareCfi,
      chapters: () => chaptersOf(book),
      sentences: (opts = {}) => sentenceStream(book, { ...opts, compareCfi }),
      /** Blocks of sentences before a place, last section first (ttsSentences.js earlierSections) */
      earlier: (opts = {}) => earlierSections(book, { ...opts, compareCfi, historyCfis: opts.historyCfis || new Set() }),
      close: () => {
        try {
          book.destroy?.()
        } catch (error) {
          console.warn('[readAloud] failed to destroy the book', error)
        }
      }
    }
  }

  async function* sentences(args, opts = {}) {
    const handle = await open(args)
    try {
      yield* handle.sentences(opts)
    } finally {
      handle.close()
    }
  }

  return { sentences, open, handleOf }
}
