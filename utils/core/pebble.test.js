import assert from 'assert'
import { execSync } from 'child_process'
import { readFileSync } from 'fs'
import { createBridge } from './bridge'
import { pebbleModule, shouldNudge, needsReload, pickServerConfig, WAIT_SECONDS, SERVER_CHECK_TIMEOUT_MS } from './modules/pebble'
import { createHub } from '../pebble/hub'
import { CMD, KEY } from '../pebble/protocol'

// Every rule quotes the Kotlin line it ports, from the master commit (the base of this phase). `quote` finds the line by its text and
// checks it, so a quoted line that drifts from the source fails the test. The line is printed in the test output.
const MASTER = '97903e66'
const SRC = {
  AudioPrimitives: 'android/app/src/main/java/com/audiobookshelf/app/pebble/AudioPrimitives.kt',
  PebblePrimitives: 'android/app/src/main/java/com/audiobookshelf/app/pebble/PebblePrimitives.kt'
}
const cache = {}
function quote(file, needle) {
  if (!cache[file]) cache[file] = execSync(`git show ${MASTER}:${SRC[file]}`, { cwd: process.cwd(), maxBuffer: 1 << 24 }).toString().split('\n')
  const i = cache[file].findIndex((l) => l.includes(needle))
  assert.ok(i >= 0, `${file} does not contain '${needle}'`)
  const text = cache[file][i].trim()
  console.log(`    quoted ${file}:${i + 1}: ${text}`)
  return text
}

// Primitives the hub calls that the core module does not have yet: the chapter skip (audio.seek, tts.skipChapter) is being added by
// another agent. Named here so the guard above stays exact for everything else. Remove each name when it lands.

// A fake native side behind the bridge: `world` holds what the connectors answer and what they were asked
function world(over = {}) {
  const w = {
    live: true,
    state: { live: true, loaded: true, idle: false, lazyPlaying: true, positionSec: 42, session: { displayTitle: 'Book', duration: 100, chapters: [] } },
    connected: true,
    data: { serverConnectionConfigs: [{ id: 'c1', address: 'http://a', token: 't1' }], lastServerConnectionConfigId: 'c1', lastPlaybackSession: null },
    locals: {},
    progress: {},
    hang: false,
    srv: { address: 'http://a', token: 't1', serverConnectionConfigId: 'c1' },
    playItem: { id: 's1', displayTitle: 'Server book' },
    loadLocal: { ok: true },
    requests: {},
    calls: [],
    ...over
  }
  const native = async (connector, method, args) => {
    w.calls.push(connector + '.' + method + (args && Object.keys(args).length ? ' ' + JSON.stringify(args) : ''))
    if (connector === 'player') {
      if (method === 'bind') return { live: w.live }
      if (method === 'getState') return w.state
      if (method === 'playItemPayload') return { mediaTypes: [] }
      if (method === 'loadLocal' || method === 'loadSession') {
        if (w.afterLoad) w.afterLoad(w) // the player is loaded by the call: the test says what it holds then
        return method === 'loadLocal' ? w.loadLocal : { ok: true }
      }
      return {}
    }
    if (connector === 'pebble' && method === 'savedRate') return 1.5
    if (connector === 'pebble' && method === 'local.books') return []
    if (connector === 'pebble' && method === 'tts.state') return w.ttsState || { live: false, playing: false, rate: 1, snapshot: null }
    if (connector === 'system' && method === 'network') return { connected: w.connected }
    return {}
  }
  const transport = {
    call(connector, method, argsJson, id) {
      Promise.resolve()
        .then(() => native(connector, method, JSON.parse(argsJson)))
        .then((r) => bridge.handleReply(id, true, r === undefined ? '' : JSON.stringify(r)), (e) => bridge.handleReply(id, false, e.message))
    },
    answerUp() {},
    ready() {}
  }
  const bridge = createBridge(transport)
  const api = {
    resolveServer: async () => w.srv,
    request: async ({ endpoint }) => {
      w.calls.push('api.request ' + endpoint)
      if (w.hang) return new Promise(() => {})
      return w.requests[endpoint] || { error: 'Unexpected code 404' }
    }
  }
  const db = {
    methods: {
      getDeviceData: async () => w.data,
      getLocalLibraryItem: async ({ id }) => w.locals[id] || {},
      // the core db's save: the whole device settings record is replaced (the rules fill the defaults in the real one)
      updateDeviceSettings: async (settings) => { w.calls.push('db.updateDeviceSettings ' + JSON.stringify({ volumeBoost: settings.volumeBoost })); w.data = { ...w.data, deviceSettings: settings }; return w.data },
      syncServerMediaProgressWithLocalMediaProgress: async (a) => { w.calls.push('db.syncServerMediaProgress ' + a.localLibraryItemId); return {} }
    },
    store: {
      get: async (collection, key) => (collection === 'localMediaProgress' ? w.progress[key] || null : null),
      put: async (collection, key, value) => { w.calls.push('store.put ' + collection + ' ' + key); if (collection === 'localMediaProgress') w.progress[key] = value }
    },
    serial: async (fn) => fn(),
    addSyncEvent: async () => { w.calls.push('db.addSyncEvent') }
  }
  const logs = []
  const server = {
    playItem: async (a) => {
      w.calls.push('server.playItem ' + a.libraryItemId + ' ' + a.address)
      return w.playItem
    }
  }
  const sleeps = []
  const mod = pebbleModule(bridge, { api, server, db, readAloud: over.readAloud || null, sleep: async (ms) => sleeps.push(ms), log: (m, e) => logs.push(e ? m + ': ' + e.message : m) })
  return { w, bridge, mod, sleeps, logs, has: (s) => w.calls.some((c) => c.startsWith(s)) }
}

