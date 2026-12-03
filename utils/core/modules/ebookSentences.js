/**
 * Opens an EPUB through the native `book` connector (book.js) and yields its read-aloud sentences (ttsSentences.js).
 * This is the only core module that imports epub.js. The Android core bundles it (build:core); the iOS core aliases
 * `epubjs` to utils/core/platform/epubjs-unavailable.js (build:core-ios), so opening a book there rejects with
 * "not on this platform" and nothing else changes.
 *
 * Nothing calls it in production yet. The read-aloud still opens books in ttsSession.js.
 *
 * `sentences(args, opts) -> AsyncGenerator` takes the book's ids (`localLibraryItemId`, or `libraryItemId` with
 * `serverConnectionConfigId`, as book.js) and the sentenceStream options (startSpine, startCfi, readFootnotes, ...).
 */
import ePub from 'epubjs'
import { bookModule } from './book'
import { sentenceStream } from './ttsSentences'

const compareCfi = (a, b) => new ePub.CFI().compare(a, b)

export function ebookSentencesModule(bridge, { api }) {
  const { readBook } = bookModule(bridge, { api })

  async function* sentences(args, opts = {}) {
    const bytes = await readBook(args)
    const book = new ePub(bytes.buffer, { openAs: 'binary' })
    try {
      await book.ready
      yield* sentenceStream(book, { ...opts, compareCfi })
    } finally {
      book.destroy?.()
    }
  }

  return { sentences }
}
