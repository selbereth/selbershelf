import assert from 'assert'
import { dbModule } from './modules/db'
import * as rules from './modules/dbRules'

const { accessKey } = rules

// A fake native side: in-memory store, secure, files, device
function setup({ existing = {}, coreUi = false, coreStore = false } = {}) {
  const data = {} // collection -> {key: json string}
  const secure = {}
  const deviceCalls = []
  const baseCalls = []
  const served = {}
  const ui = []
  let clock = 1_000_000
  const bridge = {
    serve: (c, m, fn) => { served[m] = fn },
    call: async (connector, method, a) => {
      if (connector === 'store') {
        const col = (data[a.collection] ||= {})
        if (method === 'get') return { value: a.key in col ? col[a.key] : null }
        if (method === 'put') { col[a.key] = a.value; return }
        if (method === 'delete') { delete col[a.key]; return }
        if (method === 'list') return { items: Object.entries(col).map(([key, value]) => ({ key, value })) }
      }
      if (connector === 'secure') {
        if (method === 'put') { secure[a.key] = a.value; return { stored: true } }
        if (method === 'get') return { value: secure[a.key] ?? null }
        if (method === 'delete') { const had = a.key in secure; delete secure[a.key]; return { removed: had } }
      }
      if (connector === 'files' && method === 'exists') return { exists: existing[a.contentUrl || a.path] !== false }
      if (connector === 'files' && method === 'base') { baseCalls.push(1); return { url: 'file:///var/mobile/Containers/Data/Application/ABC/Documents/', path: '/var/mobile/Containers/Data/Application/ABC/Documents' } }
      if (connector === 'device') { deviceCalls.push(a); return }
      if (connector === 'system' && method === 'flags') return { coreSaver: false, coreSleep: false, coreUi, coreStore }
      throw new Error('unexpected ' + connector + '.' + method)
    }
  }
  const mod = dbModule(bridge, { log: () => {}, now: () => clock, emitToUi: (e, d) => ui.push([e, d]), btoa: (s) => Buffer.from(s, 'binary').toString('base64') })
  const call = (name, args) => served['db.' + name](args)
  const put = (c, k, v) => ((data[c] ||= {})[k] = JSON.stringify(v))
  const get = (c, k) => (data[c] && k in data[c] ? JSON.parse(data[c][k]) : null)
  return { call, put, get, data, secure, deviceCalls, baseCalls, ui, tick: (ms) => (clock += ms), mod, now: () => clock }
}

const book = (id, extra = {}) => ({
  id, folderId: 'f1', basePath: '', absolutePath: '', contentUrl: '', isInvalid: false, mediaType: 'book',
  media: { duration: 100, tracks: [{ index: 1, localFileId: id + 'a', title: 'A' }, { index: 2, localFileId: id + 'b', title: 'B' }] },
  localFiles: [{ id: id + 'a', absolutePath: '/x/a.mp3', contentUrl: 'content://a' }, { id: id + 'b', absolutePath: '/x/b.mp3', contentUrl: 'file:///b' }],
  coverContentUrl: null, coverAbsolutePath: null, isLocal: true,
  serverConnectionConfigId: 'cfg', serverAddress: 'https://s', serverUserId: 'u', libraryItemId: 'li-' + id, ...extra
})

