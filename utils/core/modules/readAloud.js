/**
 * The read-aloud session, owned by the core (slice S3a of the read-core branch). Native only speaks and reports events.
 * The core decides the session, the sentence list, the cursor, the position, the percent, the speed and what is saved.
 *
 * NOT YET USED BY NATIVE. The switch `system.flags` {coreRead} (default OFF) turns the module on; with it off every
 * method answers {off: true}, nothing is sent to native and nothing is saved. Today's read-aloud (utils/tts/ttsSession.js and
 * TtsController.kt) is untouched.
 *
 * NATIVE CONTRACT (new; native does not implement it yet). The connector is `readAloud`, not `tts`: `tts` is the live connector
 * of today's read-aloud (TtsConnector.kt: pause for the sleep timer; events tts/sentenceDone, which ttsProgress.js and ttsSleep
 * consume), so the new names must not collide with it.
 *
 * Calls, core -> native (each answers {} or fails):
 *   readAloud.restart {streamId, rate, sentences: [{id, text}], startId?, done}
 *       drop whatever is queued, speak `sentences` from `startId` (the first one, when given; without it from the first
 *       sentence), and play. `done: true` = no sentence follows in this stream.
 *   readAloud.speak   {streamId, sentences: [{id, text}], done}
 *       append to the queue of the same stream. Sent only as the queue drains (see LOW_WATER / HIGH_WATER below).
 *   readAloud.play    {rate}    resume the queue; `rate` is applied (also how a speed change reaches native while playing)
 *   readAloud.pause   {}        pause and keep the queue
 *   readAloud.stop    {}        stop and clear the queue
 *
 * Events, native -> core (connector `readAloud`, delivered with the time t native saw them):
 *   sentenceStart {id, queued}  speech of sentence `id` began. `queued` = sentences still in the native queue, this one included
 *   sentenceDone  {id, queued}  sentence `id` finished. `queued` = sentences still in the native queue, after this one
 *   state         {playing, reason?}   reason 'removed' (the app was swiped away): the session is kept, paused;
 *                                      reason 'stopped' (another player took over): the session is forgotten
 *   error         {message}     the speech failed; the session is kept, paused
 *   ended         {}            the queue ran out after a stream sent with done: true (the book is finished)
 * Events carry no streamId: native must drop what is queued at a restart, so no event of the old queue arrives after it.
 *
 * What the core does with them: the position is the sentence whose sentenceDone came last (its cfi, its spine); the percent
 * is the position as a fraction of the book, when the locations are known (ebookSentences.js handle.percentOf). The session
 * is kept in the core store (collection `readAloud`, key `session`), not in localStorage, so a core restart rebuilds it: it
 * comes back paused at the saved place, and resume() opens the book again and restarts native from that cursor.
 *
 * Saving: the position goes through ttsProgress.js writeReadingPosition (device progress and server progress, newer-wins).
 * The session record is written every SAVE_MS and the position every POSITION_MS (the screen's own intervals). A burst of
 * sentenceDone events (the app comes back to the foreground) is coalesced: the first one of the burst is written when due,
 * the rest by a trailing timer after QUIET_MS without events. Pause, stop, state, error and ended flush at once.
 * The server save is sent with `lastUpdate` (the time of the sentence) in the payload, as sync.js does; whether the server
 * refuses an older one is NOT verified here (open question).
 *
 * Sending: the sentences come from ebook.open(...).sentences(). The core keeps at most HIGH_WATER sentences in the native queue
 * and tops it up when the native `queued` falls to LOW_WATER or below. The first send (restart) holds the history before the
 * start, the start sentence and FIRST_AFTER sentences after it, so speech starts quickly (ttsChunks.js rule).
 *
 * Ported from utils/tts/ttsSession.js: the start and resume (startSession, resume, startFresh), pause and stop (cleanup),
 * the percent (applySentence: locationsKnown and percentageFromCfi, and saveProgressNow leaves ebookProgress out while the
 * locations are unknown), the restored session (restoreFrom, preview is not ported: see the questions note).
 *
 * NOT ported in S3a (still only in ttsSession.js): seeks (seekToPercent, restartAt, seekInBuffer, skip), chapters
 * (jumpToChapter, skipChapter, chapter list and ranges), the earlier sections for rewinding (earlierSections), the sleep timer
 * (ttsSleep in tts.js covers the sleep timer already), the reader's highlight hook, the catch-up hold of the last sentence (here
 * the burst is coalesced in the save, not in the display), the history events (ebookHistory), speed persisted to localStorage,
 * the preview of a restored session, and the Pebble snapshot (tts.updateSnapshot is still written by ttsProgress.js).
 */
