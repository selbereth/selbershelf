/**
 * The Pebble watch in the core (Phase 7, switch corePebble). The watch's logic is utils/pebble/hub.js (shared with iOS): what the
 * watch shows, which commands it sends and how each is answered. This module runs it in the core and supplies its primitives:
 * the core's own api and db, the server.playItem call, and the `player` and `pebble` connectors, which only report facts and
 * move values. The decisions Kotlin made in AudioPrimitives.kt and PebblePrimitives.kt are here; their tests quote the lines.
 *
 * Native calls `pebble` / `run` {method, args} (CoreHost.callUp) for each watch message and Pebble app event.
 */
import { createHub } from '../../pebble/hub'
import * as rules from './dbRules'
import { progressEndpoint } from './progress'
import { MAX_BOOST_DB } from '../../pebble/protocol'
import { seekPlan } from './player'
import { totalDurationMs } from './sleep'

const C = rules.COLLECTIONS
/** The server answer for the progress before a downloaded book starts: past this the local progress is used */
export const SERVER_CHECK_TIMEOUT_MS = 4000

export const WAIT_SECONDS = 20
export const NUDGE_LIMIT = 3
const ENTRY = ['handle', 'opened', 'closed', 'status', 'startPlaying', 'awaitPlaying']
/** The player states that are a use of the audiobook (the phone's play, pause, seek, end and close) */
const AUDIO_USE_REASONS = ['playing', 'paused', 'seeked', 'ended', 'closed']
const AUDIO_USE_KEY = 'audiobook'

/** AudioPrimitives.kt awaitPlaying: nudge the player to play at seconds 2, 5, 8 ..., three times at most */
export function shouldNudge(second, nudges) {
  return second >= 2 && second % 3 === 2 && nudges < NUDGE_LIMIT
}

/** AudioPrimitives.kt playPause: a book whose loading failed (player idle) or none loaded is loaded again */
export function needsReload(state) {
  return !state.loaded || !!state.idle
}

/** AudioPrimitives.kt startAudio: the book's own server connection, else the last one used; null when there is none */
export function pickServerConfig(deviceData, serverConnectionConfigId) {
  const configs = deviceData.serverConnectionConfigs || []
  return configs.find((c) => c.id === serverConnectionConfigId) || configs.find((c) => c.id === deviceData.lastServerConnectionConfigId) || null
}

/** AudioPrimitives.kt state(): what the watch shows of a session (title, duration, chapters) */
export function sessionOf(s) {
  return { title: s.displayTitle || '', duration: s.duration || 0, chapters: (s.chapters || []).map((c) => ({ title: c.title, start: c.start, end: c.end })) }
}

/**
 * The read-aloud primitives of the watch when the core owns read-aloud (switch coreRead): the same shape as the native `tts.*`
 * primitives (hub.js top), answered from the core's session (readAloud.js). Nothing here keeps a copy: the snapshot is the session
 * as it is in the core, `updatedAt` is when the core last changed it.
 */
