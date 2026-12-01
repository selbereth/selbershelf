import assert from 'assert'
import { readFileSync } from 'fs'
import { runOldDataPrompt } from '../../plugins/oldDataPrompt'

// The UI's question about the old iOS data (plugins/oldDataPrompt.js) against a fake core and fake dialogs
const STRINGS = JSON.parse(readFileSync('strings/en-us.json', 'utf8'))
const getString = (key, subs) => {
  const s = STRINGS[key]
  if (!s) throw new Error('missing string ' + key)
  return subs ? s.replace(/{(\d+)}/g, (a, i) => (subs[i] !== undefined ? subs[i] : a)) : s
}
const bytesPretty = (b) => b + ' B'

const ITEMS = [{ name: 'default.realm', kind: 'realm', bytes: 100 }, { name: 'li_abcdef', kind: 'download', bytes: 900 }]

function fake({ offer = true, answer = false, deleteResult = { removed: ['li_abcdef', 'default.realm'], failed: [], skipped: [], freedBytes: 1000, complete: true }, fail = [] } = {}) {
  const calls = []
  const confirms = []
  const alerts = []
  const callCore = async (method, args) => {
    calls.push({ method, args })
    if (fail.includes(method)) throw new Error(method + ' failed')
    if (method === 'oldData.check') return offer ? { offer: true, items: ITEMS, downloadCount: 1, totalBytes: 1000 } : { offer: false, items: [] }
    if (method === 'oldData.decline') return { declined: true }
    if (method === 'oldData.delete') return deleteResult
    throw new Error('unexpected ' + method)
  }
  const run = (over = {}) =>
    runOldDataPrompt({
      callCore, getString, bytesPretty, log: () => {},
      confirm: async (o) => { confirms.push(o); return answer },
      alert: async (o) => { alerts.push(o) },
      ...over
    })
  return { calls, confirms, alerts, run, methods: () => calls.map((c) => c.method) }
}

const tests = {
  'every string the prompt uses is in en-us.json'() {
    for (const k of ['HeaderOldIosData', 'MessageOldIosDataPrompt', 'ButtonDelete', 'ButtonKeepOldIosData', 'MessageOldIosDataDeleted', 'MessageOldIosDataPartial', 'MessageOldIosDataNone', 'MessageOldIosDataFailed', 'ButtonDeleteOldIosData', 'LabelOldIosDataHelp']) {
      assert.ok(STRINGS[k], k)
    }
  },

  async 'the question names what is deleted and its size'() {
    const t = fake({ answer: false })
    await t.run()
    assert.strictEqual(t.confirms.length, 1)
    const m = t.confirms[0].message
    assert.ok(m.includes('old database file'), m)
    assert.ok(m.includes('1 download folder'), m)
    assert.ok(m.includes('1000 B'), m)
    assert.ok(!/{\d}/.test(m), 'all placeholders filled')
    assert.strictEqual(t.confirms[0].okButtonTitle, 'Delete')
    assert.strictEqual(t.confirms[0].cancelButtonTitle, 'Keep')
  },

  async 'declining: no delete call, the decline is saved, no further dialog'() {
    const t = fake({ answer: false })
    const r = await t.run()
    assert.deepStrictEqual(t.methods(), ['oldData.check', 'oldData.decline'])
    assert.strictEqual(r.declined, true)
    assert.strictEqual(r.deleted, false)
    assert.strictEqual(t.alerts.length, 0)
  },

  async 'confirming: delete gets exactly the names shown, then a result message'() {
    const t = fake({ answer: true })
    const r = await t.run()
    assert.deepStrictEqual(t.methods(), ['oldData.check', 'oldData.delete'])
    assert.deepStrictEqual(t.calls[1].args.names, ['default.realm', 'li_abcdef'])
    assert.strictEqual(r.deleted, true)
    assert.strictEqual(t.alerts.length, 1)
    assert.ok(t.alerts[0].message.includes('freed 1000 B'))
  },

  async 'partial result: says how many are left and that it will ask again'() {
    const t = fake({ answer: true, deleteResult: { removed: ['li_abcdef'], failed: [{ name: 'default.realm', error: 'x' }], skipped: [], freedBytes: 900, complete: false } })
    await t.run()
    assert.ok(t.alerts[0].message.includes('900 B'))
    assert.ok(t.alerts[0].message.includes('1 item'))
    assert.ok(t.alerts[0].message.includes('offer them again'))
  },

  async 'delete call fails: a failure message, no success claimed'() {
    const t = fake({ answer: true, fail: ['oldData.delete'] })
    const r = await t.run()
    assert.strictEqual(r.deleted, false)
    assert.strictEqual(t.alerts[0].message, STRINGS.MessageOldIosDataFailed)
  },

  async 'nothing to delete at startup: no dialog at all'() {
    const t = fake({ offer: false })
    const r = await t.run()
    assert.strictEqual(r.asked, false)
    assert.strictEqual(t.confirms.length + t.alerts.length, 0)
    assert.deepStrictEqual(t.methods(), ['oldData.check'])
  },

  async 'from Settings with nothing to delete: says so; asks the core with fromSettings'() {
    const t = fake({ offer: false })
    await t.run({ fromSettings: true })
    assert.deepStrictEqual(t.calls[0].args, { fromSettings: true })
    assert.strictEqual(t.alerts[0].message, STRINGS.MessageOldIosDataNone)
  },

  async 'check fails: no dialog, nothing deleted'() {
    const t = fake({ fail: ['oldData.check'] })
    await t.run()
    assert.strictEqual(t.confirms.length + t.alerts.length, 0)
    assert.deepStrictEqual(t.methods(), ['oldData.check'])
  }
}

let failed = 0
for (const [name, fn] of Object.entries(tests)) {
  try {
    await fn()
    console.log('ok   ' + name)
  } catch (e) {
    failed++
    console.log('FAIL ' + name + '\n     ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n     ') : e))
  }
}
if (failed) {
  console.log(failed + ' failed')
  process.exit(1)
}
