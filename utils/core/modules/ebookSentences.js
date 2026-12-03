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
 *   close()               destroys the book
 * `opts.savedLocations` (a JSON array of CFIs, the reader's location data) is loaded when given; otherwise the locations are
 * generated in the background (ttsSession.js openBook does the same): percentOf is null until they are done.
 *
 * `sentences(args, opts)` is the same as before: it opens, yields the sentences and closes.
 * Args are the book's ids (`localLibraryItemId`, or `libraryItemId` with `serverConnectionConfigId`, as book.js).
 */
import ePub from 'epubjs'
import { bookModule } from './book'
import { sentenceStream } from './ttsSentences'

const compareCfi = (a, b) => new ePub.CFI().compare(a, b)

/** ttsSession.js locationsKnown: the locations are the whole book's only once they are loaded or generated */
function locationsOf(book, savedLocations) {
  let done = false
  let ready = Promise.resolve()
  if (savedLocations) {
    try {
      book.locations.load(savedLocations)
      done = true
    } catch (error) {
      console.warn('[readAloud] failed to load the saved locations', error)
    }
  } else {
    ready = book.locations.generate(100).then(
      () => {
        done = true
      },
      (error) => console.warn('[readAloud] failed to generate locations', error)
    )
  }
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
    const locations = locationsOf(book, savedLocations)
    return {
      ready: locations.ready,
      percentOf: locations.percentOf,
      spineOf: (cfi) => book.spine.get(cfi)?.index ?? 0,
      sentences: (opts = {}) => sentenceStream(book, { ...opts, compareCfi }),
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

  return { sentences, open }
}
