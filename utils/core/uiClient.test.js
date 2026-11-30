import assert from 'assert'
import { startUiClient } from '../../plugins/coreUiClient'

// The UI's start as a client of the core (plugins/core.client.js -> plugins/coreUiClient.js). A fake core that is not ready for the
// first `slowCalls` calls: each of those rejects as native's queue does when the call times out.
function fakeCore({ slowCalls = 0, coreUi = true, fail = [] } = {}) {
  const calls = []
  const commits = []
  const sleeps = []
  let handler = null
  let n = 0
  const callCore = async (method, args, timeoutMs) => {
    calls.push({ method, timeoutMs })
    n++
    if (n <= slowCalls) throw new Error('timeout')
    if (fail.includes(method)) throw new Error(method + ' failed')
    if (method === 'hello') return { ok: true }
    if (method === 'db.cleanup') return { removed: 2 }
    if (method === 'db.mirrorSwitch') return { coreUi }
    if (method === 'db.getDeviceData') return { lastServerConnectionConfigId: 'c1' }
    throw new Error('unexpected ' + method)
  }
  const onCore = async (h) => {
    handler = h
    return () => {}
  }
  const run = (over = {}) =>
    startUiClient({
      callCore, onCore, commit: (m, p) => commits.push({ m, p }), log: () => {}, error: () => {},
      sleep: async (ms) => { sleeps.push(ms) }, ...over
    })
  return { calls, commits, sleeps, run, event: (e, d) => handler(e, d) }
}

const tests = {
  async 'a ready core: hello, clean-up, mirror switch and the device data copy, in that order'() {
    const c = fakeCore()
    const r = await c.run()
    assert.deepStrictEqual(c.calls.map((x) => x.method), ['hello', 'db.cleanup', 'db.mirrorSwitch', 'db.getDeviceData'])
    assert.deepStrictEqual(r, { hello: { ok: true }, helloAttempts: 1, cleaned: { removed: 2 }, mirror: true })
    assert.deepStrictEqual(c.commits, [{ m: 'setDeviceData', p: { lastServerConnectionConfigId: 'c1' } }])
  },

  async 'slow core start: hello is asked again until answered; the clean-up and the copy still run'() {
    const c = fakeCore({ slowCalls: 3 })
    const r = await c.run()
    assert.deepStrictEqual(c.calls.map((x) => x.method), ['hello', 'hello', 'hello', 'hello', 'db.cleanup', 'db.mirrorSwitch', 'db.getDeviceData'])
    assert.deepStrictEqual(c.sleeps, [2000, 2000, 2000], 'a pause between attempts')
    assert.strictEqual(r.cleaned.removed, 2)
    assert.strictEqual(r.helloAttempts, 4)
    assert.strictEqual(c.commits.length, 1, 'the device data copy is taken')
    c.event('deviceChanged', { deviceData: { lastServerConnectionConfigId: 'c2' } })
    assert.strictEqual(c.commits.at(-1).p.lastServerConnectionConfigId, 'c2', 'the mirror is on for later events')
  },

  async 'a core that never answers hello: bounded attempts, then the other steps are still tried'() {
    const c = fakeCore({ slowCalls: 1000 })
    const r = await c.run({ helloAttempts: 4 })
    assert.strictEqual(c.calls.filter((x) => x.method === 'hello').length, 4)
    assert.deepStrictEqual(c.calls.slice(4).map((x) => x.method), ['db.cleanup', 'db.mirrorSwitch'])
    assert.deepStrictEqual(r, { hello: null, helloAttempts: 4, cleaned: null, mirror: null })
    assert.deepStrictEqual(c.commits, [])
  },

  async 'a failed clean-up does not stop the device data copy'() {
    const c = fakeCore({ fail: ['db.cleanup'] })
    const r = await c.run()
    assert.strictEqual(r.cleaned, null)
    assert.strictEqual(r.mirror, true)
    assert.strictEqual(c.commits.length, 1)
  },

  async 'mirror switch off: no copy, and deviceChanged events are only logged'() {
    const c = fakeCore({ coreUi: false })
    await c.run()
    c.event('deviceChanged', { deviceData: { lastServerConnectionConfigId: 'c2' } })
    assert.deepStrictEqual(c.commits, [])
  }
}

let failed = 0
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log('ok   ' + name) } catch (e) { failed++; console.log('FAIL ' + name + '\n' + e.stack) }
}
if (failed) process.exit(1)