/** The core's read-aloud module as the watch's primitives see it: its state, and what they were asked to do */
function fakeReadAloud({ on = true, state = {} } = {}) {
  const ra = {
    calls: [],
    skips: [],
    starts: [],
    s: { active: false, restored: false, playing: false, rate: 1, chapters: [], currentChapterIndex: -1, percent: null, updatedAt: 0, title: '', cfi: null, libraryItemId: null, localLibraryItemId: null, serverLibraryItemId: null, chapterStart: 0, chapterEnd: 0, ...state },
    enabled: async () => on,
    ready: async () => {},
    state: () => ra.s
  }
  const rec = (name, fn) => async (...args) => {
    ra.calls.push(name + (args.length ? ' ' + JSON.stringify(args[0]) : ''))
    return fn ? fn(...args) : {}
  }
  ra.playPause = rec('playPause')
  ra.pause = rec('pause')
  ra.resume = async () => {
    ra.calls.push('resume')
    ra.s.playing = true // the core plays after a resume: the hub's wait ends at once
  }
  ra.skipChapter = rec('skipChapter')
  ra.skip = async (by, count) => {
    ra.calls.push('skip ' + JSON.stringify(by))
    ra.skips.push([by, count])
  }
  ra.setRate = rec('setRate', (r) => { ra.s.rate = r })
  ra.startFresh = async (req) => {
    ra.starts.push(req)
    ra.s = { ...ra.s, active: true, restored: false, playing: true }
    return {}
  }
  return ra
}

const lastBook = { displayTitle: 'Last', libraryItemId: 'li1', episodeId: null, serverConnectionConfigId: 'c1', localLibraryItem: null, localEpisodeId: null, currentTime: 10, updatedAt: 500 }

// A downloaded book linked to server item li1 (config c1), with local progress at 10 s, last updated at 100
const linked = (over = {}) => world({
  locals: { d1: { id: 'd1', libraryItemId: 'li1', serverConnectionConfigId: 'c1', media: {} } },
  progress: { d1: { id: 'd1', libraryItemId: 'li1', episodeId: null, serverConnectionConfigId: 'c1', currentTime: 10, lastUpdate: 100, isFinished: false, progress: 0.1, duration: 100 } },
  ...over
})
const serverAt = (lastUpdate, currentTime = 300) => ({ id: 'mp1', libraryItemId: 'li1', episodeId: null, currentTime, lastUpdate, isFinished: false, progress: currentTime / 100, duration: 100, startedAt: 1, finishedAt: null })

