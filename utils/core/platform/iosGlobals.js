/**
 * Globals that the EPUB libraries look for and JavaScriptCore does not have. It is the first import of the iOS EPUB bundle
 * (ebookEntryIos.js): linkedom reads atob when it loads, and JSZip picks its scheduler when it loads, so these must be in place
 * before linkedom and epub.js are evaluated. CoreHost already defines setTimeout and window on the device; the checks leave them alone.
 */
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** atob: base64 text to a binary string, as the browser returns it */
export function atobPolyfill(input) {
  const clean = String(input).replace(/[\t\n\f\r ]/g, '').replace(/=+$/, '')
  let out = ''
  let bits = 0
  let acc = 0
  for (let i = 0; i < clean.length; i++) {
    const v = B64.indexOf(clean[i])
    if (v < 0) throw new Error('The string to be decoded is not correctly encoded.')
    acc = (acc << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out += String.fromCharCode((acc >> bits) & 0xff)
    }
  }
  return out
}

const g = globalThis
// epub.js reads window.decodeURIComponent and window.URL
if (typeof g.window === 'undefined') g.window = g
if (typeof g.atob === 'undefined') g.atob = atobPolyfill
// epub.js takes requestAnimationFrame (its queue for locations) from window when it loads; a timer stands in for the frame
if (typeof g.requestAnimationFrame === 'undefined') g.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 16)
// epub.js walks the text of a section with the global document's createTreeWalker (locations.js, utils/core.js): the walk is
// done on the section's own document, which is what the stand-in forwards to
if (typeof g.document === 'undefined') g.document = { createTreeWalker: (root, what, filter, expand) => (root.ownerDocument || root).createTreeWalker(root, what, filter, expand) }
// JSZip delays its work with setImmediate when it has no DOM (it would otherwise find no scheduler)
if (typeof g.setImmediate === 'undefined') g.setImmediate = (fn, ...args) => setTimeout(() => fn(...args), 0)
