/**
 * Regression: the core's switches. Run with `npm run test:core` (from the repo root: the Kotlin sources are read from there).
 *
 * 1. Android's defaults are read from the real source, CoreSwitch.kt DEFAULTS (android-core-default, 2026-11-26): every switch is
 *    on except coreCast. SystemConnector.kt answers system.flags with every one of them. coreRead is not a switch: Android always
 *    answers it on (CoreSwitch.READ_ALOUD_IN_CORE), so read-aloud is the core's there.
 * 2. With every switch off (each one is still an override, `--ez on false` from the debug receiver) the core must only read the
 *    switches and leave the work to Kotlin: no UI, saver, sleep, player, TTS, Pebble, cast or download call reaches native.
 * 3. With Android's defaults the core does take over (it sends more than the switch reads), and the Cast rules stay off
 *    (cast.volumeSet answers {ok:false, off:true}; with coreCast on it is answered, the control).
 * Switch names: utils/core/core.js and the modules' start() comments.
 */
import assert from 'assert'
import { readFileSync } from 'fs'
import { join } from 'path'
import { createCore } from './core'

const androidCore = join(process.cwd(), 'android/app/src/main/java/com/audiobookshelf/app/core')
const read = (file) => readFileSync(join(androidCore, file), 'utf8')

// --- 1. The defaults, from CoreSwitch.kt
const switchKt = read('CoreSwitch.kt')
const constants = Object.fromEntries([...switchKt.matchAll(/const val (\w+) = "(\w+)"/g)].map((m) => [m[1], m[2]]))
const block = switchKt.match(/val DEFAULTS[^=]*=\s*linkedMapOf\(([\s\S]*?)\n\s*\)/)
assert.ok(block, 'CoreSwitch.kt has a DEFAULTS = linkedMapOf(...) block')
const androidDefaults = Object.fromEntries(
  [...block[1].matchAll(/(\w+) to (true|false)/g)].map((m) => {
    assert.ok(constants[m[1]], 'DEFAULTS key ' + m[1] + ' is a const val in CoreSwitch.kt')
    return [constants[m[1]], m[2] === 'true']
  })
)
assert.deepStrictEqual(
  androidDefaults,
  { coreSaver: true, coreSleep: true, coreUi: true, corePebble: true, coreDownload: true, corePlayer: true, coreTts: true, coreCast: false },
  'Android defaults: every switch on except coreCast'
)
assert.ok(/const val READ_ALOUD_IN_CORE = true\b/.test(switchKt), 'coreRead is always on on Android (READ_ALOUD_IN_CORE), not a switch')
console.log('ok    Android defaults (CoreSwitch.kt): ' + JSON.stringify(androidDefaults))

const flagsLine = read('SystemConnector.kt').split('\n').find((l) => l.includes('"flags" ->'))
assert.ok(flagsLine, 'SystemConnector.kt answers system.flags')
const answered = [...flagsLine.matchAll(/\.put\("(\w+)", CoreSwitch\.(\w+)\)/g)].map((m) => {
  if (m[2] === 'READ_ALOUD_IN_CORE' || m[2] === 'readAloudWasOn') return m[1]
  assert.strictEqual(m[1], m[2], 'flag ' + m[1] + ' answers CoreSwitch.' + m[1])
  return m[1]
})
assert.deepStrictEqual(answered.filter((k) => k !== 'coreRead' && k !== 'coreReadBefore').sort(), Object.keys(androidDefaults).sort(), 'system.flags answers every switch with a default')
assert.ok(answered.includes('coreReadBefore'), 'system.flags answers coreReadBefore (the upgrade marker of the read-aloud import)')
assert.ok(answered.includes('coreRead'), 'system.flags answers coreRead (read-aloud is the core\'s on Android)')
console.log('ok    system.flags (SystemConnector.kt) answers every switch')

/**
 * Starts a core, answers every switch read with `flags`, and returns the calls sent after start apart from the switch reads, and
 * `askUp(connector, method, args)`, a call up from native answered by the core
 */
async function startWith(flags) {
  const sent = []
  const answers = new Map()
  const core = createCore(
    { call: (c, m, a, id) => sent.push({ c, m, a, id }), answerUp: (id, ok, json) => answers.set(id, { ok, json }), ready() {} },
    { log: () => {}, now: () => 1000 }
  )
  const flagReads = () => sent.filter((s) => s.c === 'system' && s.m === 'flags')
  assert.ok(flagReads().length >= 1, 'the core reads the switches at start')
  for (const f of flagReads()) core.bridge.handleReply(f.id, true, JSON.stringify(flags))
  // the answers resolve in microtasks: let the modules react before looking at what they sent
  await new Promise((resolve) => setTimeout(resolve, 10))
  let upId = 0
  const askUp = async (connector, method, args) => {
    const id = 'up' + ++upId
    await core.bridge.handleCallUp(id, connector, method, JSON.stringify(args))
    const a = answers.get(id)
    return a.ok ? JSON.parse(a.json) : { failed: a.json }
  }
  return { calls: sent.filter((s) => !(s.c === 'system' && s.m === 'flags')), askUp }
}

// --- 2. Every switch off (an override): Kotlin does the work
const allOff = Object.fromEntries(Object.keys(androidDefaults).map((k) => [k, false]))
const { calls: offCalls } = await startWith(allOff)
console.log('      calls after start with all switches off: ' + JSON.stringify(offCalls.map((s) => s.c + '.' + s.m)))
// The one-time import of the old read-aloud data (readAloudImport.js) reads its marker and the Android snapshot and speed at start,
// with the switches off too (the watch can start a book with no screen). Those reads are the only exception; they stop once imported
const isImportRead = (s) => {
  if (s.c === 'tts' && (s.m === 'getSnapshot' || s.m === 'getRate')) return true
  if (s.c !== 'store' || s.m !== 'get') return false
  const a = JSON.parse(s.a)
  return a.collection === 'readAloud' && String(a.key).startsWith('import.')
}
assert.deepStrictEqual(offCalls.filter((s) => !isImportRead(s)), [], 'with every switch off nothing but the switch reads (and the one-time import reads) is sent')
console.log('ok    with every switch off the core sends nothing but the switch reads')

// --- 3. Android's defaults: the core takes over, cast stays with Kotlin
const { calls: defaultCalls, askUp } = await startWith(androidDefaults)
console.log('      calls after start with the Android defaults: ' + JSON.stringify(defaultCalls.map((s) => s.c + '.' + s.m)))
assert.ok(defaultCalls.length > 0, 'with the Android defaults the core starts its work (more than the switch reads)')
assert.deepStrictEqual(defaultCalls.filter((s) => s.c === 'cast'), [], 'coreCast is off: nothing goes to the cast connector')
assert.deepStrictEqual(await askUp('cast', 'volumeSet', { volume: 0.5 }), { ok: false, off: true }, 'coreCast is off: the core refuses the Cast rules')
// the control: with coreCast on the same call is answered, so the check above can tell the two apart
const { askUp: askUpCastOn } = await startWith({ ...androidDefaults, coreCast: true })
assert.strictEqual((await askUpCastOn('cast', 'volumeSet', { volume: 0.5 })).ok, true, 'coreCast on: the core answers the Cast rules')
console.log('ok    with the Android defaults the core starts its work and leaves cast to Kotlin')
