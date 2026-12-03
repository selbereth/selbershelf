/**
 * The screen's choice of the read-aloud owner (readAloudSession.js chooseReadAloud). Android and iOS always have the core (there is
 * no switch and no iOS constant); the browser build keeps its own session. Run by `npm run test:js`.
 */
import assert from 'node:assert'
import { chooseReadAloud, resetReadAloudChoice, usesCore } from './readAloudSession.js'

function fakeCore() {
  const calls = []
  const callCore = async (method) => {
    calls.push(method)
    return {}
  }
  return { calls, callCore, onCore: () => () => {} }
}

async function choose(platform) {
  resetReadAloudChoice()
  const core = fakeCore()
  const owned = await chooseReadAloud({ callCore: core.callCore, onCore: core.onCore, platform, log: () => {} })
  const result = { owned, asked: core.calls.length > 0, usesCore: usesCore() }
  resetReadAloudChoice()
  return result
}

async function main() {
  // iOS and Android: the core owns read-aloud, with no question to the core first (the switch is gone)
  assert.deepStrictEqual(await choose('ios'), { owned: true, asked: false, usesCore: true })
  assert.deepStrictEqual(await choose('android'), { owned: true, asked: false, usesCore: true })
  // The browser build keeps the screen's own session
  assert.deepStrictEqual(await choose('web'), { owned: false, asked: false, usesCore: false })
  console.log('readAloudSession.test.js: ok')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
