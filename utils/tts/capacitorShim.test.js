/**
 * Regression tests for utils/tts/headless/capacitor-shim.js: the headless bundle must export every name ttsSession imports from
 * '@/plugins/capacitor' that it can call, so the build does not warn that an import is always undefined.
 * Run: npm run test:js
 */
import assert from 'node:assert'

// The shim is written for the headless WebView (window exists there); Node has no window, so give it one before loading
globalThis.window = globalThis
const shim = await import('./headless/capacitor-shim.js')

let passed = 0
const test = async (name, fn) => {
  await fn()
  passed++
  console.log('ok ' + name)
}

await test('onCore is exported and returns an unsubscribe function, as the app core does', async () => {
  assert.strictEqual(typeof shim.onCore, 'function')
  const unsubscribe = await shim.onCore(() => assert.fail('no core event reaches the headless page'))
  assert.strictEqual(typeof unsubscribe, 'function')
  assert.strictEqual(unsubscribe(), undefined)
})

console.log(`capacitorShim: ${passed} ok`)
