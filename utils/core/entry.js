/** The page the JS core runs in (CoreHost.kt loads it in a hidden WebView). It only wires the native transport to core.js. */
import { createCore } from './core'

const transport = {
  call: (connector, method, args, id) => window.NativeCore.call(connector, method, args, id),
  answerUp: (id, ok, json) => window.NativeCore.answerUp(id, ok, json),
  ready: () => window.NativeCore.ready()
}

// The EPUB bundle is a separate script (ebook-bundle.js, next to this page): loaded only when a book is first read
const loadEbook = () =>
  new Promise((resolve, reject) => {
    if (window.__ebookFactory) return resolve(window.__ebookFactory)
    // The iOS core has no document: native gives the source of the iOS EPUB bundle (CoreHost.swift), which runs once
    if (typeof document === 'undefined') {
      const source = window.NativeCore.ebookBundleSource ? window.NativeCore.ebookBundleSource() : ''
      if (!source) return reject(new Error('EPUB reading is not on this platform'))
      try {
        ;(0, eval)(source)
      } catch (e) {
        return reject(e)
      }
      return window.__ebookFactory ? resolve(window.__ebookFactory) : reject(new Error('EPUB bundle did not load'))
    }
    const script = document.createElement('script')
    script.src = 'ebook-bundle.js'
    script.onload = () => (window.__ebookFactory ? resolve(window.__ebookFactory) : reject(new Error('EPUB bundle did not load')))
    script.onerror = () => reject(new Error('EPUB bundle did not load'))
    document.head.appendChild(script)
  })

const core = createCore(transport, { loadEbook })
window.core = core
window.__core = {
  reply: (id, ok, json) => core.bridge.handleReply(id, ok, json),
  event: (connector, event, json, t) => core.bridge.handleEvent(connector, event, json, t),
  callUp: (id, connector, method, json) => core.bridge.handleCallUp(id, connector, method, json)
}
core.bridge.ready()
// Apply defaults for settings older versions lack (tells native to reload its copy)
core.db.startup().catch((e) => console.error('db startup failed: ' + e.message))
