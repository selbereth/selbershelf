import assert from 'assert'
import { oldDataModule, planOldData, deletionOrder, isLibraryItemId, namesEntry, REALM_ANCHOR } from './modules/oldData'

// A fake native side: the top level of Documents as native's listing reports it, the store, and a removal that can be made to fail
const REALM_MS = 1_700_000_000_000
const OLD_A = '0a1b2c3d-0000-4000-8000-00000000000a'
const OLD_B = 'li_oldbook12345'
const CURRENT = '0a1b2c3d-0000-4000-8000-0000000000cc' // a book downloaded since the move, in the store
const QUEUED = '0a1b2c3d-0000-4000-8000-0000000000dd' // a download in progress, in the store's queue

const folder = (name, extra = {}) => ({ name, type: 'dir', bytes: 1000, newestMs: REALM_MS - 60000, links: 0, others: 0, excludedFromBackup: true, ...extra })
const file = (name, extra = {}) => ({ name, type: 'file', bytes: 10, newestMs: REALM_MS, excludedFromBackup: false, ...extra })

function oldDisk() {
  return [
    file(REALM_ANCHOR, { bytes: 5000 }),
    file('default.realm.lock', { bytes: 1 }),
    file('default.realm.note', { bytes: 0 }),
    folder('default.realm.management', { bytes: 20, excludedFromBackup: false }),
    folder(OLD_A, { bytes: 300_000_000 }),
    folder(OLD_B, { bytes: 2_000_000 })
  ]
}

function setup({ entries = oldDisk(), store = {}, failRemove = [], listFails = false } = {}) {
  const disk = new Map(entries.map((e) => [e.name, e]))
  const data = { localLibraryItems: {}, downloadItems: {}, ...JSON.parse(JSON.stringify(store)) }
  const removals = []
  const served = {}
  const logs = []
  const bridge = {
    serve: (c, m, fn) => { served[m] = fn },
    call: async (connector, method, a) => {
      if (connector === 'files' && method === 'listDocuments') {
        if (listFails) throw new Error('unknown files.listDocuments')
        return { entries: [...disk.values()].map((e) => ({ ...e })) }
      }
      if (connector === 'files' && method === 'removeFromDocuments') {
        removals.push(a.name)
        if (failRemove.includes(a.name)) return { removed: false, error: 'permission denied' }
        if (!disk.has(a.name)) return { removed: true, missing: true }
        disk.delete(a.name)
        return { removed: true }
      }
      if (connector === 'store') {
        const col = (data[a.collection] ||= {})
        if (method === 'get') return { value: a.key in col ? col[a.key] : null }
        if (method === 'put') { col[a.key] = a.value; return }
        if (method === 'list') return { items: Object.entries(col).map(([key, value]) => ({ key, value })) }
      }
      throw new Error('unexpected ' + connector + '.' + method)
    }
  }
  let clock = 5000
  const mod = oldDataModule(bridge, { log: (l) => logs.push(l), now: () => clock })
  const call = (name, args) => served['oldData.' + name](args)
  const names = () => [...disk.keys()].sort()
  const state = () => (data.oldDataCleanup && data.oldDataCleanup.state ? JSON.parse(data.oldDataCleanup.state) : null)
  const putRecord = (collection, key, value) => (data[collection][key] = typeof value === 'string' ? value : JSON.stringify(value))
  return { call, names, disk, removals, state, data, putRecord, logs, tick: (ms) => (clock += ms), mod, setFail: (list) => failRemove.splice(0, failRemove.length, ...list) }
}

// The store record shapes the iOS app writes (StoreDatabase.swift itemRecord / downloadRecord): paths relative to Documents
const currentItem = (id) => ({
  id: 'local_' + id, basePath: '', _contentUrl: id, isInvalid: false, mediaType: 'book', libraryItemId: id,
  localFiles: [{ id: 'f1', filename: 'a.mp3', _contentUrl: id + '/a.mp3', mimeType: 'audio/mpeg', size: 10 }], _coverContentUrl: id + '/cover.jpg'
})
const queuedDownload = (id) => ({ id: 'dl-' + id, libraryItemId: id, downloadItemParts: [{ id: 'p1', filename: 'b.mp3', destinationUri: id + '/b.mp3', completed: false }] })