import { COLLECTIONS, localMediaProgressId } from './dbRules'
import { writeReadingPosition, SNAPSHOT_MS, PROGRESS_MS } from './ttsProgress'

export const SAVE_MS = SNAPSHOT_MS // the session record (ttsSession.js PERSIST_INTERVAL)
export const POSITION_MS = PROGRESS_MS // the position (ttsSession.js SAVE_PROGRESS_INTERVAL)
export const QUIET_MS = 700 // a burst of done events is written once it has been quiet this long (ttsSession.js RESUME_BURST_QUIET_MS)
export const LOW_WATER = 20 // the native queue is topped up at this many or fewer sentences
export const HIGH_WATER = 60 // ... up to this many
export const CHUNK = 50 // at most this many sentences per call (ttsChunks.js CHUNK_SENTENCES)
export const FIRST_AFTER = 4 // the first send holds this many sentences after the start (ttsChunks.js FIRST_CHUNK_SENTENCES)
export const KEY = 'session'
const OFF = Object.freeze({ off: true })

/** The book's ids as the book connector and the save need them. A local (downloaded) copy is read from the file when it exists */
function bookIds(req = {}) {
  const localLibraryItemId = req.localLibraryItemId || null
  const serverLibraryItemId = req.libraryItemId || req.serverLibraryItemId || null
  if (!localLibraryItemId && !serverLibraryItemId) throw new Error('read-aloud needs a book (localLibraryItemId or libraryItemId)')
  return {
    localLibraryItemId,
    serverLibraryItemId,
    serverConnectionConfigId: req.serverConnectionConfigId || null,
    title: req.title || ''
  }
}
const openArgs = (r) => (r.localLibraryItemId ? { localLibraryItemId: r.localLibraryItemId } : { libraryItemId: r.serverLibraryItemId, serverConnectionConfigId: r.serverConnectionConfigId })
const sameBook = (r, req) => (!!req.localLibraryItemId && r.localLibraryItemId === req.localLibraryItemId) || (!!req.libraryItemId && r.serverLibraryItemId === req.libraryItemId)

/**
 * @param bridge the core bridge (bridge.call, bridge.on)
 * @param deps.db the db module (db.serial, db.store, db.methods)
 * @param deps.progress the progress module (updateMedia)
 * @param deps.ebook {open(args, opts) -> handle} (ebookSentences.js, reached through core.js)
 * @param deps.now clock (ms); deps.setTimer / clearTimer for the trailing save (the tests give a fake clock)
 */