const tests = {
  'WAIT_SECONDS is 20 (AudioPrimitives awaitPlaying)': async () => {
    quote('AudioPrimitives', 'const val WAIT_SECONDS = 20')
    assert.equal(WAIT_SECONDS, 20)
  },

  'awaitPlaying nudges at seconds 2, 5, 8 at most three times, then gives up after 20 s': async () => {
    const line = quote('AudioPrimitives', 'if (second >= 2 && second % 3 == 2 && nudges < 3) {')
    assert.ok(line)
    assert.deepEqual([0, 1, 2, 5, 8, 11].map((s) => shouldNudge(s, 0)), [false, false, true, true, true, true])
    assert.equal(shouldNudge(8, 3), false)
    const { mod, w, has, sleeps } = world({ state: { live: true, loaded: true, idle: false, lazyPlaying: false, positionSec: 0, session: null } })
    w.state = { ...w.state, session: { displayTitle: 'x', duration: 1, chapters: [] } }
    const r = await mod.native.audio.awaitPlaying()
    assert.deepEqual(r, { playing: false })
    assert.equal(sleeps.length, WAIT_SECONDS)
    assert.equal(w.calls.filter((c) => c === 'player.playService').length, 3)
    assert.ok(has('player.playService'))
  },

  'awaitPlaying answers playing as soon as the player reports it (PlayerListener lazyIsPlaying)': async () => {
    quote('AudioPrimitives', 'if (PlayerListener.lazyIsPlaying) return JSONObject().put("playing", true)')
    const { mod, w, sleeps } = world()
    const r = await mod.native.audio.awaitPlaying()
    assert.deepEqual(r, { playing: true })
    assert.equal(sleeps.length, 1)
    assert.ok(!w.calls.some((c) => c.startsWith('player.playService')))
  },

  'playPause toggles a healthy loaded book': async () => {
    quote('AudioPrimitives', 'if (service.hasBook() && !failed) {')
    const { mod, has } = world()
    assert.deepEqual(await mod.native.audio.playPause(), {})
    assert.ok(has('player.playPause'))
    assert.ok(!has('player.loadLocal'))
  },

  'playPause reloads the last book when its load failed (player idle)': async () => {
    quote('AudioPrimitives', 'val failed = withContext(Dispatchers.Main) { service.hasBook() && service.currentPlayer.playbackState == Player.STATE_IDLE }')
    assert.equal(needsReload({ loaded: true, idle: true }), true)
    assert.equal(needsReload({ loaded: false, idle: false }), true)
    const { mod, w, has } = world({ state: { live: true, loaded: true, idle: true }, locals: {} })
    w.data = { ...w.data, lastPlaybackSession: lastBook }
    const r = await mod.native.audio.playPause()
    assert.equal(r.loading, true)
    assert.equal(r.title, 'Last')
    assert.ok(!has('player.playPause'))
    assert.ok(has('server.playItem li1 http://a'))
    assert.ok(has('player.loadSession'))
  },

  'playPause with no book ever played answers the Kotlin error': async () => {
    quote('AudioPrimitives', 'Play a book in Selbershelf on the phone first')
    const { mod } = world({ state: { live: true, loaded: false } })
    assert.deepEqual(await mod.native.audio.playPause(), { error: 'Play a book in Selbershelf on the phone first' })
  },

  'start uses the download when there is one (local preferred)': async () => {
    quote('AudioPrimitives', 'if (localItem != null) {')
    const { mod, w, has } = world({ locals: { d1: { id: 'd1', title: 'Local' } } })
    const r = await mod.native.audio.start({ libraryItemId: 'li9', localLibraryItemId: 'd1' })
    assert.deepEqual(r, { loading: true, title: '' })
    assert.ok(has('player.loadLocal {"localLibraryItemId":"d1"'))
    assert.ok(!has('server.playItem'))
    assert.ok(w)
  },

  'missing download files answer the Kotlin message': async () => {
    quote('AudioPrimitives', 'Audio files are missing: download the book again')
    const { mod } = world({ locals: { d1: { id: 'd1' } }, loadLocal: { ok: false, reason: 'tracks' } })
    assert.deepEqual(await mod.native.audio.start({ localLibraryItemId: 'd1' }), { error: 'Audio files are missing: download the book again' })
  },

  'a server book uses the config it was played from, else the last one used': async () => {
    quote('AudioPrimitives', 'DeviceManager.getServerConnectionConfig(DeviceManager.deviceData.lastServerConnectionConfigId)')
    const data = { serverConnectionConfigs: [{ id: 'a', address: 'http://a', token: 'ta' }, { id: 'b', address: 'http://b', token: 'tb' }], lastServerConnectionConfigId: 'b' }
    assert.equal(pickServerConfig(data, 'a').id, 'a')
    assert.equal(pickServerConfig(data, 'gone').id, 'b')
    assert.equal(pickServerConfig(data, null).id, 'b')
    assert.equal(pickServerConfig({ serverConnectionConfigs: [], lastServerConnectionConfigId: null }, null), null)
    const { mod, has } = world({ data: { ...world().w.data, serverConnectionConfigs: [{ id: 'a', address: 'http://a', token: 'ta' }, { id: 'b', address: 'http://b', token: 'tb' }], lastServerConnectionConfigId: 'b' } })
    await mod.native.audio.start({ libraryItemId: 'li9' })
    assert.ok(has('server.playItem li9 http://b'))
  },

  'no server config answers the Kotlin login message': async () => {
    quote('AudioPrimitives', 'Log in to the server in the app first')
    const { mod } = world({ data: { serverConnectionConfigs: [], lastServerConnectionConfigId: null } })
    assert.deepEqual(await mod.native.audio.start({ libraryItemId: 'li9' }), { error: 'Log in to the server in the app first' })
  },

  'a failed server play answers the Kotlin reach message': async () => {
    quote('AudioPrimitives', 'Could not reach the server')
    const { mod } = world({ playItem: { error: 'Failed to connect' } })
    assert.deepEqual(await mod.native.audio.start({ libraryItemId: 'li9' }), { error: 'Could not reach the server' })
  },

  'get: no server or no connection answers not ok, with no request': async () => {
    quote('PebblePrimitives', 'if (DeviceManager.serverConnectionConfig == null || !DeviceManager.checkConnectivity(context)) return')
    const offline = world({ connected: false })
    assert.deepEqual(await offline.mod.native.api.get('/api/libraries'), { ok: false, offline: true })
    assert.ok(!offline.has('api.request'))
  },

  'get: asks for the user first (refreshes the token), then the path; a list is answered as an array': async () => {
    quote('PebblePrimitives', 'ApiHandler(context).getCurrentUser { latch.countDown() }')
    quote('PebblePrimitives', 'if (body.trimStart().startsWith("["))')
    const { mod, w } = world({ requests: { '/api/me': { id: 'u' }, '/api/libraries': { value: [{ id: 'l1' }] } } })
    const r = await mod.native.api.get('/api/libraries')
    assert.deepEqual(w.calls.filter((c) => c.startsWith('api.request')), ['api.request /api/me', 'api.request /api/libraries'])
    assert.deepEqual(r, { ok: true, json: [{ id: 'l1' }] })
  },

  'get: a failed request keeps its HTTP status (a 404 is no progress yet, not a failure to reach the server)': async () => {
    const { mod } = world({ requests: { '/api/me/progress/li1': { error: 'Unexpected code 404', status: 404 }, '/api/me/progress/li2': { error: 'Unexpected code 500', status: 500 } } })
    assert.deepEqual(await mod.native.api.get('/api/me/progress/li1'), { ok: false, status: 404 })
    assert.deepEqual(await mod.native.api.get('/api/me/progress/li2'), { ok: false, status: 500 })
  },

  'the watch shows the player playing state from lazyIsPlaying, not isPlaying': async () => {
    quote('AudioPrimitives', 'return out.put("playing", PlayerListener.lazyIsPlaying)')
    const { mod } = world({ state: { live: true, loaded: true, idle: false, lazyPlaying: false, playing: true, positionSec: 5, session: { displayTitle: 'B', duration: 9, chapters: [] } } })
    const s = await mod.native.audio.state()
    assert.equal(s.playing, false)
    assert.equal(s.time, 5)
    assert.equal(s.session.title, 'B')
  },

  'nothing loaded: a jump does nothing (AudioPrimitives jump)': async () => {
    quote('AudioPrimitives', 'if (service == null || !service.hasBook()) return')
    const { mod, has } = world({ state: { live: true, loaded: false } })
    await mod.native.audio.jump(true)
    assert.ok(!has('player.jump'))
  },

  'fast taps: a count reaches the player as one jump of that many steps (back is negative)': async () => {
    const { mod, has, w } = world({ state: { live: true, loaded: true, positionSec: 42, session: { displayTitle: 'Book', duration: 100, chapters: [] } } })
    await mod.native.audio.jump(false, 6)
    assert.ok(has('player.jump'), w.calls.join(' | '))
    assert.ok(w.calls.includes('player.jump {"forward":false,"count":6}'), w.calls.join(' | '))
  },

  'fast taps, read aloud: a count reaches the session as one paragraph skip of that many': async () => {
    const ra = fakeReadAloud({ state: { active: true, restored: false, playing: false, rate: 1, title: 'A', chapters: [], currentChapterIndex: -1 } })
    const { mod } = world({ readAloud: ra })
    await mod.native.tts.skip(false, 6)
    await mod.native.tts.skip(true, 3)
    assert.deepEqual(ra.skips, [[ 'paragraph', -6 ], [ 'paragraph', 3 ]])
  },

  'a downloaded book takes the newer server progress before it is loaded': async () => {
    const { mod, w, logs } = linked({ requests: { '/api/me/progress/li1': serverAt(500) } })
    const r = await mod.native.audio.start({ localLibraryItemId: 'd1' })
    assert.deepEqual(r, { loading: true, title: '' })
    const at = (c) => w.calls.findIndex((x) => x.startsWith(c))
    assert.ok(at('api.request /api/me/progress/li1') >= 0)
    assert.ok(at('store.put localMediaProgress d1') > -1 && at('store.put localMediaProgress d1') < at('player.loadLocal'))
    assert.equal(w.progress.d1.currentTime, 300)
    assert.equal(w.progress.d1.lastUpdate, 500)
    assert.ok(w.calls.includes('db.addSyncEvent'))
    assert.ok(logs.includes('Pebble start: server progress is newer (500 vs 100), using it'))
  },

  'the server progress is not written when the local one is as new or newer': async () => {
    for (const lastUpdate of [100, 50]) {
      const { mod, w, logs, has } = linked({ requests: { '/api/me/progress/li1': serverAt(lastUpdate, 999) } })
      await mod.native.audio.start({ localLibraryItemId: 'd1' })
      assert.ok(!w.calls.some((c) => c.startsWith('store.put localMediaProgress'))) // the audiobook's use is stored too, not the progress
      assert.equal(w.progress.d1.currentTime, 10)
      assert.ok(has('player.loadLocal'))
      assert.deepEqual(logs, ['Pebble start: local progress is current'])
    }
  },

  'a server error or a missing answer starts from the local progress, with one log line': async () => {
    const { mod, w, logs, has } = linked({ requests: { '/api/me/progress/li1': { error: 'Unexpected code 404' } } })
    assert.deepEqual(await mod.native.audio.start({ localLibraryItemId: 'd1' }), { loading: true, title: '' })
    assert.ok(has('player.loadLocal'))
    assert.equal(w.progress.d1.currentTime, 10)
    assert.deepEqual(logs, ['Pebble start: could not check the server (Unexpected code 404), using local progress'])
  },

  'a server that does not answer in time starts from the local progress': async () => {
    const { mod, w, logs, has } = linked({ hang: true })
    const t0 = Date.now()
    assert.deepEqual(await mod.native.audio.start({ localLibraryItemId: 'd1' }), { loading: true, title: '' })
    const took = Date.now() - t0
    assert.ok(took >= SERVER_CHECK_TIMEOUT_MS - 50 && took < SERVER_CHECK_TIMEOUT_MS + 2000, 'took ' + took + ' ms')
    assert.ok(has('player.loadLocal'))
    assert.ok(!w.calls.some((c) => c.startsWith('store.put localMediaProgress'))) // the audiobook's use is stored too, not the progress
    assert.deepEqual(logs, ['Pebble start: could not check the server (no answer in time), using local progress'])
  },

  'offline or not linked to a server: no request, start from the local progress': async () => {
    const offline = linked({ connected: false, requests: { '/api/me/progress/li1': serverAt(500) } })
    await offline.mod.native.audio.start({ localLibraryItemId: 'd1' })
    assert.ok(!offline.has('api.request'))
    assert.ok(offline.has('player.loadLocal'))
    assert.deepEqual(offline.logs, ['Pebble start: could not check the server (offline), using local progress'])

    const unlinked = world({ locals: { d1: { id: 'd1', media: {} } } })
    await unlinked.mod.native.audio.start({ localLibraryItemId: 'd1' })
    assert.ok(!unlinked.has('api.request'))
    assert.ok(unlinked.has('player.loadLocal'))
    assert.deepEqual(unlinked.logs, ['Pebble start: could not check the server (not linked to a server), using local progress'])

    const noConfig = linked({ data: { serverConnectionConfigs: [], lastServerConnectionConfigId: null } })
    await noConfig.mod.native.audio.start({ localLibraryItemId: 'd1' })
    assert.ok(!noConfig.has('api.request'))
    assert.ok(noConfig.has('player.loadLocal'))
  },

  'a downloaded book with no local progress takes the server progress as new': async () => {
    const { mod, w, has } = linked({ progress: {}, requests: { '/api/me/progress/li1': serverAt(500) } })
    await mod.native.audio.start({ localLibraryItemId: 'd1' })
    assert.ok(has('db.syncServerMediaProgress d1'))
    assert.ok(has('player.loadLocal'))
    assert.ok(w.calls.findIndex((c) => c.startsWith('db.syncServerMediaProgress d1')) < w.calls.findIndex((c) => c.startsWith('player.loadLocal')))
  },

  'run answers pebble entry points and rejects unknown ones': async () => {
    const { mod } = world()
    assert.equal(await mod.run('closed'), null)
    await assert.rejects(mod.run('deleteEverything'), /unknown pebble method/)
  },

  // ---- coreRead: the watch's read-aloud is the core's session (switch on), the native primitives otherwise ----
  'coreRead off: the watch read-aloud primitives are the native ones, readAloud is not touched': async () => {
    const ra = fakeReadAloud({ on: false })
    const { mod, has } = world({ readAloud: ra })
    const { mod: noCore, has: hasNoCore } = world()
    await mod.native.tts.state()
    await mod.native.tts.setRate(1.3)
    assert.ok(has('pebble.tts.state'))
    assert.ok(has('pebble.tts.setRate'))
    assert.deepEqual(ra.calls, [])
    await noCore.native.tts.pause()
    assert.ok(hasNoCore('pebble.tts.pause'))
  },

  'coreRead on: the snapshot is the core session (no native snapshot, no hidden page)': async () => {
    const ra = fakeReadAloud({ state: { active: true, restored: true, playing: false, rate: 1.4, title: 'Dune', percent: 42.5, updatedAt: 777, chapterStart: 40, chapterEnd: 50, chapters: [{ id: 1, title: 'Intro', spine: 0 }, { id: 2, title: 'Two', spine: 3 }], currentChapterIndex: 1, localLibraryItemId: 'd1', serverLibraryItemId: null, libraryItemId: null } })
    const { mod, has } = world({ readAloud: ra })
    const s = await mod.native.tts.state()
    assert.equal(s.live, false)
    assert.equal(s.playing, false)
    assert.equal(s.rate, 1.4)
    assert.deepEqual(s.snapshot, { title: 'Dune', chapter: 'Two', chapterNumber: 2, chapterCount: 2, progress: 42.5, updatedAt: 777, chapterStart: 40, chapterEnd: 50, session: JSON.stringify({ libraryItemId: null, localLibraryItemId: 'd1' }) })
    assert.ok(!has('pebble.tts'))
    // Nothing read yet: no snapshot, so the watch starts nothing from it
    ra.s.active = false
    assert.deepEqual(await mod.native.tts.state(), { live: false, playing: false, rate: 1.4, snapshot: null })
  },

  'coreRead on: a command waits for the core to be ready (queued, not dropped)': async () => {
    const ra = fakeReadAloud({ state: { active: false, rate: 1 } })
    let open
    ra.ready = () => new Promise((resolve) => { open = resolve })
    const { mod } = world({ readAloud: ra })
    let answered = false
    const p = mod.native.tts.state().then((s) => { answered = true; return s })
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
    assert.equal(answered, false)
    open()
    assert.equal((await p).snapshot, null)
  },

  'coreRead on: the watch play/pause, pause, skip, speed and resume go to the core session': async () => {
    const ra = fakeReadAloud({ state: { active: true, restored: false, playing: true, rate: 1, title: 'A', chapters: [], currentChapterIndex: -1 } })
    const { mod, has } = world({ readAloud: ra })
    await mod.native.tts.playPause()
    await mod.native.tts.pause()
    await mod.native.tts.skip(true)
    await mod.native.tts.skip(false)
    await mod.native.tts.setRate(1.2)
    await mod.native.tts.resume({ ignored: true })
    assert.deepEqual(ra.calls, ['playPause', 'pause', 'skip "paragraph"', 'skip "paragraph"', 'setRate 1.2', 'resume'])
    assert.ok(!has('pebble.tts'))
    assert.deepEqual(ra.skips, [[ 'paragraph', 1 ], [ 'paragraph', -1 ]])
  },

  'coreRead on: starting a downloaded EPUB from the watch opens it in the core at the place the hub found': async () => {
    const ra = fakeReadAloud({ state: { active: false, rate: 1 } })
    const { mod } = world({ readAloud: ra })
    await mod.native.tts.startNew({ libraryItemId: 'li1', localLibraryItemId: 'd1', title: 'Book', cfi: 'epubcfi(/6/4)', progress: 25, lastUpdate: 100 })
    assert.deepEqual(ra.starts, [{ localLibraryItemId: 'd1', libraryItemId: 'li1', serverConnectionConfigId: 'c1', title: 'Book', cfi: 'epubcfi(/6/4)', finished: false, keepProgress: true, serverPlaceKnown: false }])
  },

  'coreRead on: newer wins on the watch start: the core place of the same book is used when it was saved after the server place': async () => {
    const newer = fakeReadAloud({ state: { active: true, restored: true, cfi: 'epubcfi(/6/90)', updatedAt: 500, localLibraryItemId: 'd1', libraryItemId: null, serverLibraryItemId: null } })
    const older = fakeReadAloud({ state: { active: true, restored: true, cfi: 'epubcfi(/6/90)', updatedAt: 50, localLibraryItemId: 'd1', libraryItemId: null, serverLibraryItemId: null } })
    const other = fakeReadAloud({ state: { active: true, restored: true, cfi: 'epubcfi(/6/90)', updatedAt: 500, localLibraryItemId: 'd2', libraryItemId: null, serverLibraryItemId: null } })
    const args = { libraryItemId: 'li1', localLibraryItemId: 'd1', title: 'Book', cfi: 'epubcfi(/6/4)', lastUpdate: 100 }
    for (const [ra, cfi] of [[newer, 'epubcfi(/6/90)'], [older, 'epubcfi(/6/4)'], [other, 'epubcfi(/6/4)']]) {
      const { mod } = world({ readAloud: ra })
      await mod.native.tts.startNew(args)
      assert.equal(ra.starts[0].cfi, cfi)
    }
    // Server-only book (no download): the same book by its server id
    const server = fakeReadAloud({ state: { active: true, restored: true, cfi: 'epubcfi(/6/70)', updatedAt: 900, localLibraryItemId: null, libraryItemId: null, serverLibraryItemId: 'li9' } })
    const { mod: m2 } = world({ readAloud: server })
    await m2.native.tts.startNew({ libraryItemId: 'li9', localLibraryItemId: null, title: 'S', cfi: '', lastUpdate: 0 })
    assert.deepEqual([server.starts[0].cfi, server.starts[0].serverConnectionConfigId], ['epubcfi(/6/70)', 'c1'])
  },

  'coreRead on: the local progress for the hub comes from the core copy of the download, with its last update': async () => {
    const ra = fakeReadAloud({ state: { active: false } })
    const { mod, w } = linked({ readAloud: ra, progress: { d1: { id: 'd1', ebookLocation: 'epubcfi(/6/8)', ebookProgress: 0.3, lastUpdate: 321 } } })
    assert.deepEqual(await mod.native.local.ebookProgress('d1'), { ebookLocation: 'epubcfi(/6/8)', ebookProgress: 0.3, lastUpdate: 321 })
    assert.deepEqual(await mod.native.local.ebookProgress('nope'), null)
    assert.ok(!w.calls.some((c) => c.startsWith('pebble.local')))
  },

  'coreRead on: the hub drives the watch from the core: a paused restored book resumes in the core, nothing hidden': async () => {
    const ra = fakeReadAloud({ state: { active: true, restored: true, playing: false, rate: 1, title: 'Dune', percent: 10, updatedAt: 900, chapters: [], currentChapterIndex: -1, localLibraryItemId: 'd1' } })
    const { mod, w } = world({ readAloud: ra, state: { live: false, loaded: false, idle: false, session: null } })
    await mod.run('handle', [{ 0: 1 }]) // CMD.PLAY_PAUSE
    assert.ok(ra.calls.includes('resume'))
    assert.ok(!w.calls.some((c) => c.startsWith('pebble.tts')))
  },

  // The watch's primitives are the core's own: the hub calls `native.x.y` by name, and a name the real core module does not have
  // throws inside the hub (every status reply failed that way, the fake native of the tests above had hidden it)
  'the hub calls only primitives the real core module has': async () => {
    const { mod } = world()
    const used = new Set([...readFileSync('utils/pebble/hub.js', 'utf8').matchAll(/\bnative\.(\w+)\.(\w+)\b/g)].map((m) => m[1] + '.' + m[2]))
    assert.ok(used.size > 10, 'the hub calls its primitives by name')
    const missing = [...used].filter((name) => typeof ((mod.native[name.split('.')[0]] || {})[name.split('.')[1]]) !== 'function')
    assert.deepEqual(missing, [])
  },

  'every watch command is answered by the real core module, with or without read-aloud on': async () => {
    for (const readAloud of [null, fakeReadAloud({ state: { active: true, playing: true, title: 'Dune', percent: 10, chapters: [], currentChapterIndex: -1 } })]) {
      for (const command of Object.values(CMD)) {
        const { mod, logs } = world({ readAloud, data: { serverConnectionConfigs: [], lastServerConnectionConfigId: null, lastPlaybackSession: null, deviceSettings: { volumeBoost: 5 } } })
        await mod.run('handle', [{ 0: command }])
        assert.deepEqual(logs.filter((m) => /^(command|watch) failed/.test(m)), [], 'command ' + command + ' failed inside the hub: ' + logs.join(' | '))
      }
    }
  },

  // A session restored after a swipe (native gone, the session kept, not running): every watch command is answered and none logs an error
  'every watch command with a session restored after a swipe: no error is logged': async () => {
    const restored = { active: true, restored: true, playing: false, title: 'Dune', percent: 10, chapters: [], currentChapterIndex: -1, updatedAt: 900 }
    for (const command of Object.values(CMD)) {
      const { mod, logs } = world({ readAloud: fakeReadAloud({ state: restored }), data: { serverConnectionConfigs: [], lastServerConnectionConfigId: null, lastPlaybackSession: null, deviceSettings: { volumeBoost: 5 } } })
      await mod.run('handle', [{ 0: command }])
      assert.deepEqual(logs.filter((m) => /error|fail|threw|exception/i.test(m)), [], 'command ' + command + ' logged an error: ' + logs.join(' | '))
    }
  },

  // The volume boost is one device setting, owned by the core db: the watch changes it in steps of 5 dB from 0 to 40, for an
  // audiobook and for read aloud alike, and every change is saved through the core db (no copy kept by native)
  'volume boost: steps of 5 dB between 0 and 40, saved once in the core db, the same for an audiobook and for read aloud': async () => {
    const sentBoost = (w) => {
      const send = w.calls.filter((c) => c.startsWith('pebble.pebble.send ')).pop()
      return JSON.parse(send.slice('pebble.pebble.send '.length)).items.find(([id]) => id === 20)[2]
    }
    for (const readAloud of [null, fakeReadAloud({ state: { active: true, playing: true, title: 'Dune', percent: 10, chapters: [], currentChapterIndex: -1 } })]) {
      const { mod, w, has } = world({ readAloud, data: { serverConnectionConfigs: [], lastServerConnectionConfigId: null, lastPlaybackSession: null, deviceSettings: { volumeBoost: 0 } } })
      await mod.run('handle', [{ 0: CMD.BOOST_UP }])
      assert.strictEqual(w.data.deviceSettings.volumeBoost, 5)
      await mod.run('handle', [{ 0: CMD.BOOST_UP }])
      assert.strictEqual(w.data.deviceSettings.volumeBoost, 10)
      assert.strictEqual(sentBoost(w), 10, 'the status the watch gets shows the new boost')
      w.data = { ...w.data, deviceSettings: { volumeBoost: 40 } }
      await mod.run('handle', [{ 0: CMD.BOOST_UP }])
      assert.strictEqual(w.data.deviceSettings.volumeBoost, 40, 'the top step is 40 dB')
      await mod.run('handle', [{ 0: CMD.BOOST_DOWN }])
      assert.strictEqual(w.data.deviceSettings.volumeBoost, 35)
      w.data = { ...w.data, deviceSettings: { volumeBoost: 0 } }
      await mod.run('handle', [{ 0: CMD.BOOST_DOWN }])
      assert.strictEqual(w.data.deviceSettings.volumeBoost, 0, 'the bottom step is 0 (off)')
      assert.strictEqual(w.calls.filter((c) => c.startsWith('db.updateDeviceSettings')).length, 5)
      assert.ok(!has('pebble.device.setBoost') && !has('pebble.device.boost'), 'native keeps no copy of the boost')
      if (readAloud) assert.deepEqual(readAloud.calls, [], 'read aloud is not touched by a boost change')
    }
  },

  // ---- chapter skip (commands 10 and 11) through the real core module: the hub runs here, against the core's primitives ----
  'chapter skip, audiobook playing: next seeks the player to the next chapter start, back to the start of this one': async () => {
    const { mod, w } = world({ state: { live: true, loaded: true, idle: false, lazyPlaying: true, positionSec: 125, session: bookSession() } })
    await mod.run('handle', [cmd(CMD.CHAPTER_NEXT)])
    assert.deepEqual(seekCalls(w), ['player.seekTo {"ms":400000,"index":0,"offsetMs":400000}'])
    w.calls.length = 0
    await mod.run('handle', [cmd(CMD.CHAPTER_PREV)])
    assert.deepEqual(seekCalls(w), ['player.seekTo {"ms":100000,"index":0,"offsetMs":100000}'])
  },

  'chapter skip, audiobook paused: the place moves and the player is not started': async () => {
    const { mod, w } = world({ state: { live: true, loaded: true, idle: false, lazyPlaying: false, positionSec: 125, session: bookSession() } })
    await mod.run('handle', [cmd(CMD.CHAPTER_PREV)])
    assert.deepEqual(seekCalls(w), ['player.seekTo {"ms":100000,"index":0,"offsetMs":100000}'])
    assert.ok(!w.calls.some((c) => c === 'player.playService' || c === 'player.play'))
  },

  'chapter skip, audiobook: no chapter to go to (the last one, or a book without chapters) seeks nothing and keeps the place': async () => {
    const { mod, w } = world({ state: { live: true, loaded: true, idle: false, lazyPlaying: true, positionSec: 500, session: bookSession() } })
    await mod.run('handle', [cmd(CMD.CHAPTER_NEXT)])
    assert.deepEqual(seekCalls(w), [])
    w.state = { ...w.state, session: bookSession({ chapters: [] }) }
    await mod.run('handle', [cmd(CMD.CHAPTER_PREV)])
    assert.deepEqual(seekCalls(w), [])
  },

  'chapter skip, audiobook closed (app closed or swiped away): the last book is loaded, paused at its place, then sought to the chapter': async () => {
    const last = { ...lastBook, chapters: CHAPTERS_BOOK, audioTracks: [{ startOffset: 0, duration: 900 }], duration: 900, currentTime: 125 }
    const { mod, w } = world({
      live: true,
      state: { live: true, loaded: false, idle: false, lazyPlaying: false, positionSec: 0, session: null },
      data: { serverConnectionConfigs: [{ id: 'c1', address: 'http://a', token: 't1' }], lastServerConnectionConfigId: 'c1', lastPlaybackSession: last },
      afterLoad: (x) => { x.state = { live: true, loaded: true, idle: false, lazyPlaying: true, positionSec: 125, session: bookSession() } }
    })
    await mod.run('handle', [cmd(CMD.CHAPTER_NEXT)])
    const seq = w.calls.filter((c) => c.startsWith('player.loadSession') || c === 'player.pauseService' || c.startsWith('player.seekTo'))
    assert.equal(seq.length, 3, 'load, pause, seek: ' + w.calls.join(' | '))
    assert.ok(seq[0].startsWith('player.loadSession'), 'the last book is loaded first')
    assert.equal(seq[1], 'player.pauseService', 'then paused: the watch was not playing')
    assert.equal(seq[2], 'player.seekTo {"ms":400000,"index":0,"offsetMs":400000}', 'then sought to the next chapter')
  },

  'chapter skip, audiobook closed with no chapter to go to: nothing is loaded and the place is kept': async () => {
    const last = { ...lastBook, chapters: CHAPTERS_BOOK, audioTracks: [{ startOffset: 0, duration: 900 }], duration: 900, currentTime: 500 }
    const { mod, w } = world({
      live: true,
      state: { live: true, loaded: false, idle: false, lazyPlaying: false, positionSec: 0, session: null },
      data: { serverConnectionConfigs: [{ id: 'c1', address: 'http://a', token: 't1' }], lastServerConnectionConfigId: 'c1', lastPlaybackSession: last }
    })
    await mod.run('handle', [cmd(CMD.CHAPTER_NEXT)]) // at 500 s: the last chapter
    assert.ok(!w.calls.some((c) => c.startsWith('player.loadSession') || c.startsWith('player.seekTo')), 'no load, no seek: ' + w.calls.join(' | '))
  },

  'chapter skip, read aloud restored (paused after the app was closed): the skip goes to the core session, not to the audiobook': async () => {
    const ra = fakeReadAloud({ state: { active: true, restored: true, playing: false, rate: 1, title: 'Dune', updatedAt: 900, chapters: [], currentChapterIndex: -1 } })
    const { mod, w } = world({ readAloud: ra, state: { live: false, loaded: false, idle: false, session: null } })
    await mod.run('handle', [cmd(CMD.CHAPTER_NEXT)])
    assert.deepEqual(ra.calls, ['skipChapter 1'])
    assert.ok(!w.calls.some((c) => c.startsWith('player.seekTo')))
    assert.ok(!w.calls.some((c) => c.startsWith('pebble.tts')))
  },

  'chapter skip, read aloud playing and paused: both reach the core session, back is -1': async () => {
    const playing = fakeReadAloud({ state: { active: true, restored: false, playing: true, rate: 1, title: 'Dune', updatedAt: 900, chapters: [], currentChapterIndex: -1 } })
    const { mod: m1 } = world({ readAloud: playing, state: { live: false, loaded: false, idle: false, session: null } })
    await m1.run('handle', [cmd(CMD.CHAPTER_PREV)])
    const paused = fakeReadAloud({ state: { active: true, restored: false, playing: false, rate: 1, title: 'Dune', updatedAt: 900, chapters: [], currentChapterIndex: -1 } })
    const { mod: m2 } = world({ readAloud: paused, state: { live: false, loaded: false, idle: false, session: null } })
    await m2.run('handle', [cmd(CMD.CHAPTER_NEXT)])
    assert.deepEqual(playing.calls, ['skipChapter -1'])
    assert.deepEqual(paused.calls, ['skipChapter 1'])
  },

  'chapter skip, read aloud with coreRead off: the old path (the native session) gets the skip, the core is not touched': async () => {
    const ra = fakeReadAloud({ on: false, state: { active: false } })
    const { mod, w } = world({ readAloud: ra, ttsState: { live: true, playing: true, rate: 1, snapshot: { title: 'Dune', chapter: '', chapterNumber: 0, chapterCount: 0, progress: 1, updatedAt: 900, chapterStart: 0, chapterEnd: 0, session: '{}' } }, state: { live: false, loaded: false, idle: false, session: null } })
    await mod.run('handle', [cmd(CMD.CHAPTER_NEXT)])
    assert.ok(w.calls.includes('pebble.tts.skipChapter {"forward":true}'), w.calls.join(' | '))
    assert.deepEqual(ra.calls, [])
  },

  'chapter skip, read aloud with nothing running: no session, nothing is skipped': async () => {
    const ra = fakeReadAloud({ state: { active: false } })
    const { mod, w } = world({ readAloud: ra, state: { live: false, loaded: false, idle: false, session: null } })
    await mod.run('handle', [cmd(CMD.CHAPTER_NEXT)])
    assert.deepEqual(ra.calls, [])
    assert.ok(!w.calls.some((c) => c.startsWith('player.seekTo')))
  }
}

const CHAPTERS_BOOK = [{ title: 'Intro', start: 0, end: 100 }, { title: 'Two', start: 100, end: 400 }, { title: 'Three', start: 400, end: 900 }]
const bookSession = (over = {}) => ({ displayTitle: 'Book', duration: 900, chapters: CHAPTERS_BOOK, audioTracks: [{ startOffset: 0, duration: 900 }], ...over })
const cmd = (c) => ({ [KEY.Command.id]: c })
/** The player calls a chapter skip makes: the seeks (and, for a closed app, the load and pause of the book in seekCalls' caller) */
const seekCalls = (w) => w.calls.filter((c) => c.startsWith('player.seekTo'))

let failed = 0
for (const [name, fn] of Object.entries(tests)) {
  try {
    await fn()
    console.log('ok - ' + name)
  } catch (e) {
    failed++
    console.log('not ok - ' + name + '\n    ' + (e && e.message))
  }
}
console.log(`pebble: ${Object.keys(tests).length - failed} ok, ${failed} failed`)
if (failed) process.exit(1)
