/** The EPUB part of the Android core, built as its own bundle (build:core, ebook-bundle.js) and loaded by entry.js on first use. */
import { ebookSentencesModule } from './modules/ebookSentences'

window.__ebookFactory = ebookSentencesModule
