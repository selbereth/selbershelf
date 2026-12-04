import assert from 'assert'
import { ebookPlaceModule, newerPlace } from './modules/ebookPlace'

// The reader's place of an ebook: the device's copy (localMediaProgress) and the server's (the screen reports the server's place it
// has). Fakes: the db's store and write queue, the server progress module and a recording bus for served calls.
function setup({ rows = {} } = {}) {
  const clock = { t: 1_000_000 }
  const served = new Map()
  const localWrites = []
  const serverWrites = []
  const bridge = { serve: (connector, method, fn) => served.set(connector + '/' + method, fn), call: async () => undefined, on: () => {} }
  const db = {
    serial: (fn) => fn(),
    store: { get: async (collection, id) => (collection === 'localMediaProgress' ? rows[id] : undefined) },
    methods: {
      updateLocalEbookProgress: async (a) => {
        localWrites.push(a)
        return { localMediaProgress: a }
      }
    }
  }
  const progress = {
    updateMedia: async (a) => {
      serverWrites.push(a)
      return {}
    }
  }
  ebookPlaceModule(bridge, { db, progress, now: () => clock.t, log: () => {} })
  const call = (method, args) => served.get('core/' + method)(args)
  return { clock, call, localWrites, serverWrites }
}

const LOCAL = { id: 'local-1', lastUpdate: 100, ebookLocation: 'epubcfi(/6/2)', ebookProgress: 0.1 }
const SERVER_NEWER = { ebookLocation: 'epubcfi(/6/20)', ebookProgress: 0.6, lastUpdate: 200 }

const tests = {
  async 'opening starts at the server place when it is newer than the device copy (read aloud or another device moved it on)'() {
    const t = setup({ rows: { 'local-1': LOCAL } })
    const place = await t.call('ebook.openPlace', { localLibraryItemId: 'local-1', serverLibraryItemId: 'srv-1', server: SERVER_NEWER })
    assert.strictEqual(place.ebookLocation, 'epubcfi(/6/20)')
    assert.strictEqual(place.source, 'server')
  },

  async 'opening starts at the device copy when it is the newer one'() {
    const t = setup({ rows: { 'local-1': { ...LOCAL, lastUpdate: 300 } } })
    const place = await t.call('ebook.openPlace', { localLibraryItemId: 'local-1', serverLibraryItemId: 'srv-1', server: SERVER_NEWER })
    assert.strictEqual(place.ebookLocation, 'epubcfi(/6/2)')
    assert.strictEqual(place.source, 'local')
  },

  async 'a tie keeps the device copy, and a server place with no lastUpdate cannot win'() {
    const tie = setup({ rows: { 'local-1': { ...LOCAL, lastUpdate: 200 } } })
    assert.strictEqual((await tie.call('ebook.openPlace', { localLibraryItemId: 'local-1', server: SERVER_NEWER })).source, 'local')
    const noTime = setup({ rows: { 'local-1': LOCAL } })
    const place = await noTime.call('ebook.openPlace', { localLibraryItemId: 'local-1', server: { ebookLocation: 'epubcfi(/6/30)' } })
    assert.strictEqual(place.ebookLocation, 'epubcfi(/6/2)')
  },

  async 'with no device copy the server place is used, and with neither there is no place'() {
    const t = setup()
    assert.strictEqual((await t.call('ebook.openPlace', { localLibraryItemId: 'local-1', server: SERVER_NEWER })).ebookLocation, 'epubcfi(/6/20)')
    assert.strictEqual(await t.call('ebook.openPlace', { localLibraryItemId: 'local-2', server: null }), null)
  },

  async 'a page turn writes the device copy and the server, with the time of the turn'() {
    const t = setup({ rows: { 'local-1': LOCAL } })
    t.clock.t = 5000
    await t.call('ebook.pageTurn', { localLibraryItemId: 'local-1', serverLibraryItemId: 'srv-1', ebookLocation: 'epubcfi(/6/4)', ebookProgress: 0.2 })
    assert.strictEqual(t.localWrites.length, 1)
    assert.strictEqual(t.localWrites[0].ebookLocation, 'epubcfi(/6/4)')
    assert.strictEqual(t.serverWrites.length, 1)
    assert.strictEqual(t.serverWrites[0].libraryItemId, 'srv-1')
    assert.strictEqual(t.serverWrites[0].updatePayload.ebookLocation, 'epubcfi(/6/4)')
    assert.strictEqual(t.serverWrites[0].updatePayload.lastUpdate, 5000)
  },

  async 'a page turn backwards is written too'() {
    const t = setup({ rows: { 'local-1': { ...LOCAL, lastUpdate: 4000, ebookLocation: 'epubcfi(/6/20)', ebookProgress: 0.6 } } })
    t.clock.t = 5000
    await t.call('ebook.pageTurn', { localLibraryItemId: 'local-1', serverLibraryItemId: 'srv-1', ebookLocation: 'epubcfi(/6/18)' })
    assert.strictEqual(t.localWrites[0].ebookLocation, 'epubcfi(/6/18)')
    assert.strictEqual(t.serverWrites[0].updatePayload.ebookLocation, 'epubcfi(/6/18)')
  },

  async 'a page turn with no percentage keeps the saved one (0 is never written over it)'() {
    const t = setup({ rows: { 'local-1': LOCAL } })
    await t.call('ebook.pageTurn', { localLibraryItemId: 'local-1', serverLibraryItemId: 'srv-1', ebookLocation: 'epubcfi(/6/4)' })
    assert.strictEqual(t.localWrites[0].ebookProgress, 0.1)
    assert.ok(!('ebookProgress' in t.serverWrites[0].updatePayload))
  },

  async 'newerPlace: the one with the larger lastUpdate, a tie keeps the first'() {
    assert.strictEqual(newerPlace({ lastUpdate: 1, ebookLocation: 'epubcfi(a)' }, { lastUpdate: 2, ebookLocation: 'epubcfi(b)' }).ebookLocation, 'epubcfi(b)')
    assert.strictEqual(newerPlace({ lastUpdate: 2, ebookLocation: 'epubcfi(a)' }, { lastUpdate: 2, ebookLocation: 'epubcfi(b)' }).ebookLocation, 'epubcfi(a)')
  }
}

let failed = 0
for (const [name, fn] of Object.entries(tests)) {
  try {
    await fn()
    console.log('ok   ' + name)
  } catch (e) {
    failed++
    console.log('FAIL ' + name + '\n     ' + (e && e.message))
  }
}
console.log(failed ? `${failed} failed` : 'all passed')
if (failed) process.exitCode = 1
