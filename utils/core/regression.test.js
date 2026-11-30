/**
 * Regression: the core's switches default to OFF (system.flags answers {}). With every switch off the core must only read the
 * switches and leave the work to Kotlin: no UI, saver, sleep, player, TTS, Pebble, cast or download call reaches native.
 * Run with `npm run test:core`. Switch names: utils/core/core.js and the modules' start() comments.
 */
import assert from 'assert'
import { createCore } from './core'

const sent = []
const core = createCore(
  { call: (c, m, a, id) => sent.push({ c, m, a, id }), answerUp: () => {}, ready() {} },
  { log: () => {}, now: () => 1000 }
)

// Every module that has a switch reads it at start: answer each read with an empty flags object (all switches off)
const flagReads = () => sent.filter((s) => s.c === 'system' && s.m === 'flags')
assert.ok(flagReads().length >= 1, 'the core reads the switches at start')
for (const f of flagReads()) core.bridge.handleReply(f.id, true, '{}')
// the answers resolve in microtasks: let the modules react before looking at what they sent
await new Promise((resolve) => setTimeout(resolve, 10))

const others = sent.filter((s) => !(s.c === 'system' && s.m === 'flags'))
console.log('      calls after start with all switches off: ' + JSON.stringify(others.map((s) => s.c + '.' + s.m)))
assert.deepStrictEqual(others, [], 'with every switch off nothing but the switch reads is sent')
console.log('ok    with every switch at its default (off) the core sends nothing but the switch reads')
