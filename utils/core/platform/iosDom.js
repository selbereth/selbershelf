/**
 * The web APIs that epub.js and book.js need on iOS, where the core runs in JavaScriptCore with no DOM (build:core-ios).
 * Only the EPUB bundle (ebookEntryIos.js) installs them, and only where the global is missing, so nothing else changes.
 * The DOM is linkedom (pure JavaScript): DOMParser for XHTML/OPF/container.xml, and the Range and TreeWalker that the
 * CFI code (epub.js epubcfi.js) and ttsSentences.js use. linkedom has no NodeFilter constants, so they are defined here.
 * ./iosGlobals.js (atob, window, setImmediate) must be imported before this file.
 */
import { DOMParser } from 'linkedom'

/**
 * linkedom's selectors do not know namespaced attributes (`nav[*|type="toc"]`, which epub.js uses to find the nav). epub.js
 * handles a null answer by reading the attributes itself (utils/core.js querySelectorByType, its IE path), so a namespaced
 * selector answers null here, and the plain selectors are unchanged.
 */
function allowNamespacedSelectors(doc) {
  for (const name of ['querySelector', 'querySelectorAll']) {
    const plain = doc[name].bind(doc)
    doc[name] = (selector) => {
      if (String(selector).includes('|')) return name === 'querySelector' ? null : []
      return plain(selector)
    }
  }
  return doc
}

/** Where a DOM position is relative to another, as the DOM spec compares boundary points: -1 before, 1 after, 0 the same */
function comparePoints(a, offsetA, b, offsetB) {
  if (a === b) return Math.sign(offsetA - offsetB)
  const chainOf = (node) => {
    const chain = []
    for (let n = node; n; n = n.parentNode) chain.unshift(n)
    return chain
  }
  const chainA = chainOf(a)
  const chainB = chainOf(b)
  // a contains b: b is before a's boundary when its child that holds b comes before offsetA
  if (chainB.includes(a)) {
    const child = chainB[chainA.length]
    return indexIn(a, child) < offsetA ? 1 : -1
  }
  if (chainA.includes(b)) return -comparePoints(b, offsetB, a, offsetA)
  let i = 0
  while (chainA[i] === chainB[i]) i++
  return Math.sign(indexIn(chainA[i - 1], chainA[i]) - indexIn(chainA[i - 1], chainB[i]))
}

function indexIn(parent, child) {
  return Array.prototype.indexOf.call(parent.childNodes, child)
}

/**
 * A Range for linkedom, which has none (the browser's Range is what epub.js and ttsSentences.js use): the boundary points,
 * setStart and setEnd with the spec's collapsing, and collapsed. Nothing else of the Range API is needed by those files.
 */
class IosRange {
  constructor(doc) {
    this.startContainer = doc
    this.startOffset = 0
    this.endContainer = doc
    this.endOffset = 0
  }
  get collapsed() {
    return this.startContainer === this.endContainer && this.startOffset === this.endOffset
  }
  get commonAncestorContainer() {
    let node = this.startContainer
    while (node && !(node === this.endContainer || isAncestor(node, this.endContainer))) node = node.parentNode
    return node
  }
  setStart(node, offset) {
    this.startContainer = node
    this.startOffset = offset
    if (comparePoints(node, offset, this.endContainer, this.endOffset) > 0) {
      this.endContainer = node
      this.endOffset = offset
    }
  }
  setEnd(node, offset) {
    this.endContainer = node
    this.endOffset = offset
    if (comparePoints(node, offset, this.startContainer, this.startOffset) < 0) {
      this.startContainer = node
      this.startOffset = offset
    }
  }
}

function isAncestor(ancestor, node) {
  for (let n = node.parentNode; n; n = n.parentNode) if (n === ancestor) return true
  return false
}

/**
 * document.body, document.head and createRange (linkedom leaves the HTML accessors and the Range out of XHTML documents).
 * linkedom also splits a text run at every character reference ("a&#160;b" is three text nodes): a browser never does, and the
 * CFI of a text position counts text nodes, so the tree is normalized (adjacent text nodes merged) as the browser's parser leaves it.
 */
function addBodyAndHead(doc) {
  doc.normalize()
  const child = (name) => () => doc.documentElement?.getElementsByTagName(name)[0]
  if (doc.body === undefined) Object.defineProperty(doc, 'body', { get: child('body') })
  if (doc.head === undefined) Object.defineProperty(doc, 'head', { get: child('head') })
  doc.createRange = () => new IosRange(doc)
  return doc
}

class IosDOMParser {
  parseFromString(markup, mime) {
    return addBodyAndHead(allowNamespacedSelectors(new DOMParser().parseFromString(markup, mime)))
  }
}

export function installIosDom(global) {
  if (typeof global.DOMParser === 'undefined') global.DOMParser = IosDOMParser
  if (typeof global.NodeFilter === 'undefined') {
    global.NodeFilter = { FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3, SHOW_ALL: 0xffffffff, SHOW_ELEMENT: 1, SHOW_TEXT: 4 }
  }
  return global
}