export function readAloudTts(readAloud, { db, deviceData }) {
  return {
    async state() {
      const s = readAloud.state()
      if (!s.active) return { live: false, playing: false, rate: s.rate, snapshot: null }
      const chapters = s.chapters || []
      const current = s.currentChapterIndex >= 0 ? chapters[s.currentChapterIndex] : null
      return {
        live: !s.restored, // a restored session (after a core restart, or the app closed) is paused until it is resumed
        playing: !!s.playing,
        error: s.error || null, // the speech failed and no screen showed it: the watch's error status (hub.js status)
        rate: s.rate,
        snapshot: {
          title: s.title || '',
          chapter: current ? current.title : '',
          chapterNumber: current ? s.currentChapterIndex + 1 : 0,
          chapterCount: chapters.length,
          progress: s.percent ?? 0,
          updatedAt: s.updatedAt || 0,
          chapterStart: s.chapterStart || 0,
          chapterEnd: s.chapterEnd || 0,
          session: JSON.stringify({ libraryItemId: s.libraryItemId, localLibraryItemId: s.localLibraryItemId })
        }
      }
    },
    playPause: () => readAloud.playPause(),
    pause: () => readAloud.pause(),
    /** The watch skips paragraphs, as the native primitive does (TtsPrimitives.skip) */
    skip: (forward, count = 1) => readAloud.skip('paragraph', (forward ? 1 : -1) * Math.max(1, Math.trunc(count) || 1)),
    /** The chapter start the hub asked for (commands 10 and 11): the session's own skip, which knows the EPUB's chapters */
    skipChapter: (forward) => readAloud.skipChapter(forward ? 1 : -1),
    setRate: (rate) => readAloud.setRate(rate),
    resume: () => readAloud.resume({}),
    /**
     * Reads a book that was never read aloud, or carries on from `cfi` (the place the hub found). Newer wins: when the core's own
     * session of this book was changed after that place, its place is used instead.
     */
    async startNew({ libraryItemId, localLibraryItemId, title, cfi, lastUpdate, finished, serverKnown }) {
      const own = readAloud.state()
      const sameBook = (!!localLibraryItemId && own.localLibraryItemId === localLibraryItemId) || (!!libraryItemId && own.serverLibraryItemId === libraryItemId)
      const ownIsNewer = !!own.active && sameBook && !!own.cfi && (own.updatedAt || 0) > (lastUpdate || 0)
      const config = pickServerConfig(await deviceData(), null)
      return readAloud.startFresh({
        localLibraryItemId: localLibraryItemId || null,
        libraryItemId: libraryItemId || null,
        serverConnectionConfigId: config ? config.id : null,
        title: title || '',
        cfi: ownIsNewer ? own.cfi : cfi || null,
        keepProgress: true,
        // A place the watch starts from is a saved one (not chosen): a finished book starts again (readAloud.js startFresh)
        finished: finished === true,
        // The server's place was not answered (offline, slow, an error): the place is held until it is (serverPlace.js)
        serverPlaceKnown: serverKnown === true
      })
    },
    /** local.ebookProgress from the core's copy of the download's progress (the same row the native primitive reads) */
    async localProgress(id) {
      const row = await db.store.get(rules.COLLECTIONS.localMediaProgress, rules.localMediaProgressId(id, null))
      if (!row) return null
      return { ebookLocation: row.ebookLocation || '', ebookProgress: row.ebookProgress || 0, lastUpdate: row.lastUpdate || 0 }
    }
  }
}