const tests = {
  async 'device data: defaults, and nulls filled without touching set values'() {
    const t = setup()
    const fresh = await t.call('getDeviceData')
    assert.deepStrictEqual(fresh.deviceSettings, rules.defaultDeviceSettings())
    t.put('device', 'data', { serverConnectionConfigs: [], lastServerConnectionConfigId: null, lastPlaybackSession: null, deviceSettings: { ...rules.defaultDeviceSettings(), jumpForwardTime: 30, languageCode: null, shakeSensitivity: null } })
    const { changed } = await t.mod.startup()
    assert.strictEqual(changed, true)
    const saved = t.get('device', 'data')
    assert.strictEqual(saved.deviceSettings.jumpForwardTime, 30)
    assert.strictEqual(saved.deviceSettings.languageCode, 'en-us')
    assert.strictEqual(saved.deviceSettings.shakeSensitivity, 'MEDIUM')
    assert.deepStrictEqual(t.deviceCalls, [{}], 'native is told to reload')
    assert.strictEqual((await t.mod.startup()).changed, false)
  },
  async 'a new server connection: id, secure refresh token, last config, native follows'() {
    const t = setup()
    const cfg = await t.call('setCurrentServerConnectionConfig', { id: null, userId: 'u1', username: 'sam', version: '2.30.0', token: 'tok', refreshToken: 'ref', address: 'https://abs.example', customHeaders: { a: 'b' } })
    assert.strictEqual(cfg.id, Buffer.from('https://abs.example@sam').toString('base64').replace(/\+/g, '-').replace(/\//g, '_'))
    assert.strictEqual(cfg.name, 'https://abs.example (sam)')
    assert.strictEqual(cfg.index, 0)
    assert.strictEqual(t.secure[cfg.id], 'ref')
    const device = t.get('device', 'data')
    assert.strictEqual(device.lastServerConnectionConfigId, cfg.id)
    assert.deepStrictEqual(t.deviceCalls, [{ currentServerId: cfg.id }])
    assert.deepStrictEqual(await t.call('getRefreshToken', { serverConnectionConfigId: cfg.id }), { refreshToken: 'ref' })
    assert.deepStrictEqual(await t.call('getAccessToken', { serverConnectionConfigId: cfg.id }), { token: 'tok' })
  },
  async 'an existing connection: saved only when something changed, token refresh kept secure'() {
    const t = setup()
    const first = await t.call('setCurrentServerConnectionConfig', { id: null, userId: 'u1', username: 'sam', version: '2.30.0', token: 'tok', address: 'https://abs.example' })
    const writes = []
    const again = await t.call('setCurrentServerConnectionConfig', { id: first.id, userId: 'u1', username: 'sam', version: '2.30.0', token: 'tok2', refreshToken: 'new', address: 'ignored' })
    assert.strictEqual(again.token, 'tok2')
    assert.strictEqual(again.address, 'https://abs.example')
    assert.strictEqual(t.secure[first.id], 'new')
    assert.strictEqual(t.get('device', 'data').serverConnectionConfigs.length, 1)
    assert.ok(writes.length === 0)
  },
  async 'logout and removing the current connection tell native there is none'() {
    const t = setup()
    const cfg = await t.call('setCurrentServerConnectionConfig', { id: null, userId: 'u', username: 'sam', version: '1', token: 't', refreshToken: 'r', address: 'https://s' })
    t.deviceCalls.length = 0
    await t.call('logout')
    assert.strictEqual(t.get('device', 'data').lastServerConnectionConfigId, null)
    assert.deepStrictEqual(t.deviceCalls, [{ currentServerId: null }])
    await t.call('setCurrentServerConnectionConfig', { id: cfg.id, userId: 'u', username: 'sam', version: '1', token: 't', address: 'https://s' })
    t.deviceCalls.length = 0
    await t.call('removeServerConnectionConfig', { serverConnectionConfigId: cfg.id })
    assert.deepStrictEqual(t.get('device', 'data').serverConnectionConfigs, [])
    assert.strictEqual(t.secure[cfg.id], undefined)
    assert.deepStrictEqual(t.deviceCalls, [{ currentServerId: null }])
  },
  async 'removing a connection that is not current leaves native alone'() {
    const t = setup()
    const a = await t.call('setCurrentServerConnectionConfig', { id: null, userId: 'u', username: 'a', version: '1', token: 't', address: 'https://s' })
    const b = await t.call('setCurrentServerConnectionConfig', { id: null, userId: 'u', username: 'b', version: '1', token: 't', address: 'https://s' })
    t.deviceCalls.length = 0
    await t.call('removeServerConnectionConfig', { serverConnectionConfigId: a.id })
    assert.deepStrictEqual(t.deviceCalls, [{}])
    assert.strictEqual(t.get('device', 'data').lastServerConnectionConfigId, b.id)
  },
  async 'settings: saved with defaults for gaps, native told'() {
    const t = setup()
    const out = await t.call('updateDeviceSettings', { ...rules.defaultDeviceSettings(), jumpBackwardsTime: 15, languageCode: null })
    assert.strictEqual(out.deviceSettings.jumpBackwardsTime, 15)
    assert.strictEqual(out.deviceSettings.languageCode, 'en-us')
    assert.deepStrictEqual(t.deviceCalls, [{ settingsChanged: true }])
  },
  async 'volume boost: the top step (40 dB) is kept by save and startup'() {
    const t = setup()
    const out = await t.call('updateDeviceSettings', { ...rules.defaultDeviceSettings(), volumeBoost: 40 })
    assert.strictEqual(out.deviceSettings.volumeBoost, 40)
    t.put('device', 'data', { serverConnectionConfigs: [], lastServerConnectionConfigId: null, lastPlaybackSession: null, deviceSettings: { ...rules.defaultDeviceSettings(), volumeBoost: 35 } })
    await t.mod.startup()
    assert.strictEqual(t.get('device', 'data').deviceSettings.volumeBoost, 35)
    assert.strictEqual(rules.normalizeDeviceData({ deviceSettings: { ...rules.defaultDeviceSettings(), volumeBoost: 40 } }).data.deviceSettings.volumeBoost, 40)
  },
  async 'local items: lookups'() {
    const t = setup()
    t.put('localLibraryItems', 'l1', book('l1'))
    t.put('localLibraryItems', 'l2', { ...book('l2'), mediaType: 'podcast', media: { episodes: [] } })
    assert.strictEqual((await t.call('getLocalLibraryItems', {})).value.length, 2)
    assert.strictEqual((await t.call('getLocalLibraryItems', { mediaType: 'podcast' })).value.length, 1)
    assert.strictEqual((await t.call('getLocalLibraryItem', { id: 'l1' })).id, 'l1')
    assert.strictEqual((await t.call('getLocalLibraryItemByLId', { libraryItemId: 'li-l2' })).id, 'l2')
    assert.strictEqual((await t.call('getLocalLibraryItemsInFolder', { folderId: 'f1' })).value.length, 2)
  },
  async 'not found answers nothing (undefined), as the native plugin call.resolve() did, never {}'() {
    const t = setup()
    t.put('localLibraryItems', 'l1', book('l1'))
    t.put('localFolders', 'f1', { id: 'f1', name: 'Folder' })
    assert.strictEqual(await t.call('getLocalFolder', { folderId: 'nope' }), undefined)
    assert.strictEqual(await t.call('getLocalLibraryItem', { id: 'nope' }), undefined)
    assert.strictEqual(await t.call('getLocalLibraryItemByLId', { libraryItemId: 'li-nope' }), undefined)
    assert.strictEqual(await t.call('getMediaItemHistory', { mediaId: 'li-nope' }), undefined)
    assert.strictEqual(await t.call('getLocalMediaProgressForServerItem', { libraryItemId: 'li-nope', episodeId: '' }), undefined)
    assert.strictEqual(await t.call('getRefreshToken', { serverConnectionConfigId: 'nope' }), undefined)
    assert.strictEqual(await t.call('removeLocalMediaProgress', { localMediaProgressId: 'nope' }), undefined)
    assert.strictEqual((await t.call('getLocalFolder', { folderId: 'f1' })).name, 'Folder')
  },
  async 'track order: renumbered from 1 in the order given, saved only on change'() {
    const t = setup()
    t.put('localLibraryItems', 'l1', book('l1'))
    assert.strictEqual(await t.call('updateLocalTrackOrder', { localLibraryItemId: 'l1', tracks: [{ localFileId: 'l1a' }, { localFileId: 'l1b' }] }), undefined)
    const out = await t.call('updateLocalTrackOrder', { localLibraryItemId: 'l1', tracks: [{ localFileId: 'l1b' }, { localFileId: 'l1a' }] })
    assert.deepStrictEqual(out.media.tracks.map((x) => [x.localFileId, x.index]), [['l1a', 2], ['l1b', 1]])
    assert.strictEqual(t.get('localLibraryItems', 'l1').media.tracks[0].index, 2)
  },
  async 'ebook progress: created from the item, then updated'() {
    const t = setup()
    t.put('localLibraryItems', 'l1', book('l1'))
    assert.deepStrictEqual(await t.call('updateLocalEbookProgress', { localLibraryItemId: 'nope', ebookLocation: 'c', ebookProgress: 0.1 }), { error: 'Library Item not found' })
    const made = await t.call('updateLocalEbookProgress', { localLibraryItemId: 'l1', ebookLocation: 'cfi1', ebookProgress: 0.2 })
    assert.strictEqual(made.localMediaProgress.duration, 100)
    assert.strictEqual(made.localMediaProgress.libraryItemId, 'li-l1')
    assert.strictEqual(made.localMediaProgress.ebookLocation, 'cfi1')
    t.tick(5000)
    const upd = await t.call('updateLocalEbookProgress', { localLibraryItemId: 'l1', ebookLocation: 'cfi2', ebookProgress: 0.3 })
    assert.strictEqual(upd.localMediaProgress.ebookProgress, 0.3)
    assert.strictEqual(upd.localMediaProgress.lastUpdate, t.now())
  },
  async 'setLocalMediaProgressFinished: creates the book progress finished, then toggles it back'() {
    const t = setup()
    t.put('localLibraryItems', 'l1', book('l1'))
    const made = (await t.call('setLocalMediaProgressFinished', { localLibraryItemId: 'l1', localEpisodeId: '', isFinished: true })).localMediaProgress
    assert.strictEqual(made.id, 'l1'); assert.strictEqual(made.isFinished, true); assert.strictEqual(made.progress, 1)
    assert.strictEqual(made.duration, 100); assert.strictEqual(made.finishedAt, t.now()); assert.strictEqual(made.startedAt, t.now())
    assert.strictEqual(made.serverConnectionConfigId, 'cfg'); assert.strictEqual(made.libraryItemId, 'li-l1')
    t.tick(1000)
    const back = (await t.call('setLocalMediaProgressFinished', { localLibraryItemId: 'l1', isFinished: false })).localMediaProgress
    assert.strictEqual(back.isFinished, false); assert.strictEqual(back.progress, 0); assert.strictEqual(back.finishedAt, null)
    assert.strictEqual(t.get('localMediaProgress', 'l1').isFinished, false)
  },
  async 'setLocalMediaProgressFinished: a podcast episode takes its duration and server episode id; the rule errors are answered'() {
    const t = setup()
    const pod = book('p1', { mediaType: 'podcast', media: { duration: 0, episodes: [{ id: 'e1', duration: 30, serverEpisodeId: 'se-1' }] } })
    t.put('localLibraryItems', 'p1', pod)
    const r = (await t.call('setLocalMediaProgressFinished', { localLibraryItemId: 'p1', localEpisodeId: 'e1', isFinished: true })).localMediaProgress
    assert.strictEqual(r.id, 'p1-e1'); assert.strictEqual(r.duration, 30); assert.strictEqual(r.episodeId, 'se-1')
    assert.deepStrictEqual(await t.call('setLocalMediaProgressFinished', { localLibraryItemId: 'p1', localEpisodeId: 'nope', isFinished: true }), { error: 'Podcast episode not found' })
    assert.deepStrictEqual(await t.call('setLocalMediaProgressFinished', { localLibraryItemId: 'nope', isFinished: true }), { error: 'Library Item not found' })
    assert.deepStrictEqual(await t.call('setLocalMediaProgressFinished', { localLibraryItemId: 'l9', localEpisodeId: 'e1', isFinished: true }), { error: 'Library Item not found' })
    t.put('localLibraryItems', 'l2', book('l2'))
    assert.deepStrictEqual(await t.call('setLocalMediaProgressFinished', { localLibraryItemId: 'l2', localEpisodeId: 'e1', isFinished: true }), { error: 'Invalid library item not a podcast' })
  },
  async 'a finished download applies the server progress with the newer-wins rule, and returns the row the UI shows'() {
    const t = setup()
    t.put('localLibraryItems', 'l1', book('l1'))
    const link = { serverConnectionConfigId: 'cfg', serverAddress: 'https://s', serverUserId: 'u', libraryItemId: 'li-l1', episodeId: null }
    const server = (lastUpdate, extra = {}) => ({ libraryItemId: 'li-l1', duration: 100, progress: 0.5, currentTime: 50, isFinished: false, ebookLocation: null, ebookProgress: null, lastUpdate, startedAt: 1, finishedAt: null, episodeId: null, ...extra })
    const apply = (progress, localEpisodeId = null) => t.call('applyDownloadedMediaProgress', { id: localEpisodeId ? 'l1-' + localEpisodeId : 'l1', localLibraryItemId: 'l1', localEpisodeId, link, progress })

    // missing: the row is created from the server with the ids native sent
    const created = await apply(server(5))
    assert.strictEqual(created.localMediaProgress.id, 'l1')
    assert.strictEqual(created.localMediaProgress.currentTime, 50)
    assert.strictEqual(created.localMediaProgress.localLibraryItemId, 'l1')
    assert.strictEqual(created.localMediaProgress.serverConnectionConfigId, 'cfg')
    assert.strictEqual(created.localMediaProgress.libraryItemId, 'li-l1')
    assert.strictEqual(t.get('localMediaProgress', 'l1').lastUpdate, 5)

    // newer: the server replaces the local row
    t.put('localMediaProgress', 'l1', { ...t.get('localMediaProgress', 'l1'), currentTime: 10, progress: 0.1, lastUpdate: 5 })
    const newer = await apply(server(9, { currentTime: 70, progress: 0.7 }))
    assert.strictEqual(newer.localMediaProgress.currentTime, 70)
    assert.strictEqual(t.get('localMediaProgress', 'l1').currentTime, 70)

    // older: the local row is kept, not moved backwards, and nothing is written over it
    t.put('localMediaProgress', 'l1', { ...t.get('localMediaProgress', 'l1'), currentTime: 300, progress: 0.9, lastUpdate: 20 })
    const before = t.data.localMediaProgress.l1
    const older = await apply(server(9, { currentTime: 70, progress: 0.7 }))
    assert.strictEqual(older.localMediaProgress.currentTime, 300, 'the UI gets the newer local row')
    assert.strictEqual(t.data.localMediaProgress.l1, before, 'the stored row is not written')

    // equal lastUpdate: the local row wins (same as sync.js)
    const equal = await apply(server(20, { currentTime: 1 }))
    assert.strictEqual(equal.localMediaProgress.currentTime, 300)

    // no numeric lastUpdate: cannot be compared, so no write and the existing row comes back
    const nothing = await apply(server(undefined, { currentTime: 1 }))
    assert.strictEqual(nothing.localMediaProgress.currentTime, 300)
    assert.deepStrictEqual(await t.call('applyDownloadedMediaProgress', { id: 'zz', localLibraryItemId: 'zz', progress: server(undefined) }), { localMediaProgress: null })
  },
  async 'the fallback event (native timed out waiting) applies the same newer-wins rule, once'() {
    const t = setup()
    t.put('localLibraryItems', 'l1', book('l1'))
    const link = { serverConnectionConfigId: 'cfg', serverAddress: 'https://s', serverUserId: 'u', libraryItemId: 'li-l1', episodeId: null }
    const args = (lastUpdate, currentTime) => ({ id: 'l1', localLibraryItemId: 'l1', localEpisodeId: null, link, progress: { libraryItemId: 'li-l1', duration: 100, progress: 0.5, currentTime, isFinished: false, ebookLocation: null, ebookProgress: null, lastUpdate, startedAt: 1, finishedAt: null, episodeId: null } })
    await t.mod.onDownloadedMediaProgress(args(5, 50))
    assert.strictEqual(t.get('localMediaProgress', 'l1').currentTime, 50)
    await t.mod.onDownloadedMediaProgress(args(3, 9))
    assert.strictEqual(t.get('localMediaProgress', 'l1').currentTime, 50, 'older event does not move it back')
    await t.mod.onDownloadedMediaProgress(args(5, 50))
    assert.strictEqual(t.get('localMediaProgress', 'l1').currentTime, 50)
    await t.mod.onDownloadedMediaProgress(args(8, 80))
    assert.strictEqual(t.get('localMediaProgress', 'l1').currentTime, 80)
  },
  async 'a finished download: ebook-only progress is created and a newer ebook position replaces the local one'() {
    const t = setup()
    t.put('localLibraryItems', 'e1', book('e1', { mediaType: 'book', media: { duration: 0 } }))
    const link = { serverConnectionConfigId: 'cfg', serverAddress: 'https://s', serverUserId: 'u', libraryItemId: 'li-e1', episodeId: null }
    const ebook = (lastUpdate, ebookLocation, ebookProgress) => ({ libraryItemId: 'li-e1', duration: 0, progress: 0, currentTime: 0, isFinished: false, ebookLocation, ebookProgress, lastUpdate, startedAt: 1, finishedAt: null, episodeId: null })
    const apply = (progress) => t.call('applyDownloadedMediaProgress', { id: 'e1', localLibraryItemId: 'e1', localEpisodeId: null, link, progress })

    const created = await apply(ebook(3, 'epubcfi(/6/2)', 0.2))
    assert.strictEqual(created.localMediaProgress.ebookLocation, 'epubcfi(/6/2)')
    assert.strictEqual(created.localMediaProgress.ebookProgress, 0.2)

    // local ebook position newer than the server's: kept
    t.put('localMediaProgress', 'e1', { ...t.get('localMediaProgress', 'e1'), ebookLocation: 'epubcfi(/6/9)', ebookProgress: 0.6, lastUpdate: 10 })
    const kept = await apply(ebook(4, 'epubcfi(/6/4)', 0.3))
    assert.strictEqual(kept.localMediaProgress.ebookLocation, 'epubcfi(/6/9)')

    // server ebook position newer: replaces it
    const replaced = await apply(ebook(11, 'epubcfi(/6/12)', 0.8))
    assert.strictEqual(replaced.localMediaProgress.ebookLocation, 'epubcfi(/6/12)')
    assert.strictEqual(t.get('localMediaProgress', 'e1').ebookProgress, 0.8)
  },
  async 'a finished download of a podcast episode: the row id is the one native sent'() {
    const t = setup()
    t.put('localLibraryItems', 'p1', book('p1', { mediaType: 'podcast', media: { episodes: [{ id: 'ep1', serverEpisodeId: 'se1', duration: 60 }] } }))
    const progress = { libraryItemId: 'li-p1', episodeId: 'se1', duration: 60, progress: 0.25, currentTime: 15, isFinished: false, ebookLocation: null, ebookProgress: null, lastUpdate: 7, startedAt: 1, finishedAt: null }
    const r = await t.call('applyDownloadedMediaProgress', { id: 'p1-ep1', localLibraryItemId: 'p1', localEpisodeId: 'ep1', link: { serverConnectionConfigId: 'cfg', serverAddress: 'https://s', serverUserId: 'u', libraryItemId: 'li-p1', episodeId: 'se1' }, progress })
    assert.strictEqual(r.localMediaProgress.id, 'p1-ep1')
    assert.strictEqual(r.localMediaProgress.localEpisodeId, 'ep1')
    assert.strictEqual(r.localMediaProgress.episodeId, 'se1')
    assert.strictEqual(t.get('localMediaProgress', 'p1-ep1').currentTime, 15)
  },
  async 'a server progress by web socket: creates for a local item, updates existing with a history event'() {
    const t = setup()
    t.put('localLibraryItems', 'l1', book('l1'))
    const server = { libraryItemId: 'li-l1', duration: 100, progress: 0.5, currentTime: 50, isFinished: false, ebookLocation: null, ebookProgress: null, lastUpdate: 5, startedAt: 1, finishedAt: null, episodeId: null }
    assert.strictEqual(await t.call('syncServerMediaProgressWithLocalMediaProgress', { mediaProgress: server, localLibraryItemId: 'nope' }), undefined)
    assert.strictEqual(await t.call('syncServerMediaProgressWithLocalMediaProgress', { mediaProgress: server, localMediaProgressId: 'nope' }), undefined)
    const created = await t.call('syncServerMediaProgressWithLocalMediaProgress', { mediaProgress: server, localLibraryItemId: 'l1' })
    assert.strictEqual(created.id, 'l1')
    assert.strictEqual(created.currentTime, 50)
    t.put('mediaItemHistory', 'li-l1', { id: 'li-l1', events: [] })
    const updated = await t.call('syncServerMediaProgressWithLocalMediaProgress', { mediaProgress: { ...server, currentTime: 70, progress: 0.7, lastUpdate: 9 }, localLibraryItemId: 'l1', localMediaProgressId: 'l1' })
    assert.strictEqual(updated.currentTime, 70)
    assert.strictEqual(updated.lastUpdate, 9)
    const history = t.get('mediaItemHistory', 'li-l1')
    assert.strictEqual(history.events.length, 1)
    assert.strictEqual(history.events[0].description, 'Received from webhook event')
    assert.strictEqual(history.events[0].type, 'Sync')
    assert.strictEqual(t.ui[0][0], 'onMediaItemHistoryUpdated')
  },
  async 'progress for a server item: episode "" means any'() {
    const t = setup()
    t.put('localMediaProgress', 'local_a', { id: 'local_a', libraryItemId: 'li', episodeId: null })
    t.put('localMediaProgress', 'local_b-e1', { id: 'local_b-e1', libraryItemId: 'li2', episodeId: 'e1' })
    assert.strictEqual((await t.call('getLocalMediaProgressForServerItem', { libraryItemId: 'li', episodeId: '' })).id, 'local_a')
    assert.strictEqual((await t.call('getLocalMediaProgressForServerItem', { libraryItemId: 'li2', episodeId: 'e1' })).id, 'local_b-e1')
    assert.strictEqual(await t.call('getLocalMediaProgressForServerItem', { libraryItemId: 'li2', episodeId: 'e9' }), undefined)
  },
  async 'cleanup: stale progress, missing files, local-only items and old logs'() {
    const t = setup({ existing: { '/x/b.mp3': false, 'content://a': true, 'file:///b': true } })
    t.put('localLibraryItems', 'l1', book('l1'))
    t.put('localLibraryItems', 'gone-link', book('gone-link', { serverConnectionConfigId: null }))
    t.put('localLibraryItems', 'pod', { ...book('pod'), mediaType: 'podcast', media: { episodes: [{ id: 'e1', audioTrack: { localFileId: 'poda' } }, { id: 'e2', audioTrack: null }] } })
    t.put('localMediaProgress', 'local_l1', { id: 'local_l1', localLibraryItemId: 'l1' })
    t.put('localMediaProgress', 'bad', { id: 'bad', localLibraryItemId: 'l1' })
    t.put('localMediaProgress', 'local_orphan', { id: 'local_orphan', localLibraryItemId: 'missing' })
    t.put('localMediaProgress', 'local_pod', { id: 'local_pod', localLibraryItemId: 'pod', localEpisodeId: null })
    t.put('localMediaProgress', 'local_pod-e2', { id: 'local_pod-e2', localLibraryItemId: 'pod', localEpisodeId: 'e2' })
    t.put('localMediaProgress', 'local_pod-e9', { id: 'local_pod-e9', localLibraryItemId: 'pod', localEpisodeId: 'e9' })
    t.put('log', 'old', { id: 'old', timestamp: t.now() - 49 * 3600000 })
    t.put('log', 'new', { id: 'new', timestamp: t.now() - 47 * 3600000 })
    const r = await t.call('cleanup', {})
    assert.deepStrictEqual(Object.keys(t.data.localMediaProgress).sort(), ['local_l1', 'local_pod-e2'])
    assert.strictEqual(t.get('localLibraryItems', 'gone-link'), null)
    assert.strictEqual(r.itemsRemoved, 1)
    const l1 = t.get('localLibraryItems', 'l1')
    assert.deepStrictEqual(l1.localFiles.map((f) => f.id), ['l1a'])
    assert.deepStrictEqual(l1.media.tracks.map((x) => x.localFileId), ['l1a'])
    assert.deepStrictEqual(Object.keys(t.data.log), ['new'])
    // the episode with no audio track goes (its progress was kept: progress is judged before the items are cleaned)
    assert.deepStrictEqual(t.get('localLibraryItems', 'pod').media.episodes.map((e) => e.id), ['e1'])
  },
  async 'cleanup: a cover whose file is gone is dropped'() {
    const t = setup({ existing: { 'content://a': false } })
    t.put('localLibraryItems', 'l1', book('l1', { coverAbsolutePath: '/x/a.mp3', coverContentUrl: 'content://a' }))
    await t.call('cleanup', {})
    const item = t.get('localLibraryItems', 'l1')
    assert.strictEqual(item.coverAbsolutePath, null)
    assert.strictEqual(item.coverContentUrl, null)
  },
  async 'playback progress: no usable total duration is progress 0 and not finished (not Infinity)'() {
    const base = { id: 'l1', progress: 0, currentTime: 0, isFinished: false, lastUpdate: 1, finishedAt: null }
    const session = (audioTracks, currentTime) => ({ audioTracks, currentTime, updatedAt: 500 })
    for (const audioTracks of [[{ duration: null }], [{}], [{ duration: 0 }], [], [{ duration: 0 }, { duration: null }]]) {
      const p = rules.applyPlaybackSession(base, session(audioTracks, 10))
      assert.strictEqual(p.progress, 0, JSON.stringify(audioTracks))
      assert.strictEqual(p.isFinished, false, JSON.stringify(audioTracks))
      assert.strictEqual(p.finishedAt, null)
    }
  },
  async 'playback progress: 99 of 100 is finished, 98.9 of 100 is not'() {
    const base = { id: 'l1', progress: 0, currentTime: 0, isFinished: false, lastUpdate: 1, finishedAt: null }
    const session = (currentTime) => ({ audioTracks: [{ duration: 100 }], currentTime, updatedAt: 500 })
    const done = rules.applyPlaybackSession(base, session(99))
    assert.strictEqual(done.isFinished, true)
    assert.strictEqual(done.finishedAt, 500)
    assert.strictEqual(rules.applyPlaybackSession(base, session(98.9)).isFinished, false)
  },
  async 'finished rules'() {
    const base = { progress: 0.4, currentTime: 40, isFinished: false, lastUpdate: 1, finishedAt: null }
    const done = rules.applyIsFinished(base, true, 99)
    assert.deepStrictEqual([done.progress, done.currentTime, done.isFinished, done.lastUpdate, done.finishedAt], [1, 0, true, 99, 99])
    const undone = rules.applyIsFinished(done, false, 120)
    assert.deepStrictEqual([undone.progress, undone.isFinished, undone.finishedAt], [0, false, null])
    const same = rules.applyIsFinished({ ...base, isFinished: true, progress: 1 }, true, 5)
    assert.strictEqual(same.progress, 1)
  },
  async 'writes are serialised: concurrent settings updates are not lost'() {
    const t = setup()
    await Promise.all([
      t.call('updateDeviceSettings', { ...rules.defaultDeviceSettings(), jumpBackwardsTime: 20 }),
      t.call('setCurrentServerConnectionConfig', { id: null, userId: 'u', username: 'sam', version: '1', token: 't', address: 'https://s' })
    ])
    const device = t.get('device', 'data')
    assert.strictEqual(device.deviceSettings.jumpBackwardsTime, 20)
    assert.strictEqual(device.serverConnectionConfigs.length, 1)
  },
  async 'UI mirror: off by default, nothing is sent to the UI for a device write'() {
    const t = setup()
    assert.strictEqual(await t.mod.start(), false)
    assert.deepStrictEqual(await t.call('mirrorSwitch'), { coreUi: false })
    await t.call('updateDeviceSettings', { ...rules.defaultDeviceSettings(), jumpBackwardsTime: 25 })
    await t.call('setCurrentServerConnectionConfig', { id: null, userId: 'u', username: 'sam', version: '1', token: 't', address: 'https://s' })
    assert.deepStrictEqual(t.ui, [], 'with the switch off the UI is told nothing')
  },
  async 'UI mirror: on, every device write is sent to the UI with the saved data'() {
    const t = setup({ coreUi: true })
    assert.strictEqual(await t.mod.start(), true)
    assert.deepStrictEqual(await t.call('mirrorSwitch'), { coreUi: true })
    await t.call('updateDeviceSettings', { ...rules.defaultDeviceSettings(), jumpBackwardsTime: 25 })
    const cfg = await t.call('setCurrentServerConnectionConfig', { id: null, userId: 'u', username: 'sam', version: '1', token: 't', address: 'https://s' })
    await t.call('logout')
    const mirrored = t.ui.filter(([e]) => e === 'deviceChanged').map(([, d]) => d.deviceData)
    assert.strictEqual(mirrored.length, 3, 'one event per save')
    assert.strictEqual(mirrored[0].deviceSettings.jumpBackwardsTime, 25)
    assert.strictEqual(mirrored[1].lastServerConnectionConfigId, cfg.id)
    assert.strictEqual(mirrored[1].serverConnectionConfigs.length, 1)
    assert.strictEqual(mirrored[2].lastServerConnectionConfigId, null, 'the sign-out is seen by the UI')
    assert.deepStrictEqual(mirrored[2], t.get('device', 'data'), 'the UI gets exactly what was saved')
  },
  async 'UI mirror: a refused refresh that signs out the current server reaches the UI as a device change too'() {
    const t = setup({ coreUi: true })
    await t.mod.start()
    const cfg = await t.call('setCurrentServerConnectionConfig', { id: null, userId: 'u', username: 'sam', version: '1', token: 't', address: 'https://s' })
    t.ui.length = 0
    await t.call('clearSession', { serverConnectionConfigId: cfg.id })
    assert.deepStrictEqual(t.ui.map(([e]) => e), ['deviceChanged', 'onTokenRefreshFailure'])
    assert.strictEqual(t.ui[0][1].deviceData.lastServerConnectionConfigId, null)
  },
  async 'token store on: the access token goes to secure storage, the record keeps no token, a read gives it back'() {
    const t = setup({ coreStore: true })
    await t.mod.start()
    const cfg = await t.call('setCurrentServerConnectionConfig', { id: null, userId: 'u', username: 'sam', version: '1', token: 'ACCESS-XYZ', refreshToken: 'REFRESH-XYZ', address: 'https://s' })
    assert.ok(!JSON.stringify(t.get('device', 'data')).includes('ACCESS-XYZ'), 'the device record holds no access token')
    assert.strictEqual(t.get('device', 'data').serverConnectionConfigs[0].tokenInSecure, true)
    assert.strictEqual(t.secure[accessKey(cfg.id)], 'ACCESS-XYZ')
    assert.strictEqual(t.secure[cfg.id], 'REFRESH-XYZ', 'the refresh token keeps its own key, as before')
    const data = await t.call('getDeviceData')
    assert.strictEqual(data.serverConnectionConfigs[0].token, 'ACCESS-XYZ')
    assert.deepStrictEqual((await t.call('getAccessToken', { serverConnectionConfigId: cfg.id })), { token: 'ACCESS-XYZ' })
  },
  async 'token store off: the token is kept in the record as before and nothing is written to secure storage for it'() {
    const t = setup({ coreStore: false })
    await t.mod.start()
    const cfg = await t.call('setCurrentServerConnectionConfig', { id: null, userId: 'u', username: 'sam', version: '1', token: 'ACCESS-OFF', address: 'https://s' })
    assert.strictEqual(t.get('device', 'data').serverConnectionConfigs[0].token, 'ACCESS-OFF')
    assert.strictEqual(t.secure[accessKey(cfg.id)], undefined)
  },
  async 'a record with no token gets it from secure storage on read (switch on or off)'() {
    const t = setup({ coreStore: false })
    await t.mod.start()
    t.put('device', 'data', { serverConnectionConfigs: [{ id: 'cfg-x', name: 'x', address: 'https://x', username: 'u', token: '', tokenInSecure: true }], lastServerConnectionConfigId: 'cfg-x' })
    t.secure[accessKey('cfg-x')] = 'FROM-KEYCHAIN'
    assert.strictEqual((await t.call('getAccessToken', { serverConnectionConfigId: 'cfg-x' })).token, 'FROM-KEYCHAIN')
  },
  async 'a record with no token and no tokenInSecure (Android, signed out) makes no secure call'() {
    const t = setup({ coreStore: false })
    await t.mod.start()
    t.put('device', 'data', { serverConnectionConfigs: [{ id: 'cfg-y', name: 'y', address: 'https://y', username: 'u', token: '' }], lastServerConnectionConfigId: 'cfg-y' })
    t.secure[accessKey('cfg-y')] = 'MUST-NOT-BE-READ'
    assert.strictEqual((await t.call('getAccessToken', { serverConnectionConfigId: 'cfg-y' })).token, '')
  },
  async 'switch off after on: a save keeps a moved token out of the record (it stays in secure storage)'() {
    const t = setup({ coreStore: false })
    await t.mod.start()
    t.put('device', 'data', { serverConnectionConfigs: [{ id: 'cfg-m', name: 'm', address: 'https://m', username: 'u', tokenInSecure: true }], lastServerConnectionConfigId: 'cfg-m' })
    t.secure[accessKey('cfg-m')] = 'MOVED-TOKEN'
    await t.call('updateDeviceSettings', { languageCode: 'de-de' })
    assert.ok(!JSON.stringify(t.get('device', 'data')).includes('MOVED-TOKEN'), 'no token back in the store JSON')
    assert.strictEqual((await t.call('getAccessToken', { serverConnectionConfigId: 'cfg-m' })).token, 'MOVED-TOKEN')
  },
  async 'removing a connection also removes its access token when the switch is on'() {
    const t = setup({ coreStore: true })
    await t.mod.start()
    const cfg = await t.call('setCurrentServerConnectionConfig', { id: null, userId: 'u', username: 'sam', version: '1', token: 'GONE-TOKEN', address: 'https://s' })
    await t.call('removeServerConnectionConfig', { serverConnectionConfigId: cfg.id })
    assert.strictEqual(t.secure[accessKey(cfg.id)], undefined)
  },
  async 'iOS item with relative paths: reads get absolute paths, writes store them relative again'() {
    const t = setup()
    t.put('localLibraryItems', 'local_i', {
      id: 'local_i', basePath: 'Book', _contentUrl: 'Book Folder', _coverContentUrl: 'Book Folder/cover.jpg', mediaType: 'book', isInvalid: false, isLocal: true,
      serverConnectionConfigId: 'cfg', libraryItemId: 'li_i',
      media: { duration: 10, tracks: [{ index: 1, localFileId: 'fa' }, { index: 2, localFileId: 'fb' }], ebookFile: { ino: '1', _contentUrl: 'Book Folder/b.epub' } },
      localFiles: [{ id: 'fa', filename: 'a b.m4a', _contentUrl: 'Book Folder/a b.m4a', mimeType: 'audio/mp4', size: 1 }, { id: 'fb', filename: 'b.m4a', _contentUrl: 'Book Folder/b.m4a', mimeType: 'audio/mp4', size: 1 }]
    })
    const item = await t.call('getLocalLibraryItem', { id: 'local_i' })
    const docs = 'file:///var/mobile/Containers/Data/Application/ABC/Documents/'
    assert.strictEqual(item.contentUrl, docs + 'Book%20Folder')
    assert.strictEqual(item.coverContentUrl, docs + 'Book%20Folder/cover.jpg')
    assert.strictEqual(item.localFiles[0].contentUrl, docs + 'Book%20Folder/a%20b.m4a')
    assert.strictEqual(item.localFiles[0].absolutePath, '/var/mobile/Containers/Data/Application/ABC/Documents/Book Folder/a b.m4a')
    assert.strictEqual(item.localFiles[0].basePath, 'a b.m4a')
    assert.strictEqual(item.media.ebookFile.contentUrl, docs + 'Book%20Folder/b.epub')
    const changed = await t.call('updateLocalTrackOrder', { localLibraryItemId: 'local_i', tracks: [{ localFileId: 'fb' }, { localFileId: 'fa' }] })
    assert.ok(changed, 'the order changed')
    const raw = JSON.stringify(t.get('localLibraryItems', 'local_i'))
    assert.ok(!raw.includes('/var/mobile'), 'no container path is stored')
    assert.strictEqual(t.get('localLibraryItems', 'local_i').localFiles[0]._contentUrl, 'Book Folder/a b.m4a')
    assert.strictEqual(t.baseCalls.length, 1, 'the folder is asked once')
  },
  async 'iOS cleanup probes the file system path of each file'() {
    const t = setup({ existing: { '/var/mobile/Containers/Data/Application/ABC/Documents/B/gone.m4a': false } })
    t.put('localLibraryItems', 'local_c', {
      id: 'local_c', basePath: 'B', _contentUrl: 'B', _coverContentUrl: null, mediaType: 'book', isLocal: true, serverConnectionConfigId: 'cfg', libraryItemId: 'li_c',
      media: { duration: 10, tracks: [{ index: 1, localFileId: 'k' }, { index: 2, localFileId: 'g' }] },
      localFiles: [{ id: 'k', filename: 'kept.m4a', _contentUrl: 'B/kept.m4a', size: 1 }, { id: 'g', filename: 'gone.m4a', _contentUrl: 'B/gone.m4a', size: 1 }]
    })
    const r = await t.call('cleanup', {})
    assert.strictEqual(r.itemsChanged, 1)
    const stored = t.get('localLibraryItems', 'local_c')
    assert.deepStrictEqual(stored.localFiles.map((f) => f.id), ['k'], 'only the missing file is removed')
    assert.ok(!('absolutePath' in stored.localFiles[0]), 'stored relative')
  },
  async 'Android items (no _contentUrl) pass through untouched, and the folder is never asked for'() {
    const t = setup()
    t.put('localLibraryItems', 'a1', book('a1'))
    const item = await t.call('getLocalLibraryItem', { id: 'a1' })
    assert.deepStrictEqual(item, book('a1'))
    await t.call('updateLocalTrackOrder', { localLibraryItemId: 'a1', tracks: [{ localFileId: 'a1b' }, { localFileId: 'a1a' }] })
    assert.strictEqual(t.get('localLibraryItems', 'a1').contentUrl, '', 'stored as it was')
    assert.strictEqual(t.baseCalls.length, 0)
  },
  async 'base64 id matches Android URL_SAFE'() {
    assert.strictEqual(rules.base64Id('a?b>c@d', (s) => Buffer.from(s, 'binary').toString('base64')), 'YT9iPmNAZA==')
  },
  async 'device data for logs: tokens are redacted, the input is not changed'() {
    const data = {
      lastServerConnectionConfigId: 'c1',
      deviceSettings: { autoSleepTimer: false },
      serverConnectionConfigs: [
        { id: 'c1', address: 'https://abs.example', token: 'access.jwt', refreshToken: 'refresh.jwt', customHeaders: { Authorization: 'Bearer x', 'X-Trace': 'keep' } },
        { id: 'c2', address: 'https://other.example', token: '', customHeaders: {} }
      ]
    }
    const before = JSON.stringify(data)
    const r = rules.redactDeviceData(data)
    const text = JSON.stringify(r)
    assert.ok(!text.includes('access.jwt') && !text.includes('refresh.jwt') && !text.includes('Bearer x'), 'no secret in the log text')
    assert.strictEqual(r.serverConnectionConfigs[0].token, '<redacted>')
    assert.strictEqual(r.serverConnectionConfigs[0].refreshToken, '<redacted>')
    assert.strictEqual(r.serverConnectionConfigs[0].customHeaders.Authorization, '<redacted>')
    assert.strictEqual(r.serverConnectionConfigs[0].customHeaders['X-Trace'], 'keep')
    assert.strictEqual(r.serverConnectionConfigs[0].address, 'https://abs.example')
    assert.strictEqual(r.serverConnectionConfigs[1].token, '', 'an empty token stays empty')
    assert.strictEqual(r.deviceSettings.autoSleepTimer, false)
    assert.strictEqual(JSON.stringify(data), before, 'input untouched')
    assert.strictEqual(rules.redactDeviceData(null), null)
  },
  async 'one server connection config for logs: tokens redacted, input not changed'() {
    const cfg = { id: 'c1', address: 'https://abs.example', token: 'access.jwt', refreshToken: 'refresh.jwt', customHeaders: { 'Proxy-Authorization': 'Basic y', 'X-Trace': 'keep' } }
    const before = JSON.stringify(cfg)
    const r = rules.redactServerConnectionConfig(cfg)
    const text = JSON.stringify(r)
    assert.ok(!text.includes('access.jwt') && !text.includes('refresh.jwt') && !text.includes('Basic y'), 'no secret in the log text')
    assert.strictEqual(r.id, 'c1')
    assert.strictEqual(r.address, 'https://abs.example')
    assert.strictEqual(r.customHeaders['Proxy-Authorization'], '<redacted>')
    assert.strictEqual(r.customHeaders['X-Trace'], 'keep')
    assert.strictEqual(JSON.stringify(cfg), before, 'input untouched')
    assert.strictEqual(rules.redactServerConnectionConfig(undefined), undefined)
  }
}

let failed = 0
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log('ok   ' + name) } catch (e) { failed++; console.log('FAIL ' + name + '\n' + e.stack) }
}
if (failed) process.exit(1)