export function readAloudModule(bridge, { db, progress, ebook, now = () => Date.now(), log = () => {}, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (h) => clearTimeout(h) } = {}) {
  let gate = Promise.resolve(false) // the switch, read once by start()
  let queue = Promise.resolve() // every rule runs here, one after the other
  let S = null // the session: the persisted fields, plus `handle`, `stream`, `sent` while it runs in this core
  let rate = 1 // the speed when there is no session (a session keeps its own)
  let streamSeq = 0 // numbers the native streams; kept in the record so a core restart does not reuse one
  let lastStoreAt = -Infinity
  let lastPositionAt = -Infinity
  let saveTimer = null

  const run = (fn) => {
    const p = queue.then(() => gate).then((on) => (on ? fn() : OFF))
    queue = p.then(
      () => {},
      (e) => log('readAloud: ' + (e && e.message))
    )
    return p
  }

  const native = (method, args = {}) => bridge.call('readAloud', method, args)
  const at0 = (t) => (typeof t === 'number' ? t : now())

  // ---- the store (the session record) and the position writes ----
  const writeRecord = () => db.serial(() => db.store.put(COLLECTIONS.readAloud, KEY, recordOf(S)))
  const forgetRecord = () => db.serial(() => db.store.delete(COLLECTIONS.readAloud, KEY))

  function recordOf(s) {
    return {
      localLibraryItemId: s.localLibraryItemId,
      serverLibraryItemId: s.serverLibraryItemId,
      serverConnectionConfigId: s.serverConnectionConfigId,
      title: s.title,
      cfi: s.cfi,
      spine: s.spine,
      sentenceId: s.sentenceId,
      percent: s.percent,
      rate: s.rate,
      streamSeq,
      playing: s.playing,
      savedAt: now()
    }
  }

  async function savePosition(at, fraction) {
    const s = S
    if (!s || !s.cfi) return
    s.positionDirty = false
    lastPositionAt = at
    await writeReadingPosition(
      { db, progress, log },
      {
        localLibraryItemId: s.localLibraryItemId,
        serverLibraryItemId: s.serverLibraryItemId,
        serverConnectionConfigId: s.serverConnectionConfigId,
        ebookLocation: s.cfi,
        ebookFraction: fraction === undefined ? s.fraction : fraction,
        at
      }
    )
  }

  /**
   * Writes what is pending. `force` (pause, stop, state, error, ended, setRate): everything now. Otherwise the throttles decide:
   * a record every SAVE_MS, a position every POSITION_MS. What the throttle holds back is written by a trailing timer, QUIET_MS later.
   */
  async function flush(at, { force = false } = {}) {
    if (saveTimer !== null) {
      clearTimer(saveTimer)
      saveTimer = null
    }
    const s = S
    if (!s) return
    if (s.dirty && (force || at - lastStoreAt >= SAVE_MS)) {
      s.dirty = false
      lastStoreAt = at
      await writeRecord()
    }
    if (s.positionDirty && (force || at - lastPositionAt >= POSITION_MS)) await savePosition(at)
    if (S && (S.dirty || S.positionDirty) && saveTimer === null) {
      saveTimer = setTimer(() => {
        saveTimer = null
        run(() => flush(now(), { force: true })).catch(() => {})
      }, QUIET_MS)
    }
  }

  /** A sentence finished: remember it; the writes follow the throttles */
  async function changed(at) {
    if (!S) return
    S.dirty = true
    await flush(at)
  }

  /** A change that must be on disk now (pause, stop, state, error, rate) */
  async function saveNow(at) {
    if (!S) return
    S.dirty = true
    await flush(at, { force: true })
  }

  // ---- sending ----
  const strip = (x) => ({ id: x.id, text: x.text })

  /** Takes up to `max` sentences from the stream. Sets `exhausted` when the book has no more. */
  async function take(max) {
    const out = []
    while (out.length < max) {
      const r = await S.stream.next()
      if (r.done) {
        S.exhausted = true
        break
      }
      out.push(r.value)
    }
    return out
  }

  /** The first send: the start sentence and FIRST_AFTER sentences after it (4 sentences when there is no start) */
  async function firstBatch() {
    const out = []
    let after = -1 // sentences since the start sentence; -1 = not seen yet
    for (;;) {
      const r = await S.stream.next()
      if (r.done) {
        S.exhausted = true
        break
      }
      out.push(r.value)
      if (r.value.atStart) {
        S.startId = r.value.id
        after = 0
      } else if (after >= 0) after++
      if (after >= FIRST_AFTER || (after < 0 && out.length >= FIRST_AFTER)) break
    }
    return out
  }

  function noteSent(list) {
    for (const x of list) S.sent.set(x.id, { cfi: x.cfi, spine: x.spine })
    S.inNative += list.length
  }

  /** Starts a new native stream at the session's cursor (or at the start) and plays it */
  async function restartNative() {
    streamSeq++
    S.streamId = streamSeq
    S.stream = S.handle.sentences({ startSpine: S.spine, startCfi: S.cfi || undefined })
    S.sent = new Map()
    S.inNative = 0
    S.exhausted = false
    S.doneSent = false
    S.failed = false
    S.startId = null
    const first = await firstBatch()
    noteSent(first)
    const args = { streamId: S.streamId, rate: S.rate, sentences: first.map(strip), done: S.exhausted }
    if (S.startId !== null) args.startId = S.startId
    S.doneSent = S.exhausted
    S.started = true
    await native('restart', args)
    S.playing = true
    await feed()
  }

  /** Tops the native queue up while the stream has more: never the whole book at once */
  async function pump() {
    while (S && S.started && !S.failed && !S.doneSent && S.inNative < HIGH_WATER) {
      const batch = await take(Math.min(CHUNK, HIGH_WATER - S.inNative))
      noteSent(batch)
      await native('speak', { streamId: S.streamId, sentences: batch.map(strip), done: S.exhausted })
      S.doneSent = S.exhausted
    }
  }

  /** From an event: a failure of the text is logged and the session stops sending (it is not the end of the book) */
  async function feed() {
    try {
      await pump()
    } catch (e) {
      if (S) S.failed = true
      log('readAloud: the text could not be read: ' + (e && e.message))
    }
  }

  // ---- the session ----
  const openHandle = (ids, savedLocations) => ebook.open(openArgs(ids), { savedLocations: savedLocations || null })

  function newSession(ids, extra) {
    return { ...ids, cfi: null, spine: 0, sentenceId: null, percent: null, fraction: null, rate, playing: false, started: false, handle: null, sent: new Map(), inNative: 0, positionDirty: false, dirty: false, ...extra }
  }

  /** Forgets the session in this core: the timer, the book, the record. Native must be stopped already (or never started) */
  async function forget() {
    if (saveTimer !== null) {
      clearTimer(saveTimer)
      saveTimer = null
    }
    const h = S && S.handle
    if (S) {
      S.sent = new Map()
      S.stream = null
      S.handle = null
    }
    S = null
    try {
      if (h) h.close()
    } catch (e) {
      log('readAloud: close: ' + (e && e.message))
    }
    await forgetRecord()
  }

  /** A new session from `req.cfi` or the start of the book. A running session of another book is stopped first */
  async function startFresh(req) {
    const ids = bookIds(req)
    if (S) await stop()
    const handle = await openHandle(ids, req.savedLocations)
    S = newSession(ids, { cfi: req.cfi || null, spine: req.cfi ? handle.spineOf(req.cfi) : 0, handle })
    try {
      await restartNative()
    } catch (e) {
      await forget()
      throw e
    }
    await saveNow(now())
    return stateOf()
  }

  /**
   * Carries on from the session's cursor: a paused running session plays again; a restored one (after a core restart, or paused
   * before its book was opened here) opens the book and restarts native at the saved sentence.
   */
  async function resumeSession(req) {
    if (!S) throw new Error('nothing to resume')
    if (S.started && S.handle) {
      if (!S.playing) {
        await native('play', { rate: S.rate })
        S.playing = true
        await saveNow(now())
      }
      return stateOf()
    }
    S.handle = await openHandle(S, req && req.savedLocations)
    S.spine = S.cfi ? S.handle.spineOf(S.cfi) : S.spine
    await restartNative()
    await saveNow(now())
    return stateOf()
  }

  /** The saved place of this book when the core has one, else the start (or `req.cfi`) */
  async function begin(req) {
    if (S && sameBook(S, req)) return resumeSession(req)
    return startFresh(req)
  }

  async function pause() {
    if (!S || !S.started) return stateOf()
    if (S.playing) {
      try {
        await native('pause', {})
      } catch (e) {
        log('readAloud: pause failed: ' + (e && e.message))
      }
      S.playing = false
    }
    await saveNow(now())
    return stateOf()
  }

  /** The listener closed it: native stops (also for a restored session, whose queue may be left from before a core restart), the session is forgotten */
  async function stop() {
    if (!S) return stateOf()
    try {
      await native('stop', {})
    } catch (e) {
      log('readAloud: stop failed: ' + (e && e.message))
    }
    await saveNow(now()).catch(() => {})
    await forget()
    return stateOf()
  }

  async function setRate(value) {
    const r = Number(value)
    if (!(r > 0)) return stateOf()
    rate = r
    if (S) {
      S.rate = r
      // While it plays, the speed goes to native now; `play` with the same state keeps it playing
      if (S.started && S.playing) {
        try {
          await native('play', { rate: r })
        } catch (e) {
          log('readAloud: rate failed: ' + (e && e.message))
        }
      }
      await saveNow(now())
    }
    return stateOf()
  }

  function stateOf() {
    if (!S) return { active: false, playing: false, rate }
    return {
      active: true,
      restored: !S.started,
      playing: S.playing,
      libraryItemId: S.serverLibraryItemId || S.localLibraryItemId,
      localLibraryItemId: S.localLibraryItemId,
      serverLibraryItemId: S.serverLibraryItemId,
      title: S.title,
      cfi: S.cfi,
      spine: S.spine,
      sentenceId: S.sentenceId,
      percent: S.percent,
      rate: S.rate,
      failed: !!S.failed
    }
  }

  // ---- events from native ----
  async function onSentenceStart(d) {
    if (!S || !S.started) return
    S.inNative = typeof d.queued === 'number' ? d.queued : S.inNative
    if (S.inNative <= LOW_WATER) await feed()
  }

  async function onSentenceDone(d, t) {
    if (!S || !S.started) return
    const at = at0(t)
    const entry = S.sent.get(d.id)
    S.inNative = typeof d.queued === 'number' ? d.queued : Math.max(0, S.inNative - 1)
    if (entry) {
      S.sent.delete(d.id)
      S.sentenceId = d.id
      S.cfi = entry.cfi
      S.spine = entry.spine
      const fraction = S.handle ? S.handle.percentOf(entry.cfi) : null
      S.fraction = fraction
      if (fraction !== null) S.percent = fraction * 100
      S.positionDirty = true
      await changed(at)
    }
    if (S && S.inNative <= LOW_WATER) await feed()
  }

  async function onState(d, t) {
    if (!S) return
    // Another player took over: the session is forgotten (ttsSession.js: cleanup(false, true))
    if (d.reason === 'stopped') {
      await saveNow(at0(t))
      return forget()
    }
    S.playing = !!d.playing
    return saveNow(at0(t))
  }

  async function onError(d, t) {
    if (!S) return
    log('readAloud: native error: ' + (d.message || ''))
    S.playing = false
    return saveNow(at0(t))
  }

  /** The queue ran out after the last sentence: the book is read to the end (fraction 1), then the session is forgotten */
  async function onEnded(d, t) {
    if (!S) return
    if (S.cfi) await savePosition(at0(t), 1)
    await forget()
  }

  // ---- startup: the switch and the saved session ----
  /** The saved session comes back paused. Nothing is opened or sent until resume() or begin() */
  async function restore() {
    const rec = await db.serial(() => db.store.get(COLLECTIONS.readAloud, KEY))
    if (!rec || !rec.cfi || (!rec.localLibraryItemId && !rec.serverLibraryItemId)) return stateOf()
    streamSeq = Math.max(streamSeq, rec.streamSeq || 0)
    if (rec.rate > 0) rate = rec.rate
    S = newSession(
      { localLibraryItemId: rec.localLibraryItemId || null, serverLibraryItemId: rec.serverLibraryItemId || null, serverConnectionConfigId: rec.serverConnectionConfigId || null, title: rec.title || '' },
      { cfi: rec.cfi, spine: rec.spine || 0, sentenceId: rec.sentenceId ?? null, percent: rec.percent ?? null, rate }
    )
    return stateOf()
  }

  /** Reads the switch (system.flags coreRead, default off) and subscribes to native's events. Call once, when the core is created */
  function start() {
    gate = bridge.call('system', 'flags', {}).then(
      (f) => f?.coreRead === true,
      (e) => {
        log('readAloud: the switch could not be read, the core read-aloud stays off: ' + (e && e.message))
        return false
      }
    )
    bridge.on('readAloud', 'sentenceStart', (d, t) => run(() => onSentenceStart(d || {}, t)).catch(() => {}))
    bridge.on('readAloud', 'sentenceDone', (d, t) => run(() => onSentenceDone(d || {}, t)).catch(() => {}))
    bridge.on('readAloud', 'state', (d, t) => run(() => onState(d || {}, t)).catch(() => {}))
    bridge.on('readAloud', 'error', (d, t) => run(() => onError(d || {}, t)).catch(() => {}))
    bridge.on('readAloud', 'ended', (d, t) => run(() => onEnded(d || {}, t)).catch(() => {}))
    return run(restore).catch((e) => log('readAloud: restore failed: ' + (e && e.message)))
  }

  return {
    start,
    /** Resolves once the switch is known and the saved session (if any) is read */
    ready: () => queue,
    /** The saved place of this book when there is one, else from `req.cfi` or the start of the book */
    begin: (req) => run(() => begin(req || {})),
    /** A new session, from `req.cfi` or the start. Ignores a saved place */
    startFresh: (req) => run(() => startFresh(req || {})),
    /** Carries on from the cursor (a restored session opens its book again) */
    resume: (req) => run(() => resumeSession(req || {})),
    pause: () => run(pause),
    stop: () => run(stop),
    setRate: (r) => run(() => setRate(r)),
    /** For the UI and the tests (no gate: the state as it is in this core) */
    state: () => stateOf()
  }
}