const sorted = (a) => [...a].sort()

const tests = {
  'item ids: UUID and li_ ids only'() {
    assert.ok(isLibraryItemId(OLD_A))
    assert.ok(isLibraryItemId(OLD_B))
    for (const n of ['default.realm', 'rewind-test.flag', '..', '', 'li_', 'li_a/b', 'Inbox', '0a1b2c3d-0000-4000-8000-00000000000']) assert.ok(!isLibraryItemId(n), n)
  },

  'namesEntry: relative path, absolute path and file URL name the folder; a longer id does not'() {
    assert.ok(namesEntry(OLD_A, OLD_A))
    assert.ok(namesEntry(OLD_A + '/a.mp3', OLD_A))
    assert.ok(namesEntry('/var/mobile/Containers/Data/Application/X/Documents/' + OLD_A + '/a.mp3', OLD_A))
    assert.ok(namesEntry('file:///var/mobile/Documents/' + OLD_A + '/My%20Book.mp3', OLD_A))
    assert.ok(!namesEntry(OLD_A + 'x/a.mp3', OLD_A))
    assert.ok(!namesEntry('x' + OLD_A, OLD_A))
  },

  async 'no default.realm: nothing is offered and nothing is deleted'() {
    const t = setup({ entries: oldDisk().filter((e) => e.name !== REALM_ANCHOR) })
    const before = t.names()
    const c = await t.call('check', {})
    assert.strictEqual(c.offer, false)
    assert.deepStrictEqual(c.items, [])
    const r = await t.call('delete', { names: before })
    assert.deepStrictEqual(t.removals, [])
    assert.deepStrictEqual(t.names(), before)
    assert.deepStrictEqual(sorted(r.skipped), sorted(before))
  },

  async 'offers the Realm files and the old folders, with their total size'() {
    const t = setup()
    const c = await t.call('check', {})
    assert.strictEqual(c.offer, true)
    assert.strictEqual(c.downloadCount, 2)
    assert.strictEqual(c.totalBytes, 5000 + 1 + 0 + 20 + 300_000_000 + 2_000_000)
    assert.deepStrictEqual(sorted(c.items.map((i) => i.name)), sorted(oldDisk().map((e) => e.name)))
    assert.deepStrictEqual(c.items.filter((i) => i.kind === 'download').map((i) => i.name).sort(), sorted([OLD_A, OLD_B]))
  },

  async 'a current download beside old ones is kept (store item and queued download), the old ones go'() {
    const t = setup({
      entries: [...oldDisk(), folder(CURRENT, { newestMs: REALM_MS - 1 }), folder(QUEUED, { newestMs: REALM_MS - 1 })]
    })
    t.putRecord('localLibraryItems', 'local_' + CURRENT, currentItem(CURRENT))
    t.putRecord('downloadItems', 'dl-' + QUEUED, queuedDownload(QUEUED))
    const c = await t.call('check', {})
    const offered = c.items.map((i) => i.name)
    assert.ok(!offered.includes(CURRENT), 'the current download must not be offered')
    assert.ok(!offered.includes(QUEUED), 'the queued download must not be offered')
    assert.strictEqual(c.downloadCount, 2)
    const r = await t.call('delete', { names: offered })
    assert.ok(t.disk.has(CURRENT) && t.disk.has(QUEUED))
    assert.deepStrictEqual(t.names(), sorted([CURRENT, QUEUED]))
    assert.ok(!t.removals.includes(CURRENT) && !t.removals.includes(QUEUED))
    assert.strictEqual(r.complete, true)
    assert.strictEqual(r.freedBytes, c.totalBytes)
  },

  async 'a folder the store names only through an absolute file URL is kept'() {
    const t = setup()
    t.putRecord('localLibraryItems', 'x', { id: 'x', localFiles: [{ contentUrl: 'file:///private/var/Documents/' + OLD_B + '/a%20b.mp3' }] })
    const c = await t.call('check', {})
    assert.ok(!c.items.some((i) => i.name === OLD_B))
  },

  async 'a folder with anything newer than default.realm is kept (written after the move)'() {
    const t = setup({ entries: [...oldDisk(), folder('0a1b2c3d-0000-4000-8000-0000000000ee', { newestMs: REALM_MS + 1 })] })
    const c = await t.call('check', {})
    assert.ok(!c.items.some((i) => i.name.endsWith('ee')))
    await t.call('delete', { names: [...c.items.map((i) => i.name), '0a1b2c3d-0000-4000-8000-0000000000ee'] })
    assert.deepStrictEqual(t.names(), ['0a1b2c3d-0000-4000-8000-0000000000ee'])
  },

  async 'unattributable entries are kept: other names, not excluded from backup, links, special files, plain files'() {
    const keep = [
      folder('Inbox'),
      file('rewind-test.flag'),
      folder('0a1b2c3d-0000-4000-8000-000000000001', { excludedFromBackup: false }),
      folder('0a1b2c3d-0000-4000-8000-000000000002', { links: 1 }),
      folder('0a1b2c3d-0000-4000-8000-000000000003', { others: 1 }),
      { ...folder('0a1b2c3d-0000-4000-8000-000000000004'), type: 'link' },
      file('0a1b2c3d-0000-4000-8000-000000000005', { newestMs: 1 }),
      folder('0a1b2c3d-0000-4000-8000-000000000006', { newestMs: undefined })
    ]
    const t = setup({ entries: [...oldDisk(), ...keep] })
    const c = await t.call('check', {})
    for (const k of keep) assert.ok(!c.items.some((i) => i.name === k.name), k.name + ' must not be offered')
    // Even when native is asked with every name, only the offered ones are removed
    await t.call('delete', { names: t.names() })
    assert.deepStrictEqual(t.names(), sorted(keep.map((k) => k.name)))
  },

  async 'a Realm management folder with a link inside is kept, and so is the anchor'() {
    const entries = oldDisk().map((e) => (e.name === 'default.realm.management' ? { ...e, links: 1 } : e))
    const plan = planOldData({ entries, records: [] })
    assert.ok(!plan.items.some((i) => i.name === 'default.realm.management'))
    assert.ok(plan.items.some((i) => i.name === REALM_ANCHOR))
  },

  async 'declining deletes nothing; the startup check then stays quiet, Settings can ask again'() {
    const t = setup()
    const before = t.names()
    const c = await t.call('check', {})
    assert.strictEqual(c.offer, true)
    assert.deepStrictEqual(await t.call('decline', {}), { declined: true })
    assert.deepStrictEqual(t.removals, [])
    assert.deepStrictEqual(t.names(), before)
    assert.strictEqual(t.state().declinedAt, 5000)
    const again = await t.call('check', {})
    assert.strictEqual(again.offer, false)
    assert.strictEqual(again.declined, true)
    const settings = await t.call('check', { fromSettings: true })
    assert.strictEqual(settings.offer, true)
    assert.strictEqual(settings.items.length, before.length)
  },

  async 'order: download folders first, default.realm last'() {
    const t = setup()
    const c = await t.call('check', {})
    await t.call('delete', { names: c.items.map((i) => i.name) })
    const last = t.removals[t.removals.length - 1]
    assert.strictEqual(last, REALM_ANCHOR)
    const firstRealm = t.removals.findIndex((n) => n.startsWith('default.realm'))
    assert.ok(t.removals.slice(0, firstRealm).every((n) => n === OLD_A || n === OLD_B))
    assert.strictEqual(firstRealm, 2)
    assert.deepStrictEqual(deletionOrder([{ name: REALM_ANCHOR, kind: 'realm' }, { name: 'x', kind: 'download' }, { name: 'default.realm.lock', kind: 'realm' }]).map((i) => i.name), ['x', 'default.realm.lock', REALM_ANCHOR])
  },

  async 'partial failure: a folder that cannot be removed keeps the Realm files; the next run offers the rest, then nothing (idempotent)'() {
    const t = setup({ failRemove: [OLD_A] })
    const c = await t.call('check', {})
    const r = await t.call('delete', { names: c.items.map((i) => i.name) })
    assert.deepStrictEqual(r.failed.map((f) => f.name), [OLD_A])
    assert.deepStrictEqual(r.removed, [OLD_B])
    assert.strictEqual(r.complete, false)
    assert.strictEqual(r.freedBytes, 2_000_000)
    assert.ok(t.disk.has(REALM_ANCHOR) && t.disk.has('default.realm.lock'), 'the Realm files stay while an old folder is left')
    assert.strictEqual(t.state().partialAt, 5000)
    // Next launch: not declined, so it is offered again; this time the removal works
    t.setFail([])
    const c2 = await t.call('check', {})
    assert.strictEqual(c2.offer, true)
    assert.strictEqual(c2.downloadCount, 1)
    const r2 = await t.call('delete', { names: c2.items.map((i) => i.name) })
    assert.strictEqual(r2.complete, true)
    assert.deepStrictEqual(t.names(), [])
    assert.ok(t.state().doneAt)
    // And again: nothing is left, nothing is offered, nothing is removed
    const n = t.removals.length
    const c3 = await t.call('check', {})
    assert.strictEqual(c3.offer, false)
    await t.call('delete', { names: c2.items.map((i) => i.name) })
    assert.strictEqual(t.removals.length, n)
  },

  async 'a failed Realm side file still leaves default.realm (the anchor) for the next run'() {
    const t = setup({ failRemove: ['default.realm.lock'] })
    const c = await t.call('check', {})
    const r = await t.call('delete', { names: c.items.map((i) => i.name) })
    assert.deepStrictEqual(r.failed.map((f) => f.name), ['default.realm.lock'])
    assert.ok(!t.disk.has(OLD_A) && !t.disk.has(OLD_B))
    assert.ok(t.disk.has(REALM_ANCHOR), 'default.realm stays when a side file failed')
    assert.ok(r.skipped.includes(REALM_ANCHOR))
    assert.strictEqual(r.complete, false)
    t.setFail([])
    const c2 = await t.call('check', {})
    assert.deepStrictEqual(sorted(c2.items.map((i) => i.name)), sorted([REALM_ANCHOR, 'default.realm.lock']))
    assert.strictEqual(c2.downloadCount, 0)
    assert.strictEqual((await t.call('delete', { names: c2.items.map((i) => i.name) })).complete, true)
    assert.deepStrictEqual(t.names(), [])
  },

  async 'only names the user was shown are deleted; a new old folder keeps the anchor'() {
    const t = setup()
    const c = await t.call('check', {})
    // After the prompt was shown, another old-looking folder appears on disk
    t.disk.set('0a1b2c3d-0000-4000-8000-0000000000ff', folder('0a1b2c3d-0000-4000-8000-0000000000ff'))
    const r = await t.call('delete', { names: c.items.map((i) => i.name) })
    assert.ok(t.disk.has('0a1b2c3d-0000-4000-8000-0000000000ff'))
    assert.ok(t.disk.has(REALM_ANCHOR), 'the anchor stays so the unshown folder can be offered later')
    assert.ok(!t.disk.has(OLD_A) && !t.disk.has(OLD_B))
    assert.ok(r.skipped.includes(REALM_ANCHOR))
    assert.strictEqual(r.complete, false)
  },

  async 'deletion re-checks the store: a folder downloaded again after the prompt is skipped'() {
    const t = setup()
    const c = await t.call('check', {})
    t.putRecord('localLibraryItems', 'local_' + OLD_A, currentItem(OLD_A))
    const r = await t.call('delete', { names: c.items.map((i) => i.name) })
    assert.ok(t.disk.has(OLD_A))
    assert.ok(r.skipped.includes(OLD_A))
    assert.ok(!t.removals.includes(OLD_A))
  },

  async 'a store record that does not parse: nothing offered, delete removes nothing'() {
    const t = setup()
    t.putRecord('downloadItems', 'bad', '{not json')
    const before = t.names()
    const c = await t.call('check', {})
    assert.strictEqual(c.offer, false)
    await assert.rejects(() => t.call('delete', { names: before }))
    assert.deepStrictEqual(t.removals, [])
    assert.deepStrictEqual(t.names(), before)
  },

  async 'no listing (Android, or a native error): nothing offered'() {
    const t = setup({ listFails: true })
    const c = await t.call('check', {})
    assert.strictEqual(c.offer, false)
    await assert.rejects(() => t.call('delete', { names: [REALM_ANCHOR] }))
    assert.deepStrictEqual(t.removals, [])
  },

  async 'delete with no names removes nothing'() {
    const t = setup()
    const before = t.names()
    await t.call('delete', {})
    assert.deepStrictEqual(t.removals, [])
    assert.deepStrictEqual(t.names(), before)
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