export function pebbleModule(bridge, { api, server, db, readAloud = null, log = () => {}, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), applyWaitMs } = {}) {
  const player = (method, args = {}) => bridge.call('player', method, args)
  const pebble = (method, args = {}) => bridge.call('pebble', method, args)
  const deviceData = () => db.methods.getDeviceData({})
  const ttsCore = readAloud ? readAloudTts(readAloud, { db, deviceData }) : null
  /** coreRead on: the core owns read-aloud, so the watch's read-aloud primitives are the core's; off, the native ones (unchanged) */
  // The restore is waited for once (the first answer after the start); a later read-aloud call that queues behind a slow rule must not hold the watch
  let restoreWaited = false
  const coreOwnsReadAloud = async () => {
    if (!readAloud) return false
    if (!restoreWaited) {
      await readAloud.ready()
      restoreWaited = true
    }
    return (await readAloud.enabled()) === true
  }
  const viaCore = (coreFn, nativeFn) => async (...args) => ((await coreOwnsReadAloud()) ? coreFn(...args) : nativeFn(...args))
  const localItemOf = async (id) => {
    if (!id) return null
    const item = await db.methods.getLocalLibraryItem({ id })
    return item && item.id ? item : null
  }
  /**
   * The volume boost is the device settings' volumeBoost, saved in the core db (the one owner, the same save as the settings screen,
   * which also tells the audiobook player and read aloud). Serialised with the other writes so a settings save cannot undo it.
   */
  const boost = async () => (await deviceData()).deviceSettings?.volumeBoost || 0
  const setBoost = (decibels) => db.serial(async () => {
    const data = await deviceData()
    await db.methods.updateDeviceSettings({ ...data.deviceSettings, volumeBoost: Math.min(MAX_BOOST_DB, Math.max(0, Math.round(decibels))) })
  })
  const bound = async () => (await player('bind')).live === true
  /** Polls until the player holds a loaded book (WAIT_SECONDS at most) */
  async function waitLoaded() {
    for (let second = 0; second < WAIT_SECONDS; second++) {
      const s = await playerState()
      if (s.live && s.loaded && !s.idle) return true
      await sleep(1000)
    }
    return false
  }
  const playerState = () => player('getState')

  /**
   * When the audiobook was last used, on the device clock (ms): the latest of the phone's player events and the watch's audiobook
   * commands. It is kept in the core db, so a force-stop keeps it. The session's own updatedAt is not used: for a server session it is
   * the server's clock, and a pause does not move it, so a read-aloud used after the book was loaded outranked the pause.
   */
  const stampAudioUse = (at) => db.serial(async () => {
    const prev = await db.store.get(C.lastUse, AUDIO_USE_KEY)
    if (!prev || at >= prev.at) await db.store.put(C.lastUse, AUDIO_USE_KEY, { at })
  })
  const audioUsedAt = async () => ((await db.store.get(C.lastUse, AUDIO_USE_KEY)) || {}).at || 0
  // The core runs the watch only when its switch is on (corePebble, or coreRead: core.js). Off, nothing here is written or sent: Kotlin keeps its own record
  const recordingOn = bridge.call('system', 'flags', {}).then((f) => f?.corePebble === true || f?.coreRead === true, () => false)
  const recordAudioUse = async (t) => {
    if (!(await recordingOn)) return
    await stampAudioUse(t ?? now()).catch((e) => log('Pebble: could not record the audiobook use: ' + (e && e.message)))
  }

  /** Resolves with the answer, or {error} when it is not there within SERVER_CHECK_TIMEOUT_MS */
  function withDeadline(promise) {
    let timer
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ error: 'no answer in time' }), SERVER_CHECK_TIMEOUT_MS) })
    return Promise.race([promise, late]).then((v) => { clearTimeout(timer); return v })
  }

  /**
   * Before a downloaded book starts: the server's progress for it is written to the local progress when it is newer (the rule of
   * sync.js syncLocalMediaProgress: a newer lastUpdate wins), so the session built from the local progress starts there. Never
   * blocks or fails the start: when the server cannot be asked, the local progress is used as it is.
   */
  async function useNewerServerProgress(localItemId, localEpisodeId) {
    const couldNot = (why) => log('Pebble start: could not check the server (' + why + '), using local progress')
    try {
      const item = await localItemOf(localItemId)
      if (!item || !item.libraryItemId) return couldNot('not linked to a server')
      const config = ((await deviceData()).serverConnectionConfigs || []).find((c) => c.id === item.serverConnectionConfigId)
      if (!config) return couldNot('not logged in to its server')
      if (!(await bridge.call('system', 'network')).connected) return couldNot('offline')
      const episode = localEpisodeId ? ((item.media && item.media.episodes) || []).find((e) => e.id === localEpisodeId) : null
      const episodeId = (episode && episode.serverEpisodeId) || null
      const id = rules.localMediaProgressId(item.id, localEpisodeId || null)
      const local = await db.store.get(C.localMediaProgress, id)
      const server = await withDeadline(api.request({
        method: 'GET',
        endpoint: progressEndpoint(item.libraryItemId, episodeId),
        timeoutMs: SERVER_CHECK_TIMEOUT_MS,
        address: config.address,
        token: config.token,
        serverConnectionConfigId: config.id
      }))
      if (!server || server.error) return couldNot((server && server.error) || 'no answer')
      if (typeof server.lastUpdate !== 'number') return couldNot('the answer has no lastUpdate')
      const localUpdate = (local && local.lastUpdate) || 0
      if (!(server.lastUpdate > localUpdate)) return log('Pebble start: local progress is current')
      log(`Pebble start: server progress is newer (${server.lastUpdate} vs ${localUpdate}), using it`)
      if (local) {
        // The startup sync's write (sync.js): the sync history, then the server progress applied to the local row
        await db.serial(async () => {
          await db.addSyncEvent(server, 'Sync on server connection')
          await db.store.put(C.localMediaProgress, local.id, rules.applyServerProgress(local, server))
        })
      } else {
        await db.methods.syncServerMediaProgressWithLocalMediaProgress({ mediaProgress: server, localLibraryItemId: item.id, localEpisodeId: localEpisodeId || '', localMediaProgressId: '' })
      }
    } catch (e) {
      couldNot(e && e.message ? e.message : 'failed')
    }
  }

  /** AudioPrimitives.kt startAudio: from the download when there is one, else from the server */
  async function startAudio({ title, localItemId, localEpisodeId, libraryItemId, episodeId, serverConnectionConfigId }) {
    const playbackRate = await pebble('savedRate')
    if (localItemId) {
      await useNewerServerProgress(localItemId, localEpisodeId)
      const r = await player('loadLocal', { localLibraryItemId: localItemId, localEpisodeId: localEpisodeId || '', playbackRate })
      if (r.ok) return { loading: true, title }
      return { error: r.reason === 'tracks' ? 'Audio files are missing: download the book again' : 'Open Audiobookshelf on the phone' }
    }
    if (!libraryItemId) return { error: 'Open Audiobookshelf on the phone' }
    const config = pickServerConfig(await deviceData(), serverConnectionConfigId)
    if (!config) return { error: 'Log in to the server in the app first' }
    const payload = await player('playItemPayload')
    const session = await server.playItem({
      address: config.address,
      token: config.token,
      serverConnectionConfigId: config.id,
      libraryItemId,
      episodeId: episodeId || undefined,
      payload
    })
    if (!session || session.error) return { error: 'Could not reach the server' }
    const r = await player('loadSession', { session, playbackRate })
    if (r.ok) return { loading: true, title }
    return { error: 'Open Audiobookshelf on the phone' }
  }

  /** The book played last, loaded from its download or the server (the watch's play with nothing loaded); {error} when it cannot be */
  async function loadLast() {
    const last = (await deviceData()).lastPlaybackSession
    if (!last) return { error: 'Play a book in Selbershelf on the phone first' }
    const local = await localItemOf(last.localLibraryItem && last.localLibraryItem.id)
    return startAudio({
      title: last.displayTitle || '',
      localItemId: local && local.id,
      localEpisodeId: last.localEpisodeId,
      libraryItemId: last.libraryItemId,
      episodeId: last.episodeId,
      serverConnectionConfigId: last.serverConnectionConfigId
    })
  }

  const native = {
    audio: {
      async state() {
        const p = await playerState()
        const last = (await deviceData()).lastPlaybackSession || null
        const speed = await pebble('savedRate')
        // When the audiobook was last used, on the device clock (see stampAudioUse); not the session's updatedAt (see there)
        const lastUpdatedAt = await audioUsedAt()
        if (p.live && p.loaded) return { live: true, speed, lastUpdatedAt, playing: !!p.lazyPlaying, time: p.positionSec, session: sessionOf(p.session) }
        return { live: !!p.live, speed, lastUpdatedAt, playing: false, time: last ? last.currentTime || 0 : 0, session: last ? sessionOf(last) : null }
      },
      async playPause() {
        if (!(await bound())) return { error: 'Open Audiobookshelf on the phone' }
        if (!needsReload(await playerState())) {
          await player('playPause')
          return {}
        }
        return loadLast()
      },
      pause: () => player('pauseService'),
      async jump(forward, count = 1) {
        const s = await playerState()
        if (s.live && s.loaded) await player('jump', { forward: !!forward, count: Math.max(1, Math.trunc(count) || 1) })
      },
      /**
       * The seek the hub asks for (a chapter start, in seconds): the core's seek plan (player.js seekPlan: the clamp and the track)
       * sent to the player. The book not loaded (the app closed, or its load failed): the book played last is loaded, paused where
       * it was saved, and then sought, so the saved place is the one the watch chose. Nothing is sought when it cannot be loaded.
       */
      async seek(seconds) {
        if (!(await bound())) return
        let s = await playerState()
        if (needsReload(s)) {
          const r = await loadLast()
          if (r.error || !r.loading) return
          if (!(await waitLoaded())) return
          await player('pauseService')
          s = await playerState()
        }
        if (!s.session) return
        const plan = seekPlan({ ms: Math.round(seconds * 1000), durationMs: totalDurationMs(s.session), tracks: s.session.audioTracks })
        await player('seekTo', plan)
      },
      async setSpeed(speed) {
        if (await bound()) await player('setSpeed', { speed })
      },
      async start({ libraryItemId, localLibraryItemId }) {
        if (!(await bound())) return { error: 'Open Audiobookshelf on the phone' }
        const local = await localItemOf(localLibraryItemId)
        return startAudio({ title: '', localItemId: local && local.id, libraryItemId, episodeId: null, serverConnectionConfigId: null })
      },
      /** AudioPrimitives.kt awaitPlaying: wait up to WAIT_SECONDS for the book to really play, nudging it when it is loaded but silent */
      async awaitPlaying() {
        let nudges = 0
        for (let second = 0; second < WAIT_SECONDS; second++) {
          await sleep(1000)
          const s = await playerState()
          if (s.live && s.loaded) {
            if (s.lazyPlaying) return { playing: true }
            if (shouldNudge(second, nudges)) {
              nudges++
              log('Book is loaded but not playing, asking it to play (attempt ' + nudges + ')')
              await player('playService')
            }
          }
        }
        return { playing: false }
      }
    },
    tts: {
      state: viaCore(() => ttsCore.state(), () => pebble('tts.state')),
      skipChapter: viaCore((forward) => ttsCore.skipChapter(forward), (forward) => pebble('tts.skipChapter', { forward })),
      playPause: viaCore(() => ttsCore.playPause(), () => pebble('tts.playPause')),
      pause: viaCore(() => ttsCore.pause(), () => pebble('tts.pause')),
      skip: viaCore((forward, count) => ttsCore.skip(forward, count), (forward, count) => pebble('tts.skip', { forward, count })),
      setRate: viaCore((rate) => ttsCore.setRate(rate), (rate) => pebble('tts.setRate', { rate })),
      resume: viaCore((session) => ttsCore.resume(session), (session) => pebble('tts.resume', { session })),
      startNew: viaCore((args) => ttsCore.startNew(args), (args) => pebble('tts.startNew', args))
    },
    device: {
      volume: () => pebble('device.volume'),
      boost,
      setBoost,
      adjustVolume: (direction) => pebble('device.adjustVolume', { direction })
    },
    api: {
      /** PebblePrimitives.kt get: no server or no connection answers not ok; the token is refreshed by asking for the user first */
      async get(path) {
        const srv = await api.resolveServer({})
        const net = await bridge.call('system', 'network')
        // offline is told apart: the phone has no network, so no server can be asked (the hub reads it as no place, see hub.js ebookPlace)
        if (!net.connected) return { ok: false, offline: true }
        if (!srv) return { ok: false }
        await api.request({ method: 'GET', endpoint: '/api/me', timeoutMs: 15000 })
        const r = await api.request({ method: 'GET', endpoint: path, timeoutMs: 15000 })
        // The HTTP status is kept (api.request): the server's 404 is "no progress yet", any other failure is not known
        if (r.error) return r.status ? { ok: false, status: r.status } : { ok: false }
        // PebblePrimitives.kt:79: a list answers as a JSON array (the core wraps it as {value})
        const isList = Array.isArray(r.value) && Object.keys(r).length === 1
        return { ok: true, json: isList ? r.value : r }
      },
      lastLibraryId: () => pebble('api.lastLibraryId')
    },
    local: {
      books: () => pebble('local.books'),
      ebookProgress: viaCore((id) => ttsCore.localProgress(id), (id) => pebble('local.ebookProgress', { id }))
    },
    pebble: { send: (items) => pebble('pebble.send', { items }) }
  }

  // The watch's audiobook commands are uses of it too: stamped when they succeed (the phone's event may come later, or not at all).
  // Not `pause`: the hub pauses the audiobook when read-aloud plays or starts (one thing owns playback), which is not the audiobook's use
  for (const name of ['playPause', 'jump', 'seek', 'start']) {
    const primitive = native.audio[name]
    native.audio[name] = async (...args) => {
      const r = await primitive(...args)
      if (!(r && r.error)) await recordAudioUse(now())
      return r
    }
  }

  // The phone's own use: each play, pause, seek, end and close of the player (its native time), and each book opened
  bridge.on('player', 'state', (d, t) => { if (AUDIO_USE_REASONS.includes(d && d.reason)) recordAudioUse(t) })
  bridge.on('session', 'opened', (d, t) => recordAudioUse(t))

  const hub = createHub(native, { log, now, applyWaitMs })

  /** One watch message or Pebble app event: `method` is a hub entry point */
  async function run(method, args = []) {
    if (!ENTRY.includes(method)) throw new Error('unknown pebble method ' + method)
    if (method === 'closed') {
      hub.closed()
      await player('release')
      return null
    }
    const result = await hub[method](...args)
    return result === undefined ? null : result
  }

  bridge.serve('pebble', 'run', ({ method, args } = {}) => run(method, args || []))

  return { hub, native, run }
}
