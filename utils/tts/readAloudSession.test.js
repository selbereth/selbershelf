/**
 * The screen's choice of the read-aloud owner (readAloudSession.js chooseReadAloud). On iOS the core is used only behind
 * IOS_USES_CORE_READ_ALOUD; Android asks the core switch as before. Run by `npm run test:js`.
 */
import assert from 'node:assert'
import { chooseReadAloud, resetReadAloudChoice, usesCore, IOS_USES_CORE_READ_ALOUD } from './readAloudSession.js'

function fakeCore(on) {
  const calls = []
  const callCore = async (method) => {
    calls.push(method)
    if (method === 'readAloud.switch') return { on }
    return {}
  }
  return { calls, callCore, onCore: () => () => {} }
}

async function choose(opts) {
  resetReadAloudChoice()
  const core = fakeCore(opts.on)
  const owned = await chooseReadAloud({ callCore: core.callCore, onCore: core.onCore, platform: opts.platform, iosUsesCore: opts.iosUsesCore })
  const result = { owned, asked: core.calls.includes('readAloud.switch'), usesCore: usesCore() }
  resetReadAloudChoice()
  return result
}

async function main() {
  // The constant is on in the code: iOS follows the core switch. Proved on the iOS 18.6 simulator (the debug command runner):
  // start, advance, pause, resume, skip, back past the window, word highlight, kill and restore, speech in the background
  assert.strictEqual(IOS_USES_CORE_READ_ALOUD, true, 'iOS uses the core read-aloud, as proved on the simulator')
  let r = await choose({ platform: 'ios', on: true })
  assert.deepStrictEqual(r, { owned: true, asked: true, usesCore: true })
  // With the constant overridden off (passed in), iOS keeps its own read-aloud and does not even ask the core
  r = await choose({ platform: 'ios', on: true, iosUsesCore: false })
  assert.deepStrictEqual(r, { owned: false, asked: false, usesCore: false })

  // With the constant on (passed in), iOS follows the core switch
  r = await choose({ platform: 'ios', on: true, iosUsesCore: true })
  assert.deepStrictEqual(r, { owned: true, asked: true, usesCore: true })
  r = await choose({ platform: 'ios', on: false, iosUsesCore: true })
  assert.deepStrictEqual(r, { owned: false, asked: true, usesCore: false })

  // Android is not affected by the iOS constant: the core switch decides
  r = await choose({ platform: 'android', on: true })
  assert.deepStrictEqual(r, { owned: true, asked: true, usesCore: true })
  r = await choose({ platform: 'android', on: false })
  assert.deepStrictEqual(r, { owned: false, asked: true, usesCore: false })

  console.log('readAloudSession.test.js: ok')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
