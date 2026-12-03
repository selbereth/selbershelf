/**
 * The EPUB part of the iOS core, built as its own bundle (build:core-ios, dist/core-ios/ebook-bundle.js). It carries the
 * pure-JavaScript DOM (platform/iosDom.js) that JavaScriptCore does not have. Same factory as the Android bundle (ebookEntry.js).
 */
import './platform/iosGlobals'
import { installIosDom } from './platform/iosDom'
import { ebookSentencesModule } from './modules/ebookSentences'

installIosDom(globalThis)
globalThis.__ebookFactory = ebookSentencesModule
