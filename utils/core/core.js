/**
 * The JS core. Plain JS: no document, no Vue, no Vuex, so it runs in the hidden web view, in Node tests with a fake
 * transport, and later in JavaScriptCore on iOS. It owns every app decision; native only supplies connectors.
 * Later phases add their modules here (store, api, player, ...).
 */
import { createBridge } from './bridge'
import { diagnosticsModule } from './modules/diagnostics'
import { dbModule } from './modules/db'
import { apiModule } from './modules/api'
import { syncModule } from './modules/sync'
import { progressModule } from './modules/progress'
import { serverModule } from './modules/server'
import { tickModule } from './modules/tick'
import { saverModule } from './modules/saver'
import { sleepModule } from './modules/sleep'
import { pebbleModule } from './modules/pebble'
import { downloadsModule } from './modules/downloads'
import { playerModule } from './modules/player'
import { ttsModule } from './modules/tts'
import { ttsProgressModule } from './modules/ttsProgress'
import { ebookPlaceModule } from './modules/ebookPlace'
import { castModule } from './modules/cast'
import { oldDataModule } from './modules/oldData'
import { readAloudModule } from './modules/readAloud'
import { serverPlaceModule } from './modules/serverPlace'

/**
 * `loadEbook()` gives the EPUB factory (modules/ebookSentences.js). The Android page loads it as a separate bundle the first
 * time it is needed (entry.js); the iOS core has none, so reading an EPUB there fails with a clear error.
 */
export function createCore(transport, { log = console.log, now = () => Date.now(), loadEbook = () => Promise.reject(new Error('EPUB reading is not on this platform')) } = {}) {
  const bridge = createBridge(transport)

  // The UI is a client of the core: it calls `core` methods through the AbsCore plugin and gets `ui` events (see modules)
  bridge.serve('core', 'ping', () => ({ pong: now() }))
  bridge.serve('core', 'version', () => ({ core: 1 }))
  const tick = tickModule(bridge, { now })
  diagnosticsModule(bridge, { log, now, tick })

  /** Tell the visible UI something happened (it may not be open: native drops it) */
  const emitToUi = (event, data = {}) => bridge.call('ui', 'emit', { event, data }).catch(() => {})

  const db = dbModule(bridge, { log, now, emitToUi })
  // Native's fallback for a download's server progress when the answer did not come in time (db.applyDownloadedMediaProgress)
  bridge.on('core', 'downloadedMediaProgress', (d) => db.onDownloadedMediaProgress(d))
  const api = apiModule(bridge, { log, db })
  const sync = syncModule(bridge, { log, db, api })
  const progress = progressModule(bridge, { api, db })
  const server = serverModule(bridge, { api })
  // Progress saving decisions (Phase 4b-2/4b-3). start() reads the switch (system.flags coreSaver, default off): while it is off
  // nothing here saves or sends, and Kotlin's MediaProgressSyncer does
  const saver = saverModule(bridge, {
    progress,
    db,
    tick,
    now,
    log,
    alert: (kind) => emitToUi('progressSync', { kind }),
    emit: (event, data) => emitToUi(event, data)
  })
  saver.start()
  // Sleep timer (Phase 5): start() reads the switch system.flags {coreSleep}, default off. While it is off Kotlin's SleepTimerManager runs
  // The read-aloud's sleep timer (Phase 10, slice B): switch coreTts. sleep.* calls with target 'tts' are routed to it
  // The read-aloud session (readAloud.js, S3b) takes the pause and the chapter pause of the sleep timer while it runs (`engine`)
  const tts = ttsModule(bridge, {
    tick,
    now,
    log,
    emitToUi: (event, data) => emitToUi(event, data),
    engine: { active: () => readAloud.active(), pause: () => readAloud.pause(), armChapter: (untilSpine) => readAloud.armChapter(untilSpine) }
  })
  tts.start()
  // Read-aloud progress while the app's screen is frozen (the watch resumes from it): every finished sentence, throttled (ttsProgress.js)
  const ttsProgress = ttsProgressModule(bridge, { progress, db, now, log })
  ttsProgress.start()
  // The place an ebook is read at (ebookPlace.js): where a book opens (the newer of the device's and the server's) and the user's page turns
  ebookPlaceModule(bridge, { db, progress, now, log })
  const sleep = sleepModule(bridge, { tick, db, now, log, emitToUi: (event, data) => emitToUi(event, data), tts })
  sleep.start()
  // The UI mirror of the device data (Phase 6): reads the switch system.flags {coreUi}, default off
  db.start()
  // Download decisions (Phase 8, slice 1): pure calls, answered on demand while the switch coreDownload is on in native
  downloadsModule(bridge, { log })
  // Player control (Phase 9, slice 1): the auto-rewind after a pause. start() reads the switch system.flags {corePlayer}, default off
  const player = playerModule(bridge, { db, tick, server, now, log })
  player.start()
  // Cast decisions (Phase 10, slice C1): the player switch and the device volume. start() reads the switch coreCast, default off
  const cast = castModule(bridge, { log })
  cast.start()
  // The old iOS data (Realm file and download folders left by the store move): decided here, asked by the UI, listed and removed by
  // native (files.listDocuments, files.removeFromDocuments). On Android the listing is not served, so nothing is ever offered
  oldDataModule(bridge, { log, now })
  // Read-aloud text from an EPUB read through the book connector (Phase S2). Nothing calls it in production yet
  let ebookModule = null
  const ebookFor = async () => {
    if (!ebookModule) {
      ebookModule = Promise.resolve().then(loadEbook).then((factory) => factory(bridge, { api }))
    }
    try {
      return await ebookModule
    } catch (e) {
      ebookModule = null // a failed load is tried again next time
      throw e
    }
  }
  const ebook = {
    async *sentences(args, opts) {
      const { sentences } = await ebookFor()
      yield* sentences(args, opts)
    },
    /** A book kept open for a read-aloud session (readAloud.js): {sentences, spineOf, percentOf, close} */
    async open(args, opts) {
      const { open } = await ebookFor()
      return open(args, opts)
    }
  }
  // Read-aloud owned by the core (slice S3a): reads the switch coreRead (default off). Nothing runs until it is on
  // The server's place of a read-aloud that started without it (serverPlace.js): held, asked, decided by readAloud. Its pushes are refused until then
  const serverPlace = serverPlaceModule(bridge, { db, progress, now, log, ready: () => readAloud.ready(), enabled: () => readAloud.enabled() })
  const readAloud = readAloudModule(bridge, { db, progress, ebook, now, log, emitToUi: (event, data) => emitToUi(event, data), tts: { sentenceDone: (nextSpine) => tts.sentenceDone(nextSpine), resetChapter: () => tts.resetChapter(), sleep: (op, args) => tts.sleep(op, args) }, serverPlace })
  readAloud.start()
  serverPlace.start()
  // The Pebble watch logic (Phase 7): runs only when native calls `pebble` / `run` (switch corePebble on, or coreRead on: the watch's
  // read-aloud is then the core's). Made after readAloud: with coreRead on its tts primitives are the readAloud session's
  const pebble = pebbleModule(bridge, { api, server, db, readAloud, log })

  // The UI says hello when it opens; the core answers and also sends an event, so both directions can be seen
  bridge.serve('core', 'hello', () => {
    emitToUi('hello', { t: now() })
    return { ok: true }
  })

  return { bridge, emitToUi, db, api, sync, progress, server, tick, saver, sleep, tts, ttsProgress, pebble, player, ebook, readAloud }
}
