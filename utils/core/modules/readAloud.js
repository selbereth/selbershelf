/**
 * The read-aloud session, owned by the core (slices S3a and S3b of the read-core branch). Native only speaks and reports events.
 * The core decides the session, the sentence list, the cursor, the position, the percent, the speed, the chapters, the seeks, the
 * history and what is saved.
 *
 * The flag `system.flags` {coreRead} turns the module on. Android and iOS always answer it on (no switch, CoreSwitch.READ_ALOUD_IN_CORE
 * and CoreSwitch.alwaysOn). The browser does not, so with it off every method answers {off: true}, nothing is sent to native and nothing
 * is saved, and the screen's own read-aloud (utils/tts/ttsSession.js) runs there. With it on, the Pebble watch's read-aloud primitives are this module too (modules/pebble.js
 * readAloudTts: the snapshot, play/pause, skips, speed, start and resume), so the watch never reaches the native snapshot or a hidden page.
 *
 * NATIVE CONTRACT (implemented in android/.../core/ReadAloudConnector.kt and the TtsService queue; the events are ReadAloudEvents).
 * The connector is `readAloud`, not `tts`: `tts` is the live connector
 * of today's read-aloud (TtsConnector.kt: pause for the sleep timer; events tts/sentenceDone, which ttsProgress.js and ttsSleep
 * consume), so the new names must not collide with it.
 *
 * Calls, core -> native (each answers {} or fails):
 *   readAloud.restart {streamId, rate, sentences: [{id, text}], startId?, done, title, author, coverUri, voiceId, lang}
 *       drop whatever is queued, keep `sentences` as the text it has (the ones before `startId` are history for rewinding: native
 *       keeps them and does NOT count them in `queued`) and speak from `startId` (the first one, when given; without it from the first
 *       sentence), and play. `done: true` = no sentence follows in this stream. A restart drops the pause before a sentence too
 *       (see pauseBefore). title, author, coverUri (the notification's; '' when none), voiceId and lang (null = the engine's default)
 *       are sent on every restart from the session, so native shows and speaks with them.
 *   readAloud.speak   {streamId, sentences: [{id, text}], done}
 *       append to the queue of the same stream. Sent only as the queue drains (see LOW_WATER / HIGH_WATER below).
 *   readAloud.play    {rate}    resume the queue; `rate` is applied (also how a speed change reaches native while playing)
 *   readAloud.pause   {}        pause and keep the queue
 *   readAloud.stop    {}        stop and clear the queue
 *   readAloud.words   {on}      native sends `word` events (below) only while `on`. Sent when a screen starts or stops asking for words
 *                               (the reader's word highlight); the restart carries `words` too. Off by default: no screen, no events.
 *   readAloud.pauseBefore {id}  pause just before speaking sentence `id` of the current stream, then stay paused. `id: null` cancels
 *                               it. Used for the chapter sleep (tts.js routes armChapter here). Native reports the pause as
 *                               state {playing: false, reason: 'sleep'}; the core then drops the pause (it is used up).
 *                               A restart or play clears it natively; the core re-sends it after a restart (syncPause).
 *
 * Events, native -> core (connector `readAloud`, delivered with the time t native saw them):
 *   sentenceStart {id, queued}  speech of sentence `id` began. `queued` = sentences still in the native queue, this one included
 *   sentenceDone  {id, queued}  sentence `id` finished. `queued` = sentences still in the native queue, after this one
 *   state         {playing, reason?}   reason 'removed' (the app was swiped away) or 'destroyed' (the system destroyed the service):
 *                                      native is gone, the session is kept, not running (restored, as after a core restart);
 *                                      reason 'stopped' (another player took over): the session is forgotten;
 *                                      reason 'focus' (a transient audio-focus loss paused it): native does not resume by itself,
 *                                      it sends focusGained when the focus is back (below); reason 'sleep' (pauseBefore reached)
 *   focusGained  {}             the audio focus is back after a transient loss that paused the speech, sent once. The core resumes
 *                               only if it paused for the focus (S.focusPaused) and the user has not paused or played since
 *   mediaKey     {keyCode}      a media button (notification, media session or headset) while read aloud owns playback. The core
 *                               decides, as TtsService.handleMediaKey did (see onMediaKey). Native sends it on key-down only
 *   rate         {rate}         the speed was changed on native's side (the watch). The core keeps it (store, session) and sends
 *                               nothing back; a change made by the core itself goes through play {rate} as before
 *   error         {message}     the speech failed; the session is kept, paused.
 *                               A command that finds no native session ('no read-aloud session', e.g. after 'removed') is not a
 *                               failure: the core restarts native at the saved place, once (play, speech, see markGone)
 *   word          {id, start, end}  the engine reached a word of sentence `id` being spoken: the range in characters of its text, as
 *                               Android's onRangeStart reports it. Sent only while `words` is on. The core checks it (wordSpan) and
 *                               sends the word to the screen as ui `readAloudWord`; it is never saved
 *   ended         {}            the queue ran out after a stream sent with done: true (the book is finished)
 * Events carry no streamId: native must drop what is queued at a restart, so no event of the old queue arrives after it.
 *
 * What the core does with them: the position is the sentence whose sentenceDone came last (its cfi, its spine); the percent
 * is the position as a fraction of the book, when the locations are known (ebookSentences.js handle.percentOf). The session
 * is kept in the core store (collection `readAloud`, key `session`), not in localStorage, so a core restart rebuilds it: it
 * comes back paused at the saved place, and resume() opens the book again and restarts native from that cursor. The speed is kept
 * in the same collection (key `rate`): it is the one the session starts with, also after the app is closed.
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
 * Seeks (S3b). The core keeps the sentences it has sent in this stream (the buffer, text included, at most BUFFER_MAX). A seek to a
 * sentence in the buffer restarts native from it with the history in front of it (no book read); a seek anywhere else restarts the
 * stream at that place, which reads the book from there. Moves that go backwards past the buffer find the sentences before it with
 * the book's earlier sections (ttsSentences.js earlierSections), so no whole-book list is ever sent. A restart that is not a
 * buffer seek clears a chapter sleep (Kotlin reset(), TtsController.kt:514-516); a buffer seek and a skip keep it (Kotlin's
 * seekToSentence and skip do not reset it).
 *
 * Chapter sleep (one owner: tts.js decides it, this module holds the pause): armChapter(spine) works with or without a session;
 * with none, the next session starts with it. It is not tied to coreTts: tts.js routes its pause here while coreRead is on.
 *
 * Preview at start (item 6): when the core starts and a paused session was saved, preview() runs at once (the book is opened, nothing
 * is sent), and the core emits ui `readAloudPreview` with the preview state ({state: 'ready', items, currentId, chapters, ...} or
 * 'failed' / 'none'). Nothing is shown from the saved place by native.
 *
 * Ported from utils/tts/ttsSession.js (the line numbers are of that file):
 *  - S3a: the start and resume (startSession 396-460, resume 738-747, startFresh 767-786, begin), pause and stop (cleanup 662-683),
 *    the percent (applySentence 857-870, locationsKnown, saveProgressNow 627-640), the restored session (restoreFrom 690-720).
 *  - S3b: seeks: seekInBuffer 354-362, readFrom 366-374, jumpToChapter 376-379, skipChapter 381-389, seekToPercent 391-397,
 *    seekToPercentInChapter 555-560, restartAt 224-232, isBuffered 235-240; skip(count) 556-559 (Kotlin skip, TtsController.kt:438-472
 *    for sentence and paragraph); chapters: buildChapters 157-172 (ttsSentences/epub in ebookSentences.js), updateCurrentChapter
 *    562-576 (kept as chapter, intoChapter), chapterRange 543-553; rewind past the window: earlierSections 251-265 (as a backward walk);
 *    chapter sleep: ttsSleep.js (tts.js owns the sleep; this module takes the pause through the `engine` hook of tts.js);
 *    speed: setRate 430-441 (store instead of localStorage, see above); history: addHistory 620-625 and ebookHistory.js (in the core
 *    store, collection ebookHistory); preview: preview 597-655 (on demand, see preview()).
 *  Ported later: the native speed event `rate` (onNativeRate), the media keys (onMediaKey), the focus regain (onFocusGained).
 *  NOT ported: the sign-in
 *    wait of the restored preview (the book connector does its own), the reader's highlight hook (sentenceHandlers, the UI's job),
 *    the Pebble snapshot (tts.updateSnapshot is still written by ttsProgress.js), the adoptHeadless takeover of a stream the hidden
 *    page is reading (the core has one stream), the ttsSession `catchingUp` burst display (the save is coalesced, see above).
 */
import { COLLECTIONS, localMediaProgressId } from './dbRules'
import { writeReadingPosition, SNAPSHOT_MS, PROGRESS_MS } from './ttsProgress'
import { importOldData, markCoreOwned, markerKey, parseOld } from './readAloudImport'
import { HISTORY_SENTENCES } from './ttsSentences'
import { isFurther, restartOf, markRestart, clearRestart } from './serverPlace'

export const SAVE_MS = SNAPSHOT_MS // the session record (ttsSession.js PERSIST_INTERVAL)
export const POSITION_MS = PROGRESS_MS // the position (ttsSession.js SAVE_PROGRESS_INTERVAL)
export const QUIET_MS = 700 // a burst of done events is written once it has been quiet this long (ttsSession.js RESUME_BURST_QUIET_MS)
export const LOW_WATER = 20 // the native queue is topped up at this many or fewer sentences
export const HIGH_WATER = 60 // ... up to this many
export const CHUNK = 50 // at most this many sentences per call (ttsChunks.js CHUNK_SENTENCES)
export const FIRST_AFTER = 4 // the first send holds this many sentences after the start (ttsChunks.js FIRST_CHUNK_SENTENCES)
export const BUFFER_MAX = 2000 // sentences kept in memory for seeks; the oldest are dropped (a seek to them reads the book again)
export const MAX_SLICE = 300 // a seek inside the buffer re-sends at most this many sentences after its target (else the book is read again)
export const PREVIEW_BEFORE = 6 // sentences shown before the cursor of a restored session (ttsSession.js PREVIEW_BEFORE)
export const PREVIEW_AFTER = 14 // ... and after it (PREVIEW_AFTER)
export const STREAM_STALL_MS = 30000 // the next sentence has not come by then (a section that never loads): the read fails instead of waiting forever
export const PREVIEW_TIMEOUT_MS = 15000 // a book that has not opened by then is not waited for (ttsSession.js PREVIEW_TIMEOUT_MS)
export const KEY = 'session'
export const RATE_KEY = 'rate' // the speed, in the collection readAloud
export const WORDS_LEASE_MS = 4000 // the words stay on only while the screen asks again within this (the screen asks every WORDS_RENEW_MS, coreSession.js)
export const HISTORY_MAX = 100 // events kept per book (ebookHistory.js MAX_EVENTS)
export const EVENT = { START: 'Start', STOP: 'Stop', JUMP: 'Jump', FINISHED: 'Finished' } // ebookHistory.js EVENT (Finished: a finished book started again, its old end)
const OFF = Object.freeze({ off: true })
const SPACE = /\s/

/**
 * The word the engine reported, as the screen draws it: the native range [start, end) clamped to the sentence's text and trimmed of
 * its spaces. Null when no word is left (a range of spaces, a range outside the text, values that are not whole numbers).
 */
export function wordSpan(text, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || typeof text !== 'string') return null
  let a = Math.max(0, start)
  let b = Math.min(text.length, end)
  while (a < b && SPACE.test(text[a])) a++
  while (b > a && SPACE.test(text[b - 1])) b--
  return a < b ? { start: a, end: b } : null
}
/** android.view.KeyEvent codes native sends in readAloud.mediaKey (the same numbers as player.js KEY) */
const KC = { HEADSETHOOK: 79, STOP: 86, NEXT: 87, PREVIOUS: 88, REWIND: 89, FAST_FORWARD: 90, PLAY: 126, PAUSE: 127, PLAY_PAUSE: 85 }

/**
 * The reading history of a book, pure (ebookHistory.js addHistoryEvent without localStorage): the same place twice in a row is one
 * event, and the newer name wins. `events` is the stored list (oldest first); returns the new list.
 */
export function appendHistory(events, { name, cfi, progress = null, now }) {
  const list = Array.isArray(events) ? events.filter((e) => e && typeof e.cfi === 'string' && e.cfi.length > 0) : []
  const last = list[list.length - 1]
  if (last && last.cfi === cfi) {
    last.name = name
    last.timestamp = now
    if (typeof progress === 'number') last.progress = progress
  } else {
    list.push({ timestamp: now, name, cfi, progress: typeof progress === 'number' ? progress : null })
  }
  return list.slice(-HISTORY_MAX)
}

/** The book's ids as the book connector and the save need them. A local (downloaded) copy is read from the file when it exists */
function bookIds(req = {}) {
  const localLibraryItemId = req.localLibraryItemId || null
  const serverLibraryItemId = req.libraryItemId || req.serverLibraryItemId || null
  if (!localLibraryItemId && !serverLibraryItemId) throw new Error('read-aloud needs a book (localLibraryItemId or libraryItemId)')
  return {
    localLibraryItemId,
    serverLibraryItemId,
    serverConnectionConfigId: req.serverConnectionConfigId || null,
    title: req.title || '',
    author: req.author || '',
    coverUri: req.coverUri || '',
    // The item's cover path on the server (media.coverPath): the screen builds the cover of a restored session from it
    coverPath: req.coverPath || null,
    voiceId: req.voiceId || null,
    lang: req.lang || null
  }
}
/** What native shows and speaks with (the notification's title, author and cover; the voice and language), from the session */
const metaOf = (s) => ({ title: s.title || '', author: s.author || '', coverUri: s.coverUri || '', voiceId: s.voiceId || null, lang: s.lang || null })
const openArgs = (r) => (r.localLibraryItemId ? { localLibraryItemId: r.localLibraryItemId } : { libraryItemId: r.serverLibraryItemId, serverConnectionConfigId: r.serverConnectionConfigId })
/**
 * Debug only (the read-aloud e2e script): while the store key debug/traceSpeech is true, each spoken sentence is logged with its id
 * and cfi. Nothing is logged when the key is absent, which is always in a release.
 */
async function traceSpeech(db) {
  try {
    return (await db.store.get('debug', 'traceSpeech')) === true
  } catch (e) {
    return false
  }
}
const sameBook = (r, req) => (!!req.localLibraryItemId && r.localLibraryItemId === req.localLibraryItemId) || (!!req.libraryItemId && r.serverLibraryItemId === req.libraryItemId)

/**
 * @param bridge the core bridge (bridge.call, bridge.on)
 * @param deps.db the db module (db.serial, db.store, db.methods)
 * @param deps.progress the progress module (updateMedia)
 * @param deps.ebook {open(args, opts) -> handle} (ebookSentences.js, reached through core.js)
 * @param deps.now clock (ms); deps.setTimer / clearTimer for the trailing save (the tests give a fake clock)
 * @param deps.tts the sleep timer (tts.js): {sentenceDone(nextSpine), resetChapter()}; both fire and forget (no await: the two queues
 *   wait for each other otherwise)
 */
export function readAloudModule(bridge, { db, progress, ebook, now = () => Date.now(), log = () => {}, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (h) => clearTimeout(h), tts = null, emitToUi = () => {}, serverPlace = null } = {}) {
  let gate = Promise.resolve(false) // the switch, read once by start()
  let legacyOn = false // start() read it: the device had the core on before the switch went (an upgrade, see start)
  let chapterPause = null // a chapter sleep armed while there is no session: the next session starts with it
  let queue = Promise.resolve() // every rule runs here, one after the other
  // The start's import and restore (start): queued on `queue` only after the import, so `ready` waits for this too
  let restored = Promise.resolve()
  let S = null // the session: the persisted fields, plus `handle`, `stream`, `sent`, `buffer` while it runs in this core
  let rate = 1 // the speed when there is no session (a session keeps its own)
  let streamSeq = 0 // numbers the native streams; kept in the record so a core restart does not reuse one
  let lastStoreAt = -Infinity
  let lastPositionAt = -Infinity
  let saveTimer = null
  let recovering = false // a restart at the saved place after native lost its session is under way (one try, no loop)
  let wordsWanted = false // a screen asked for the words of the sentence being read (readAloud.wantWords); off with no screen
  let wordShown = null // the sentence whose word the screen was last sent (null: none; a clear is sent only when it is not null)
  let wordsLease = null // the timer that turns the words off when the screen stops asking (its view is gone without a destroy)

  const run = (fn) => {
    const p = queue.then(() => gate).then(async (on) => {
      if (!on) return OFF
      const r = await fn()
      notify()
      return r
    })
    queue = p.then(
      () => {},
      (e) => log('readAloud: ' + (e && e.message))
    )
    return p
  }

  /** Like run, but no state is sent to the screen: a word event is not a change of the session (it comes many times a second) */
  const runQuiet = (fn) => {
    const p = queue.then(() => gate).then(async (on) => {
      if (on) return fn()
    })
    queue = p.then(
      () => {},
      (e) => log('readAloud: ' + (e && e.message))
    )
    return p
  }

  const native = (method, args = {}) => bridge.call('readAloud', method, args)
  /** What ReadAloudConnector.kt answers when the native service is gone (the swipe, a system destroy) */
  const isGone = (e) => !!e && e.message === 'no read-aloud session'
  const at0 = (t) => (typeof t === 'number' ? t : now())
  // The screen's view of the session (readAloudState): sent after every rule that ran. The chapters go only when they changed
  let lastChapters = null
  function notify() {
    const { chapters, ...rest } = stateOf()
    const key = S ? S.chapters : null // the list's identity: the same list is not sent again
    const msg = key !== lastChapters ? { ...rest, chapters } : rest
    lastChapters = key
    emitToUi('readAloudState', msg)
  }
  /** The sleep timer, told without waiting (see the deps note) */
  const toTts = (fn) => {
    if (!tts) return
    try {
      Promise.resolve(fn()).catch((e) => log('readAloud: sleep timer: ' + (e && e.message)))
    } catch (e) {
      log('readAloud: sleep timer: ' + (e && e.message))
    }
  }

  // ---- the word highlight: sent to the screen only, never saved ----
  /** The screen shows the word of sentence `id` at [start, end) (readAloudWord); the sentence is the one being read */
  function showWord(id, start, end) {
    wordShown = id
    emitToUi('readAloudWord', { id, start, end })
  }
  /** Nothing is highlighted any more (pause, skip, stop, a restart, a lost session). Sent only when a word was shown */
  function clearWord() {
    if (wordShown === null) return
    wordShown = null
    emitToUi('readAloudWord', { id: null })
  }

  // ---- the store (the session record, the speed, the history) and the position writes ----
  const writeRecord = () => db.serial(() => db.store.put(COLLECTIONS.readAloud, KEY, recordOf(S)))
  const forgetRecord = () => db.serial(() => db.store.delete(COLLECTIONS.readAloud, KEY))
  const writeRate = () => db.serial(() => db.store.put(COLLECTIONS.readAloud, RATE_KEY, { rate }))

  function recordOf(s) {
    return {
      localLibraryItemId: s.localLibraryItemId,
      serverLibraryItemId: s.serverLibraryItemId,
      serverConnectionConfigId: s.serverConnectionConfigId,
      title: s.title,
      author: s.author,
      coverUri: s.coverUri,
      coverPath: s.coverPath || null,
      voiceId: s.voiceId,
      lang: s.lang,
      cfi: s.cfi,
      spine: s.spine,
      sentenceId: s.sentenceId,
      percent: s.percent,
      rate: s.rate,
      keepProgress: s.keepProgress,
      streamSeq,
      playing: s.playing,
      // the chapter list and the current chapter's range: a restored session shows them without opening the book
      chapters: s.chapters.map((c) => ({ id: c.id, title: c.title, spine: c.spine })),
      chapterStart: rangeNow().start,
      chapterEnd: rangeNow().end,
      savedAt: now()
    }
  }

  async function savePosition(at, fraction) {
    const s = S
    if (!s || !s.cfi || !s.keepProgress) return
    s.positionDirty = false
    lastPositionAt = at
    if (serverPlace && s.serverLibraryItemId) await serverPlace.noteReached(s.serverLibraryItemId, s.cfi).catch((e) => log('readAloud: ' + (e && e.message)))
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
    if (s.keepProgress && s.dirty && (force || at - lastStoreAt >= SAVE_MS)) {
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
    S.updatedAt = at
    await flush(at)
  }

  /** A change that must be on disk now (pause, stop, state, error, rate) */
  async function saveNow(at) {
    if (!S) return
    S.dirty = true
    S.updatedAt = at
    await flush(at, { force: true })
  }

  /** The history of the book (START, STOP): kept in the core store, one row per book. Same place twice in a row is one event */
  async function addHistory(name, cfi, at) {
    if (!S || !S.keepProgress || !cfi) return
    const itemId = S.serverLibraryItemId || S.localLibraryItemId
    if (!itemId) return
    await recordHistory(itemId, name, cfi, S.handle ? S.handle.percentOf(cfi) : null, at)
  }
  /** One mark in a book's history (the same rule for a session and for a place held with no session running) */
  async function recordHistory(itemId, name, cfi, progress, at) {
    await db.serial(async () => {
      const row = (await db.store.get(COLLECTIONS.ebookHistory, itemId)) || { id: itemId, events: [] }
      row.events = appendHistory(row.events, { name, cfi, progress, now: at })
      await db.store.put(COLLECTIONS.ebookHistory, itemId, row)
    })
  }

  // ---- sending ----
  const strip = (x) => ({ id: x.id, text: x.text })

  /**
   * The next sentence of the stream. A section that never loads would hold the read forever, so after STREAM_STALL_MS the text is
   * treated as failed (it rejects, and the caller's error path takes it as it takes any failure of the text).
   */
  async function nextSentence() {
    let timer = null
    const stalled = new Promise((_, reject) => {
      timer = setTimer(() => reject(new Error('the text did not arrive in time')), STREAM_STALL_MS)
    })
    try {
      return await Promise.race([S.stream.next(), stalled])
    } finally {
      clearTimer(timer)
    }
  }

  /** Takes up to `max` sentences from the stream. Sets `exhausted` when the book has no more. */
  async function take(max) {
    const out = []
    while (out.length < max) {
      const r = await nextSentence()
      if (r.done) {
        S.exhausted = true
        break
      }
      out.push(r.value)
    }
    return out
  }

  /**
   * The first send: the start sentence and FIRST_AFTER sentences after it (4 sentences when there is no start). With a place asked for,
   * the stream yields the history before it first (unflagged, ttsSentences.js), so the send waits for the start: stopping at four
   * sentences before it left native with no startId, and native spoke the history from its first sentence.
   */
  async function firstBatch(wantStart) {
    const out = []
    let after = -1 // sentences since the start sentence; -1 = not seen yet
    for (;;) {
      const r = await nextSentence()
      if (r.done) {
        S.exhausted = true
        break
      }
      out.push(r.value)
      if (r.value.atStart) {
        S.startId = r.value.id
        after = 0
      } else if (after >= 0) after++
      if (after >= FIRST_AFTER || (!wantStart && after < 0 && out.length >= FIRST_AFTER)) break
    }
    return out
  }

  /** Remembers what was sent: the pending sentences (their done events move the cursor) and the buffer (for seeks) */
  function noteSent(list) {
    for (const x of list) {
      S.sent.set(x.id, { cfi: x.cfi, spine: x.spine })
      S.buffer.push({ id: x.id, text: x.text, cfi: x.cfi, spine: x.spine, paragraph: x.paragraph })
    }
    S.inNative += list.length
    if (S.buffer.length > BUFFER_MAX) {
      S.buffer.splice(0, S.buffer.length - BUFFER_MAX)
      S.trimmed = true
    }
  }

  /** Index in the buffer of sentence `id` (ids ascend in the buffer: binary search), -1 when it is not there */
  function indexOfId(id) {
    const buf = S.buffer
    let lo = 0
    let hi = buf.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (buf[mid].id === id) return mid
      if (buf[mid].id < id) lo = mid + 1
      else hi = mid - 1
    }
    return -1
  }

  /**
   * The chapter sleep reaches native as one pause before the first sentence of its spine (sent again after every restart, which
   * clears it natively). The sentence has to be in the buffer; while it is not, the next sends are looked at (noteSent calls this).
   */
  async function syncPause() {
    if (!S || !S.started) return
    let want = null
    if (S.pauseSpine !== null && S.pauseSpine !== undefined) {
      // The first sentence of the spine is chosen once and kept (until a restart or a new arm): it does not move on as speech passes it
      if (S.pauseChosen === null) {
        const after = S.speakingId ?? S.sentenceId ?? -1
        const hit = S.buffer.find((e) => e.id > after && e.spine >= S.pauseSpine)
        if (!hit) return // not sent yet: noteSent looks again
        S.pauseChosen = hit.id
      }
      want = S.pauseChosen
    }
    if (want === S.pauseSentId) return
    S.pauseSentId = want
    try {
      await native('pauseBefore', { id: want })
    } catch (e) {
      log('readAloud: pauseBefore failed: ' + (e && e.message))
    }
  }

  /** A finished book starts again from its first sentence: the old place is kept for restartedFinished (S.finishedFrom) */
  async function restartFromBeginning(oldCfi) {
    S.finishedFrom = { cfi: oldCfi || null }
    await restartNative({ cfi: null, spine: 0, atSpine: false })
    // Its place is its first sentence, as sent (a start from the top has no start id, so the place is not known otherwise)
    if (!S.cfi && S.buffer.length) {
      S.cfi = S.buffer[0].cfi
      S.spine = S.buffer[0].spine
    }
  }

  /** Starts a new native stream at `at` ({cfi, spine, atSpine}) or at the session's cursor, and plays it */
  async function restartNative({ cfi = S.cfi, spine = S.spine, atSpine = false, finishedRule = null } = {}) {
    // A finished book (finishedRule: the caller's finished flag, and the place is not one the user chose) starts again from the beginning
    if (finishedRule && finishedRule.flagged) return restartFromBeginning(cfi)
    clearWord()
    streamSeq++
    S.streamId = streamSeq
    S.cfi = cfi || null
    S.spine = spine
    movedTo(cfi, spine, atSpine)
    S.placeMoved = false
    S.stream = S.handle.sentences(atSpine ? { startSpine: spine, startAtSpine: true } : { startSpine: spine, startCfi: cfi || undefined })
    // Every section from here on is whole in the buffer once the forward stream has passed it. The start section is only whole
    // from its start place, its earlier part is the history (ttsSession.js fullFrom)
    S.fullFrom = cfi && !atSpine ? spine + 1 : spine
    S.sent = new Map()
    S.buffer = []
    S.trimmed = false
    S.inNative = 0
    S.exhausted = false
    S.doneSent = false
    S.failed = false
    S.startId = null
    S.speakingId = null
    S.speakingDone = false
    S.pauseChosen = null
    S.focusPaused = false
    // A place asked for has to be found. When it cannot be, nothing is sent: native would speak the book from its top, and the
    // saved place would move back to it as the speech passes
    const wantStart = !!cfi || atSpine
    if (cfi && !atSpine) {
      try {
        S.handle.compare(cfi, cfi)
      } catch (e) {
        throw new Error('the saved place cannot be read: ' + cfi)
      }
    }
    const first = await firstBatch(wantStart)
    if (wantStart && S.startId === null) throw new Error('the saved place could not be found in the book')
    // Nothing to speak (an empty book, or no text at the place): nothing is sent to native, so nothing is spoken or taken over
    if (!first.length) throw new Error('there is nothing to read in this book')
    // The saved place is the book's last sentence (the stream has nothing after the start): the book is finished, and starts again
    if (finishedRule && wantStart && !atSpine && S.exhausted && first[first.length - 1].id === S.startId) return restartFromBeginning(cfi)
    // A start at a chapter (no cfi asked for) has its place only once its first sentence is known: a save before the speech starts keeps it
    if (S.cfi === null && S.startId !== null) S.cfi = (first.find((x) => x.id === S.startId) || {}).cfi || null
    noteSent(first)
    S.speakingId = S.startId // the sentence the stream starts on is the one being read until native says otherwise
    const args = { ...metaOf(S), streamId: S.streamId, rate: S.rate, sentences: first.map(strip), done: S.exhausted, words: wordsWanted }
    if (S.startId !== null) args.startId = S.startId
    S.doneSent = S.exhausted
    S.started = true
    S.pauseSentId = null // a new stream has no pause before a sentence
    try {
      await native('restart', args)
    } catch (e) {
      markGone()
      throw e
    }
    S.playing = true
    await syncPause()
    await feed()
  }

  /**
   * A seek to a sentence of the buffer: native restarts from it, with the sentences before it as history and everything the stream
   * has sent (so the forward stream carries on from the same place, with no gap). The chapter sleep is kept (Kotlin seekToSentence).
   */
  async function restartFromBuffer(idx) {
    const entry = S.buffer[idx]
    clearWord()
    streamSeq++
    S.streamId = streamSeq
    const list = S.buffer.slice(Math.max(0, idx - HISTORY_SENTENCES))
    S.sent = new Map(S.buffer.slice(idx).map((x) => [x.id, { cfi: x.cfi, spine: x.spine }]))
    S.inNative = S.buffer.length - idx // native queues from the start sentence on; the history before it is not counted
    S.startId = entry.id
    S.speakingId = entry.id
    S.speakingDone = false
    S.pauseChosen = null
    S.cfi = entry.cfi
    S.spine = entry.spine
    movedTo(entry.cfi, entry.spine, false)
    S.positionDirty = true
    S.playing = true
    await native('restart', { ...metaOf(S), streamId: S.streamId, rate: S.rate, sentences: list.map(strip), startId: entry.id, done: S.doneSent, words: wordsWanted })
    S.pauseSentId = null
    await syncPause()
    await feed()
  }

  /** A restart that is not a buffer seek: a chapter sleep is cleared (Kotlin reset) unless `keepSleep` (a skip) */
  async function restartAt(target, keepSleep = false) {
    if (!keepSleep) {
      S.pauseSpine = null
      toTts(() => tts.resetChapter())
    }
    const spine = target.spine ?? (target.cfi ? S.handle.spineOf(target.cfi) : S.spine)
    await restartNative({ cfi: target.cfi || null, spine, atSpine: !!target.atSpine })
  }

  /** Jumps to a place: the buffer when it has it (the chapter sleep stays), else the book is read again from there */
  async function seekTo(target, { keepSleep = false } = {}) {
    if (S) S.backLandingCfi = null
    const idx = bufferIndexOf(target)
    if (idx >= 0) return restartFromBuffer(idx)
    return restartAt(target, keepSleep)
  }

  /**
   * Index in the buffer of the first sentence at or after `target` ({cfi, spine} or {spine, atSpine}), -1 when the buffer cannot
   * say so: the target's section has to be whole in the buffer (the forward stream has passed it), and not too far from the end.
   */
  function bufferIndexOf(t) {
    const buf = S.buffer
    if (!S.handle || !buf.length || t.spine < S.fullFrom) return -1
    const complete = S.exhausted || buf[buf.length - 1].spine > t.spine
    if (!complete) return -1
    let idx
    if (t.atSpine || !t.cfi) {
      idx = buf.findIndex((e) => e.spine === t.spine)
      if (idx < 0 || (idx === 0 && S.trimmed)) return -1
    } else {
      idx = buf.findIndex((e) => e.spine > t.spine || (e.spine === t.spine && S.handle.compare(e.cfi, t.cfi) >= 0))
      if (idx < 0) return -1
    }
    return buf.length - idx > MAX_SLICE ? -1 : idx
  }

  /** Tops the native queue up while the stream has more: never the whole book at once */
  async function pump() {
    while (S && S.started && !S.failed && !S.doneSent && S.inNative < HIGH_WATER) {
      const batch = await take(Math.min(CHUNK, HIGH_WATER - S.inNative))
      noteSent(batch)
      await native('speak', { streamId: S.streamId, sentences: batch.map(strip), done: S.exhausted })
      S.doneSent = S.exhausted
      await syncPause()
    }
  }

  /** From an event: a failure of the text is logged and the session stops sending (it is not the end of the book) */
  async function feed() {
    try {
      await pump()
    } catch (e) {
      if (!S) return
      if (isGone(e)) {
        // Native lost its session under the speech: the session is not running. One restart at the saved place; a second loss
        // while it is restarting stops here (no loop)
        log('readAloud: native lost its session while speaking')
        markGone()
        if (!recovering) {
          recovering = true
          try {
            await resumeSession({})
          } catch (e2) {
            log('readAloud: the restart at the saved place failed: ' + (e2 && e2.message))
          } finally {
            recovering = false
          }
        }
        return
      }
      if (S) S.failed = true
      log('readAloud: the text could not be read: ' + (e && e.message))
    }
  }

  /**
   * Native has no session (it was swiped away or destroyed): nothing runs there, so the session is not running any more. It keeps its
   * place, its record and its chapter sleep; the book is closed (opened again when it is needed) and the stream is released. Nothing is
   * written here: the record already holds the place.
   */
  function markGone({ keepHandle = false } = {}) {
    clearWord()
    if (!S) return
    S.started = false
    S.playing = false
    S.focusPaused = false
    S.stream = null
    S.sent = new Map()
    S.buffer = []
    S.trimmed = false
    S.inNative = 0
    S.exhausted = false
    S.doneSent = false
    S.failed = false
    S.startId = null
    S.speakingId = null
    S.speakingDone = false
    S.pauseSentId = null
    S.pauseChosen = null
    S.preview = null
    const h = S.handle
    if (keepHandle) return
    S.handle = null
    try {
      if (h) h.close()
    } catch (e) {
      log('readAloud: close: ' + (e && e.message))
    }
  }

  // ---- a finished book starts again ----
  /** The finished flag of a download (its local progress row) */
  async function flaggedFinished(ids) {
    if (!ids.localLibraryItemId) return false
    const row = await db.serial(() => db.store.get(COLLECTIONS.localMediaProgress, localMediaProgressId(ids.localLibraryItemId, null)))
    return !!row && row.isFinished === true
  }

  /**
   * A finished book has started again (restartFromBeginning), and the speech has started. The old place goes to the history; the finished flag is
   * cleared on the download and on the server. The place the book has now is the start, saved with the time of the restart: newer than
   * the server's old place (so the sync does not bring it back, and the watch does not take it as further ahead). A start that failed
   * before the speech changed nothing (the callers run this after it).
   */
  async function restartedFinished(oldCfi, at) {
    if (oldCfi) await addHistory(EVENT.FINISHED, oldCfi, at)
    if (S.localLibraryItemId) {
      await db.serial(() => db.methods.setLocalMediaProgressFinished({ localLibraryItemId: S.localLibraryItemId, isFinished: false })).catch((e) => log('readAloud: the restart not saved on the download: ' + (e && e.message)))
    }
    if (S.serverLibraryItemId) {
      // Kept until the server takes it (sync.js sends isFinished false with the place; serverPlace.js restartOf): an offline restart is not lost
      await markRestart(db, S.serverLibraryItemId, at)
      const r = await progress.updateMedia({ libraryItemId: S.serverLibraryItemId, serverConnectionConfigId: S.serverConnectionConfigId, updatePayload: { isFinished: false, lastUpdate: at } }).catch((e) => { log('readAloud: the restart not saved on the server: ' + (e && e.message)); return null })
      if (r && !r.error) await clearRestart(db, S.serverLibraryItemId)
    }
    S.positionDirty = true // the start is saved by the caller's save (the device copy and the server)
  }

  // ---- the session ----
  const openHandle = (ids, savedLocations) => ebook.open(openArgs(ids), { savedLocations: savedLocations || null })

  /**
   * A server book that has a downloaded ebook is read from the download (bookIds: a local copy is read from the file when it exists).
   * Callers that only know the server id (the watch's shelves carry no local id) get the download here, so the place is saved on it
   * too. The download must be the same account's when both are known; a download without an ebook file is not a copy to read.
   */
  async function withDownload(req) {
    if (req.localLibraryItemId || !req.libraryItemId) return req
    const items = await db.store.list(COLLECTIONS.localLibraryItems)
    const copy = items.find((i) => i.libraryItemId === req.libraryItemId && i.media && i.media.ebookFile && (!req.serverConnectionConfigId || !i.serverConnectionConfigId || i.serverConnectionConfigId === req.serverConnectionConfigId))
    return copy ? { ...req, localLibraryItemId: copy.id } : req
  }

  function newSession(ids, extra) {
    return {
      ...ids,
      cfi: null,
      spine: 0,
      sentenceId: null,
      percent: null,
      fraction: null,
      rate,
      playing: false,
      started: false,
      keepProgress: true,
      handle: null,
      sent: new Map(),
      buffer: [],
      trimmed: false,
      inNative: 0,
      speakingId: null,
      speakingDone: false,
      pauseSpine: null,
      pauseSentId: null,
      pauseChosen: null,
      chapters: [],
      chapterIndex: -1,
      intoChapter: 0,
      preview: null,
      positionDirty: false,
      dirty: false,
      updatedAt: 0, // when the core last changed the session (ms): the watch compares it with the audiobook's
      ...extra
    }
  }

  /** Forgets the session in this core: the timer, the book, the record. Native must be stopped already (or never started) */
  async function forget() {
    clearWord()
    if (saveTimer !== null) {
      clearTimer(saveTimer)
      saveTimer = null
    }
    const h = S && S.handle
    if (S) {
      S.sent = new Map()
      S.buffer = []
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

  /** Loads the book's chapters into the session (from its table of contents, once the book is open) */
  function setChapters() {
    S.chapters = S.handle.chapters().map((c) => ({ id: c.id, title: c.title, spine: c.spine }))
    S.chapterIndex = chapterIndexOf(S.spine)
  }

  /** A new session from `req.cfi` or the start of the book. A running session of another book is stopped first */
  async function startFresh(given) {
    const req = await withDownload(given)
    const ids = bookIds(req)
    if (S) await stop()
    const handle = await openHandle(ids, req.savedLocations)
    // A place the user chose (the reader page, a tapped sentence) is kept even on a finished book; a saved one is not (finishedRule)
    const finishedRule = req.chosenPlace === true ? null : { flagged: req.finished === true || (await flaggedFinished(ids)) }
    const cfi = req.cfi || null
    S = newSession(ids, { cfi, spine: cfi ? handle.spineOf(cfi) : 0, handle, keepProgress: req.keepProgress !== false, rate })
    S.pauseSpine = chapterPause
    chapterPause = null
    setChapters()
    // A start that did not get the server's place holds it before anything is saved (serverPlace.js): no place is sent until it is known
    if (req.serverPlaceKnown === false && serverPlace && S.serverLibraryItemId && S.keepProgress) await holdServerPlace(S)
    try {
      await restartNative({ cfi: S.cfi, spine: S.spine, finishedRule })
    } catch (e) {
      await forget()
      throw e
    }
    if (S.finishedFrom) await restartedFinished(S.finishedFrom.cfi, now())
    await addHistory(EVENT.START, S.cfi, now())
    await saveNow(now())
    return stateOf()
  }

  /** Holds the server's place of this session's book, and asks the server for it (the answer comes through decideHold) */
  async function holdServerPlace(s) {
    await serverPlace.hold({ libraryItemId: s.serverLibraryItemId, localLibraryItemId: s.localLibraryItemId, serverConnectionConfigId: s.serverConnectionConfigId, reached: s.cfi })
    serverPlace.ask(s.serverLibraryItemId).catch((e) => log('readAloud: ' + (e && e.message)))
  }

  /**
   * The server answered for a held place (serverPlace.js calls this, through the run queue). Returns true when the hold is decided
   * and released. No answer: the hold stands. No place (or the book finished): carry on and send the device's place as usual.
   * A further place: stop speaking, keep the device's place in the history, move to the server's place and stay paused there.
   * A place that is not further: carry on. With no session of the book running, the device's place is the one it stopped at.
   */
  async function decideHold(hold, answer) {
    if (!answer.answered) return false
    // A restart made on this device (not yet on the server) is newer than a server place that is older than it: the restart stands,
    // and the device's place goes up with its isFinished false (its finished place is the old end, so the server's is not further)
    const restart = await restartOf(db, hold.libraryItemId)
    if (restart && !(answer.lastUpdate >= restart.at)) return carryOnRestart(hold, restart)
    // The server's place is newer than the restart (or there was none): the server's state is taken
    if (restart) await clearRestart(db, hold.libraryItemId)
    if (answer.isFinished) log('readAloud: the server says the book is finished: its place is not moved to')
    const serverCfi = answer.cfi && !answer.isFinished ? answer.cfi : null
    if (S && S.serverLibraryItemId === hold.libraryItemId) {
      if (!serverCfi) return releaseAndPush(hold.libraryItemId, S)
      const handle = await ownHandle()
      if (!handle) return false // the book cannot be opened now: the hold stands, asked again later
      if (!isFurther(handle, serverCfi, S.cfi)) return releaseAndPush(hold.libraryItemId, S)
      await moveToServerPlace(serverCfi, handle)
      await serverPlace.release(hold.libraryItemId)
      return true
    }
    // No session of this book is running: the device's place is the one it stopped at (kept with the hold)
    if (!serverCfi) return serverPlace.release(hold.libraryItemId).then(() => true)
    let handle = null
    try {
      handle = await ebook.open({ localLibraryItemId: hold.localLibraryItemId, libraryItemId: hold.libraryItemId, serverConnectionConfigId: hold.serverConnectionConfigId }, {})
    } catch (e) {
      log('readAloud: the held book cannot be opened: ' + (e && e.message))
      return false
    }
    try {
      if (isFurther(handle, serverCfi, hold.reached)) {
        if (hold.reached) await recordHistory(hold.libraryItemId || hold.localLibraryItemId, EVENT.STOP, hold.reached, handle.percentOf(hold.reached), now())
        if (hold.localLibraryItemId) {
          await writeReadingPosition({ db, progress, log }, { localLibraryItemId: hold.localLibraryItemId, ebookLocation: serverCfi, ebookFraction: handle.percentOf(serverCfi), at: now() })
        }
        emitToUi('readAloudNotice', { message: 'Read aloud moved to where you read on the server' })
      }
    } finally {
      try {
        handle.close()
      } catch (e) {
        log('readAloud: close: ' + (e && e.message))
      }
    }
    await serverPlace.release(hold.libraryItemId)
    return true
  }

  /** The session's book, open (opened when a restored session has not opened it yet); null when it cannot be opened now */
  async function ownHandle() {
    try {
      await ensureHandle()
      return S.handle
    } catch (e) {
      log('readAloud: the held book cannot be opened now: ' + (e && e.message))
      return null
    }
  }

  /**
   * A restart the server has not taken yet, and a server place older than it: the server gets isFinished false (no place, so the hold
   * does not refuse it), then the hold is released and the device's place goes at once (carry on from the restart).
   */
  async function carryOnRestart(hold, restart) {
    const r = await progress.updateMedia({ libraryItemId: hold.libraryItemId, serverConnectionConfigId: hold.serverConnectionConfigId, updatePayload: { isFinished: false, lastUpdate: restart.at } }).catch(() => null)
    if (r && !r.error) await clearRestart(db, hold.libraryItemId)
    if (S && S.serverLibraryItemId === hold.libraryItemId) return releaseAndPush(hold.libraryItemId, S)
    await serverPlace.release(hold.libraryItemId)
    return true
  }

  /** Released first (the place may now be sent), then the device's place is sent at once (carry on as usual) */
  async function releaseAndPush(libraryItemId, s) {
    await serverPlace.release(libraryItemId)
    if (s.cfi && s.keepProgress) await savePosition(now())
    return true
  }

  /**
   * The server's place is further: the device's place is kept in the history, native stops, and the session moves to the server's
   * place, paused (a play restarts native there). Only the device is written; the server already has this place.
   */
  async function moveToServerPlace(serverCfi, handle) {
    const reached = S.cfi
    if (reached && S.keepProgress) await addHistory(EVENT.STOP, reached, now())
    if (S.started) {
      try {
        await native('stop', {})
      } catch (e) {
        if (!isGone(e)) log('readAloud: stop before the move failed: ' + (e && e.message))
      }
    }
    markGone({ keepHandle: true })
    S.playing = false
    S.focusPaused = false
    S.cfi = serverCfi
    S.spine = handle.spineOf(serverCfi)
    S.sentenceId = null
    S.preview = null
    movedTo(serverCfi, S.spine, false)
    updateChapter(S.spine)
    S.updatedAt = now()
    S.dirty = true
    S.positionDirty = false
    await writeRecord()
    if (S.localLibraryItemId && S.keepProgress) {
      await writeReadingPosition({ db, progress, log }, { localLibraryItemId: S.localLibraryItemId, ebookLocation: serverCfi, ebookFraction: S.fraction, at: now() })
    }
    S.dirty = false
    emitToUi('readAloudNotice', { message: 'Read aloud moved to where you read on the server' })
  }

  /** A restored session opens its book when a command needs it (the chapters, the locations, the place) */
  async function ensureHandle() {
    if (S.handle) return
    S.handle = await openHandle(S, null)
    setChapters()
  }

  /**
   * Carries on from the session's cursor: a paused running session plays again; a restored one (after a core restart, or paused
   * before its book was opened here) opens the book (or keeps the one preview opened) and restarts native at the saved sentence.
   */
  async function resumeSession(req) {
    if (!S) throw new Error('nothing to resume')
    S.error = null
    if (S.started && S.handle && !S.placeMoved) return play()
    if (!S.handle) {
      S.handle = await openHandle(S, req && req.savedLocations)
      setChapters()
    }
    S.spine = S.cfi ? S.handle.spineOf(S.cfi) : S.spine
    S.preview = null
    // A place the user moved to while paused is kept (placeMoved); a saved one at the last sentence, or a finished flag, starts again
    const finishedRule = S.placeMoved === true ? null : { flagged: await flaggedFinished(S) }
    const was = { cfi: S.cfi, spine: S.spine }
    S.finishedFrom = null
    try {
      await restartNative({ cfi: S.cfi, spine: S.spine, finishedRule })
    } catch (e) {
      Object.assign(S, was) // a start that failed keeps the saved place
      throw e
    }
    if (S.finishedFrom) await restartedFinished(S.finishedFrom.cfi, now())
    await addHistory(EVENT.START, S.cfi, now())
    await saveNow(now())
    return stateOf()
  }

  /** The saved place of this book when the core has one, else the start (or `req.cfi`) */
  async function begin(req) {
    if (S && sameBook(S, req)) return resumeSession(req)
    return startFresh(req)
  }

  async function pause() {
    clearWord()
    if (!S || !S.started) return stateOf()
    S.focusPaused = false
    if (S.playing) {
      try {
        await native('pause', {})
      } catch (e) {
        if (isGone(e)) markGone()
        else log('readAloud: pause failed: ' + (e && e.message))
      }
      S.playing = false
      await addHistory(EVENT.STOP, S.cfi, now())
    }
    await saveNow(now())
    return stateOf()
  }

  /** The listener closed it: native stops (also for a restored session, whose queue may be left from before a core restart), the session is forgotten */
  async function stop() {
    clearWord()
    if (!S) return stateOf()
    try {
      await native('stop', {})
    } catch (e) {
      log('readAloud: stop failed: ' + (e && e.message))
    }
    await saveNow(now()).catch(() => {})
    if (serverPlace && S.serverLibraryItemId) await serverPlace.noteReached(S.serverLibraryItemId, S.cfi).catch(() => {})
    await forget()
    return stateOf()
  }

  async function setRate(value) {
    const r = Number(value)
    if (!(r > 0)) return stateOf()
    rate = r
    await writeRate().catch((e) => log('readAloud: the speed not saved: ' + (e && e.message)))
    if (S) {
      S.rate = r
      // While it plays, the speed goes to native now; `play` with the same state keeps it playing
      if (S.started && S.playing) {
        try {
          await native('play', { rate: r })
        } catch (e) {
          if (!isGone(e)) log('readAloud: rate failed: ' + (e && e.message))
          else {
            markGone()
            await resumeSession({}).catch((e2) => log('readAloud: rate restart failed: ' + (e2 && e2.message)))
          }
        }
      }
      await saveNow(now())
    }
    return stateOf()
  }

  // ---- chapters ----
  /** Index of the last chapter of `chapters` that starts at or before `spine` (-1 before the first). Pure: a restored session has no book open */
  function indexAtSpine(chapters, spine) {
    let index = -1
    for (let i = 0; i < chapters.length && chapters[i].spine <= spine; i++) index = i
    return index
  }

  /**
   * The session moved to a new place (a restart, a jump, a seek): the percent is the new place's now, not when native reports the
   * sentence (its events come seconds later, and the watch's reply is built in between). The chapter is set by the chapter skip.
   */
  function movedTo(cfi, spine, atSpine) {
    if (S.handle) {
      const f = fractionAt(cfi, spine, atSpine)
      if (typeof f === 'number') {
        S.fraction = f
        S.percent = f * 100
      }
    }
  }

  /**
   * The fraction of the book at a place: from the locations when they are known, else the chapter estimate (ebookSentences.js
   * estimateOf), so the percent and the saved fraction keep moving while the locations are missing. Null with no book open.
   */
  function fractionAt(cfi, spine, atSpine = false) {
    if (!S || !S.handle) return null
    const exact = cfi && !atSpine ? S.handle.percentOf(cfi) : S.handle.percentOfSpine(spine)
    if (typeof exact === 'number') return exact
    return typeof S.handle.estimateOf === 'function' ? S.handle.estimateOf(spine) : null
  }

  /**
   * The current chapter's range in percent. Computed while the book is open; kept with its index, so a restored session (book not open)
   * still has the range it was saved with.
   */
  function rangeNow() {
    if (!S) return { start: 0, end: 0 }
    if (S.handle && S.chapterIndex >= 0) S.range = { index: S.chapterIndex, ...chapterRangeOf(S.chapterIndex) }
    return S.range && S.range.index === S.chapterIndex ? S.range : { start: 0, end: 0 }
  }

  /** Index of the last chapter that starts at or before `spine` (-1 before the first) */
  function chapterIndexOf(spine) {
    return indexAtSpine(S ? S.chapters : [], spine)
  }

  /** Where chapter `index` starts and ends in the book as percentages, from the locations. 0/0 when not known (ttsSession.js chapterRange) */
  function chapterRangeOf(index) {
    if (!S || !S.handle || index < 0 || !S.chapters[index]) return { start: 0, end: 0 }
    const start = S.handle.percentOfSpine(S.chapters[index].spine)
    const next = S.chapters[index + 1]
    const end = next ? S.handle.percentOfSpine(next.spine) : 1
    if (start === null || end === null || end <= start) return { start: 0, end: 0 }
    return { start: start * 100, end: end * 100 }
  }

  /** The chapter of the sentence being read: a change restarts the count of sentences into it (ttsSession.js updateCurrentChapter) */
  function updateChapter(spine) {
    const index = chapterIndexOf(spine)
    if (index !== S.chapterIndex) {
      S.chapterIndex = index
      S.intoChapter = 0
    }
    S.intoChapter++
  }

  // ---- moving the cursor ----
  /**
   * A reader of the sentences around the buffer, by absolute index: negative and past-the-end indexes are read from the book
   * (the sentences after the buffer, the sentences before it with the earlier sections). Returns null past either end of the book.
   */
  function sentenceReader(buf = S.buffer) {
    const first = buf[0]
    const last = buf[buf.length - 1]
    const fwd = []
    const bwd = []
    let fwdIt = null
    let bwdIt = null
    async function* after() {
      let seen = false
      for await (const s of S.handle.sentences({ startSpine: last.spine, startCfi: last.cfi })) {
        if (!seen) {
          if (s.atStart) seen = true
          continue
        }
        yield s
      }
    }
    async function* before() {
      for await (const block of S.handle.earlier({ startSpine: first.spine, startCfi: first.cfi })) {
        for (let i = block.sentences.length - 1; i >= 0; i--) yield block.sentences[i]
      }
    }
    return async (i) => {
      if (i >= 0 && i < buf.length) return buf[i]
      if (i >= buf.length) {
        fwdIt = fwdIt || after()
        while (fwd.length < i - buf.length + 1) {
          const r = await fwdIt.next()
          if (r.done) return null
          fwd.push(r.value)
        }
        return fwd[i - buf.length]
      }
      bwdIt = bwdIt || before()
      while (bwd.length < -i) {
        const r = await bwdIt.next()
        if (r.done) return null
        bwd.push(r.value)
      }
      return bwd[-i - 1]
    }
  }

  /** `n` sentences from `idx` (n < 0 backwards), stopping at the ends of the book */
  async function stepSentences(at, idx, n) {
    const dir = Math.sign(n)
    let i = idx
    for (let k = 0; k < Math.abs(n); k++) {
      if (!(await at(i + dir))) break
      i += dir
    }
    return i
  }

  /**
   * The index the back step counts from when the last back press landed on `landedCfi`: that landing when it is in the paragraph of `i`
   * (the press stayed there), or when `i` starts a paragraph and the landing is the start of the paragraph before it (native read on
   * from the landing, so a second press walks on). Otherwise `i`.
   */
  async function landingIndex(at, i, landedCfi) {
    for (let k = i; ; k--) {
      const c = await at(k)
      if (!c) break
      if (c.cfi === landedCfi) return k
      const q = await at(k - 1)
      if (!q || q.paragraph !== c.paragraph) break
    }
    const before = await at(i - 1)
    const cur = await at(i)
    if (!before || !cur || before.paragraph === cur.paragraph) return i
    for (let k = i - 1; ; k--) {
      const c = await at(k)
      if (!c) break
      if (c.cfi === landedCfi) return k
      const q = await at(k - 1)
      if (!q || q.paragraph !== c.paragraph) break
    }
    return i
  }

  /**
   * `n` paragraphs from `idx`, as Kotlin's skip("paragraph") (TtsController.kt:441-460). Back: the start of the current paragraph, or of
   * the previous one when already at its start. `landedCfi` is the sentence the last back press went to (see landingIndex): a press
   * that starts there goes on to the paragraph before it.
   */
  async function stepParagraphs(at, idx, n, landedCfi = null) {
    let i = idx
    for (let k = 0; k < Math.abs(n); k++) {
      if (n > 0) {
        const cur = await at(i)
        if (!cur) break
        let j = i
        while ((await at(j + 1))?.paragraph === cur.paragraph) j++
        if (!(await at(j + 1))) break
        i = j + 1
      } else {
        const from = landedCfi ? await landingIndex(at, i, landedCfi) : i
        const cur = await at(from)
        const prev = await at(from - 1)
        if (!cur || !prev) break
        // The start of the current paragraph, or of the previous one when already at the start
        const p = prev.paragraph === cur.paragraph ? cur.paragraph : prev.paragraph
        let j = from - 1
        while ((await at(j - 1))?.paragraph === p) j--
        i = j
      }
    }
    return i
  }

  /** Moves by `count` sentences or paragraphs from the sentence being read (Kotlin skip, TtsController.kt:438-472). The chapter sleep stays */
  async function skip(by, count) {
    clearWord()
    if (!S) return stateOf()
    const n = Math.trunc(Number(count)) || 0
    if (!n) return stateOf()
    const backParagraph = by === 'paragraph' && n < 0
    // Only a back paragraph skip after a back paragraph skip walks on from its landing (stepParagraphs)
    const landedCfi = backParagraph ? S.backLandingCfi || null : null
    S.backLandingCfi = null
    // A restored session (not running) restarts at its place, as before. A running paused one moves without speaking (skipWhilePaused)
    if (!S.started) await resumeSession({})
    if (!S.started) return stateOf()
    if (!S.playing) return skipWhilePaused(by, n, landedCfi)
    // The sentence being read, or the one after it when that one has finished
    const baseId = S.speakingId === null ? null : S.speakingDone ? S.speakingId + 1 : S.speakingId
    const base = baseId === null ? -1 : indexOfId(baseId)
    if (base < 0) return stateOf()
    const at = sentenceReader()
    const target = by === 'paragraph' ? await stepParagraphs(at, base, n, landedCfi) : await stepSentences(at, base, n)
    if (target === base) return stateOf()
    const entry = await at(target)
    if (!entry) return stateOf()
    if (backParagraph) S.backLandingCfi = entry.cfi
    const idx = target >= 0 && target < S.buffer.length ? target : -1
    if (idx >= 0) return restartFromBuffer(idx)
    await restartAt({ cfi: entry.cfi, spine: entry.spine }, true)
    return stateOf()
  }

  /**
   * The sentences a paused skip counts from, as a reader's buffer and the index of the sentence being read. The running session's
   * buffer when it holds that sentence; else the book from the saved place (a restored session has no buffer).
   */
  async function pausedAnchor() {
    if (S.started && S.buffer.length) {
      const baseId = S.speakingId === null ? null : S.speakingDone ? S.speakingId + 1 : S.speakingId
      const base = baseId === null ? -1 : indexOfId(baseId)
      if (base >= 0) return { buf: S.buffer, base }
    }
    if (!S.cfi) return null
    // The history the book gives before the place, then the place itself (flagged atStart), as a sentence stream starts
    const buf = []
    for await (const s of S.handle.sentences({ startSpine: S.spine, startCfi: S.cfi })) {
      buf.push({ id: s.id, text: s.text, cfi: s.cfi, spine: s.spine, paragraph: s.paragraph })
      if (s.atStart) return { buf, base: buf.length - 1 }
    }
    return null
  }

  /**
   * A skip while a running session is paused: as Kotlin's skip but nothing is spoken. The place moves to the target sentence and is saved;
   * native's paused queue is released (stop), so a play restarts native there (resumeSession). The book stays open.
   */
  async function skipWhilePaused(by, n, landedCfi = null) {
    if (!S.handle) await preview() // opens the book (nothing is sent)
    if (!S || !S.handle) return stateOf()
    const anchor = await pausedAnchor()
    if (!anchor) return stateOf()
    const at = sentenceReader(anchor.buf)
    const target = by === 'paragraph' ? await stepParagraphs(at, anchor.base, n, landedCfi) : await stepSentences(at, anchor.base, n)
    if (target === anchor.base) return stateOf()
    const entry = await at(target)
    if (!entry) return stateOf()
    if (by === 'paragraph' && n < 0) S.backLandingCfi = entry.cfi
    if (S.started) {
      try {
        await native('stop', {})
      } catch (e) {
        if (!isGone(e)) log('readAloud: stop failed: ' + (e && e.message))
      }
    }
    // The native queue is released and the buffer dropped; the session stays started (so the next skip is a paused skip too) and
    // the book stays open. placeMoved: a play restarts native at the new place (resumeSession)
    markGone({ keepHandle: true })
    S.started = true
    S.doneSent = true
    S.placeMoved = true
    S.cfi = entry.cfi
    S.spine = entry.spine
    S.chapterIndex = chapterIndexOf(entry.spine)
    S.intoChapter = 0
    movedTo(entry.cfi, entry.spine, false)
    S.positionDirty = true
    await saveNow(now())
    const { items, currentId } = await previewSentences(S.handle, S.spine, S.cfi)
    S.preview = { state: 'ready', items, currentId }
    emitToUi('readAloudPreview', previewOf()) // the sentences around the new place, for the screen
    return stateOf()
  }

  /** Jump to the text the reader shows: from the top of the page `cfi` (ttsSession.js readFrom) */
  async function readFrom(cfi) {
    if (!S || !cfi) return stateOf()
    if (!S.started) await ensureHandle()
    if (!S.handle) return stateOf()
    await seekTo({ cfi, spine: S.handle.spineOf(cfi) })
    if (!S.playing) await play()
    return stateOf()
  }

  async function play() {
    if (!S || S.playing) return stateOf()
    S.error = null
    if (!S.started || S.placeMoved) return resumeSession({})
    S.focusPaused = false
    try {
      await native('play', { rate: S.rate })
    } catch (e) {
      if (!isGone(e)) throw e
      // Native has no session: the session restarts at its place (once), it is not an error
      log('readAloud: native has no session: restarting at the saved place')
      markGone()
      return resumeSession({})
    }
    S.playing = true
    await saveNow(now())
    return stateOf()
  }

  /** The start of chapter `index` (ttsSession.js jumpToChapter) */
  async function jumpToChapter(index) {
    if (!S) return stateOf()
    if (!S.started) await ensureHandle()
    const chapter = S.chapters[index]
    if (!chapter) return stateOf()
    const idx = bufferIndexOf({ spine: chapter.spine, atSpine: true })
    if (idx >= 0) return restartFromBuffer(idx)
    await restartAt({ spine: chapter.spine, atSpine: true }, false)
    return stateOf()
  }

  /**
   * @param {number} direction 1 = next chapter, -1 = the start of this chapter (or of the previous one when near the start).
   * Playing: the session restarts at the chapter and the place is saved. Paused or restored: see skipChapterWhilePaused.
   */
  async function skipChapter(direction) {
    if (!S) return stateOf()
    S.backLandingCfi = null // a new place: the next back paragraph skip starts from it
    if (!S.playing) return skipChapterWhilePaused(direction)
    if (!S.chapters.length) return stateOf()
    const current = S.chapterIndex
    // Already into this chapter: go to its start. Otherwise the previous chapter.
    const index = direction > 0 ? current + 1 : current >= 0 && S.intoChapter > 3 ? current : Math.max(current - 1, 0)
    if (!S.chapters[index]) return stateOf() // the last chapter forward: nothing to go to, the place stays
    await jumpToChapter(index)
    // The chapter the skip went to is the current one now, not when native reports its first sentence (the watch reads it at once)
    if (S && S.chapters[index]) {
      S.chapterIndex = index
      S.intoChapter = 0
    }
    if (S.cfi) await saveNow(now()) // the new place (never a missing one)
    return stateOf()
  }

  /**
   * A chapter skip while paused (a paused running session, or a restored one: after the app was closed or swiped away, its book not
   * open yet). Nothing is spoken: the cursor moves to the start of the chapter and is saved, and the session is restored at that place,
   * so a later play restarts native there. Backward from inside a chapter goes to its start, from its start to the one before.
   * A chapter whose start cannot be found in the book (no locations) changes nothing and saves nothing.
   */
  async function skipChapterWhilePaused(direction) {
    if (!S.handle) await preview() // opens the book (nothing is sent)
    if (S && !S.handle) await ensureHandle() // the preview did not open it in time: the book is needed for the chapter
    if (!S || !S.handle || !S.chapters.length) return stateOf()
    const current = S.chapterIndex
    const currentStart = current >= 0 ? await chapterStartOf(current) : null
    const pastStart = !!currentStart && !!S.cfi && S.handle.compare(S.cfi, currentStart.cfi) > 0
    const index = direction > 0 ? current + 1 : pastStart ? current : Math.max(current - 1, 0)
    const start = S.chapters[index] ? await chapterStartOf(index) : null
    if (!start) return stateOf()
    const cfi = start.cfi
    const fraction = fractionAt(cfi, start.spine)
    const range = { index, ...chapterRangeOf(index) }
    // A paused native queue still holds the old chapter's sentences: native stops, then the session is not running (the one
    // way to get there, markGone). Play restarts native at the new place (resumeSession)
    if (S.started) {
      try {
        await native('stop', {})
      } catch (e) {
        if (!isGone(e)) log('readAloud: stop failed: ' + (e && e.message))
      }
    }
    markGone()
    S.placeMoved = true // the chapter the user chose is kept by the resume (resumeSession)
    S.cfi = cfi
    S.spine = start.spine
    S.chapterIndex = index
    S.intoChapter = 0
    S.range = range
    if (typeof fraction === 'number') {
      S.fraction = fraction
      S.percent = fraction * 100
    }
    S.positionDirty = true
    await saveNow(now())
    emitToUi('readAloudPreview', await preview()) // the sentences around the new place, for the screen
    return stateOf()
  }

  /**
   * Where chapter `index` starts: {cfi, spine}. From the locations when they are known (the place at the chapter's percentage); else
   * from the book's text, the first sentence of its section (a restored session's locations are still being generated, or never are).
   * null when the book has no such section or no text in it.
   */
  async function chapterStartOf(index) {
    const chapter = S && S.handle && S.chapters[index]
    if (!chapter) return null
    const percent = S.handle.percentOfSpine(chapter.spine)
    if (typeof percent === 'number') {
      const cfi = S.handle.cfiFromPercent(percent)
      if (cfi) return { cfi, spine: chapter.spine }
    }
    for await (const s of S.handle.sentences({ startSpine: chapter.spine, startAtSpine: true })) {
      // The history before the section is yielded first: the start is the first sentence of the section (or of the next one with text)
      if (s.spine >= chapter.spine) return { cfi: s.cfi, spine: s.spine }
    }
    return null
  }

  /** @param {number} percent 0-100 of the whole book; needs the locations (nothing happens while they are not known) */
  async function seekToPercent(percent) {
    if (!S) return stateOf()
    if (!S.started) await ensureHandle()
    if (!S.handle) return stateOf()
    const cfi = S.handle.cfiFromPercent(Math.min(Math.max(Number(percent) || 0, 0), 100) / 100)
    if (!cfi) return stateOf()
    await seekTo({ cfi, spine: S.handle.spineOf(cfi) })
    return stateOf()
  }

  /** @param {number} percent 0-100 within the current chapter */
  async function seekToPercentInChapter(percent) {
    const { start, end } = S ? chapterRangeOf(S.chapterIndex) : { start: 0, end: 0 }
    if (end <= start) return seekToPercent(percent)
    return seekToPercent(start + (Math.min(Math.max(Number(percent) || 0, 0), 100) / 100) * (end - start))
  }

  /** Chapter sleep: native pauses before the first sentence of `untilSpine` (null: cancel). Called by tts.js (the owner of the sleep) */
  async function armChapter(untilSpine) {
    return run(async () => {
      const u = untilSpine === null || untilSpine === undefined ? null : untilSpine
      if (!S) {
        chapterPause = u // no session yet: the next one starts with it
        return { ok: true, pending: true }
      }
      S.pauseSpine = u
      S.pauseChosen = null
      await syncPause() // a restored (paused) session has no native stream yet: syncPause waits for the restart
      return { ok: true }
    })
  }

  // ---- the preview of a restored session (on demand: nothing is opened until it is asked for) ----
  /**
   * The book is opened to show a restored (paused) session: the sentences around the cursor, the chapters and where the cursor is in
   * them. Nothing is sent to native. A later resume uses the same open book. Answers the preview state: {state: 'ready' | 'failed'
   * | 'none', ...}.
   */
  async function preview() {
    if (!S) return { state: 'none' }
    if (S.started) return previewOf()
    if (S.preview && S.preview.state === 'ready') return previewOf()
    let timer = null
    const timeout = new Promise((resolve) => {
      timer = setTimer(resolve, PREVIEW_TIMEOUT_MS)
    })
    try {
      const opened = S.handle ? Promise.resolve(S.handle) : openHandle(S, null)
      const handle = await Promise.race([opened, timeout.then(() => null)])
      if (!handle) {
        log('readAloud: the restored session did not open in time, showing the cover')
        if (S && !S.handle) opened.then((h) => h && h.close?.()).catch(() => {})
        S.preview = { state: 'failed' }
        return previewOf()
      }
      if (!S) return { state: 'none' }
      if (!S.handle) {
        S.handle = handle
        setChapters()
      }
      const { items, currentId } = await previewSentences(S.handle, S.spine, S.cfi)
      S.preview = { state: 'ready', items, currentId }
    } catch (e) {
      log('readAloud: failed to show the restored session: ' + (e && e.message))
      if (S) S.preview = { state: 'failed' }
    } finally {
      clearTimer(timer)
    }
    return previewOf()
  }

  /** The sentences around the cursor, as the speech view lists them: { items: [{id, text, paragraph}], currentId } */
  async function previewSentences(handle, startSpine, startCfi) {
    const all = []
    let startIndex = -1
    for await (const sentence of handle.sentences({ startSpine, startCfi: startCfi || undefined })) {
      all.push({ id: sentence.id, text: sentence.text, paragraph: sentence.paragraph })
      if (sentence.atStart) startIndex = all.length - 1
      if (startIndex >= 0 && all.length - 1 - startIndex >= PREVIEW_AFTER) break
    }
    // The cursor was past the end of the book: the last sentence is the one it stopped at
    const at = startIndex >= 0 ? startIndex : all.length - 1
    return { items: all.slice(Math.max(0, at - PREVIEW_BEFORE)), currentId: at >= 0 ? all[at].id : null }
  }

  function previewOf() {
    if (!S) return { state: 'none' }
    if (!S.preview) return { state: 'loading' }
    if (S.preview.state !== 'ready') return { state: S.preview.state }
    return { state: 'ready', items: S.preview.items, currentId: S.preview.currentId, ...chaptersView() }
  }

  function chaptersView() {
    return {
      chapters: S.chapters.map((c) => ({ id: c.id, title: c.title, spine: c.spine })),
      chapterIndex: S.chapterIndex,
      chapterRange: chapterRangeOf(S.chapterIndex)
    }
  }

  function stateOf() {
    if (!S) return { active: false, playing: false, rate }
    const range = rangeNow()
    return {
      active: true,
      restored: !S.started,
      playing: S.playing,
      error: S.error || null,
      updatedAt: S.updatedAt || 0,
      libraryItemId: S.serverLibraryItemId || S.localLibraryItemId,
      localLibraryItemId: S.localLibraryItemId,
      serverLibraryItemId: S.serverLibraryItemId,
      title: S.title,
      author: S.author,
      coverUri: S.coverUri,
      coverPath: S.coverPath || null,
      cfi: S.cfi,
      spine: S.spine,
      sentenceId: S.sentenceId,
      percent: S.percent,
      rate: S.rate,
      failed: !!S.failed,
      keepProgress: S.keepProgress,
      chapters: S.chapters.map((c) => ({ id: c.id, title: c.title, spine: c.spine })),
      currentChapterIndex: S.chapterIndex,
      chapterStart: range.start,
      chapterEnd: range.end,
      chapterSleep: S.pauseSpine ?? null
    }
  }

  /** The sentences around the one being read (the screen's text view): `before` and `after` sentences from the buffer */
  function windowOf({ before = 6, after = 14 } = {}) {
    if (!S || !S.buffer.length) return { sentences: [] }
    const id = S.speakingId ?? S.sentenceId
    let idx = id === null || id === undefined ? -1 : indexOfId(id)
    if (idx < 0) idx = 0
    const from = Math.max(0, idx - before)
    const to = Math.min(S.buffer.length, idx + after + 1)
    return { sentences: S.buffer.slice(from, to).map((x) => ({ id: x.id, text: x.text, paragraph: x.paragraph ?? null })) }
  }

  /** The reading history of a book from the core store (ebookHistory.js on the screen is the old copy) */
  async function historyOf(itemId) {
    if (!itemId) return []
    return db.serial(async () => (await db.store.get(COLLECTIONS.ebookHistory, itemId))?.events || [])
  }

  /** A mark the screen makes in the history (the reader's jumps): same rule as addHistory */
  async function historyMark({ itemId, name, cfi, progress = null }) {
    if (!itemId || !cfi || !String(cfi).startsWith('epubcfi')) return { ok: false }
    await db.serial(async () => {
      const row = (await db.store.get(COLLECTIONS.ebookHistory, itemId)) || { id: itemId, events: [] }
      row.events = appendHistory(row.events, { name, cfi, progress, now: now() })
      await db.store.put(COLLECTIONS.ebookHistory, itemId, row)
    })
    return { ok: true }
  }

  /**
   * The screen's commands: callCore('readAloud.<name>', args) (the connector core). Each runs through the same queue as the native
   * events; with the switch off a command answers {off: true} and the screen keeps its own read-aloud (ttsSession.js).
   */
  function serveUi() {
    const cmd = (name, fn) => bridge.serve('core', 'readAloud.' + name, async (a) => {
      const r = await run(() => fn(a || {}))
      return r === OFF ? { off: true } : r
    })
    bridge.serve('core', 'readAloud.switch', async () => ({ on: (await gate) === true }))
    cmd('state', () => stateOf())
    cmd('begin', (a) => begin(a))
    cmd('startFresh', (a) => startFresh(a))
    cmd('resume', (a) => resumeSession(a))
    cmd('pause', () => pause())
    cmd('play', () => play())
    cmd('playPause', () => (S && S.playing ? pause() : playOrResume()))
    cmd('stop', () => stop())
    cmd('setRate', (a) => setRate(a.rate))
    cmd('preview', () => preview())
    cmd('readFrom', (a) => readFrom(a.cfi))
    cmd('skip', (a) => skip(a.by || 'sentence', a.count))
    cmd('jumpToChapter', (a) => jumpToChapter(a.index))
    cmd('skipChapter', (a) => skipChapter(a.direction))
    cmd('seekToPercent', (a) => seekToPercent(a.percent))
    cmd('seekToPercentInChapter', (a) => seekToPercentInChapter(a.percent))
    cmd('window', (a) => windowOf(a))
    cmd('sleep', (a) => (tts ? tts.sleep(a.op, a) : { ok: false }))
    cmd('history', (a) => historyOf(a.itemId))
    cmd('historyMark', (a) => historyMark(a))
    // The screen hands over its localStorage values once (utils/tts/readAloudImport.js). Not through cmd(): the import runs with the switch off
    bridge.serve('core', 'readAloud.importDone', async (a) => ({ done: await importDoneOf((a && a.source) || 'web') }))
    bridge.serve('core', 'readAloud.importOld', async (a) => {
      const r = await runImport(() => importOld({ source: (a && a.source) || 'web', payload: a || {} }))
      // A session that was not there at start is restored now (paused; previewed only when the switch is on, as at start)
      if (r.session === 'written' && !S) {
        await run(restore).catch((e) => log('readAloud: restore after the import failed: ' + (e && e.message)))
        await run(previewAtStart).catch((e) => log('readAloud: preview after the import failed: ' + (e && e.message)))
      }
      return r
    })
    cmd('wantWords', (a) => setWords(a.on))
  }

  // ---- events from native ----
  async function onSentenceStart(d) {
    if (!S || !S.started) return
    S.speakingId = typeof d.id === 'number' ? d.id : S.speakingId
    S.speakingDone = false
    S.inNative = typeof d.queued === 'number' ? d.queued : S.inNative
    // The sentence being spoken: the screen marks it (highlight, page follow). Only the live one; the screen decides what to show
    const entry = S.sent.get(d.id)
    if (entry) emitToUi('readAloudSentence', { id: d.id, cfi: entry.cfi, spine: entry.spine })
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
      if (d.id === S.speakingId) S.speakingDone = true
      S.cfi = entry.cfi
      S.spine = entry.spine
      if (await traceSpeech(db)) log(`readAloud: spoke id=${d.id} cfi=${entry.cfi} spine=${entry.spine} queued=${S.inNative}`)
      const fraction = fractionAt(entry.cfi, entry.spine)
      S.fraction = fraction
      if (fraction !== null) S.percent = fraction * 100
      updateChapter(entry.spine)
      S.positionDirty = true
      // The sleep timer hears what comes next (its chapter pause clears once the next sentence is in a later section)
      const idx = indexOfId(d.id)
      const next = idx >= 0 ? S.buffer[idx + 1] : null
      toTts(() => tts.sentenceDone(next ? next.spine : null))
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
    // The native service went away (the app swiped away, or the system destroyed it): the session is kept, and it is not running
    if (d.reason === 'removed' || d.reason === 'destroyed') {
      await addHistory(EVENT.STOP, S.cfi, at0(t))
      markGone()
      return saveNow(at0(t))
    }
    S.playing = !!d.playing
    if (!S.playing) clearWord()
    // A transient focus loss (reason 'focus'): native resumes nothing; it reports focusGained once and the core decides
    S.focusPaused = !S.playing && d.reason === 'focus'
    // The chapter sleep paused before its sentence (pauseBefore, reason 'sleep'): the pause is used up, the next play speaks on
    if (!S.playing && d.reason === 'sleep') {
      S.pauseSpine = null
      S.pauseChosen = null
      S.pauseSentId = null
    }
    if (!S.playing) await addHistory(EVENT.STOP, S.cfi, at0(t))
    return saveNow(at0(t))
  }

  /** Audio focus is back after a transient loss that paused the speech. Resumes only when the core paused it for that and the user did not pause since */
  async function onFocusGained() {
    if (!S || !S.started || S.playing || !S.focusPaused) return stateOf()
    S.focusPaused = false
    return play()
  }

  /**
   * A word of the sentence being spoken (native `word`). Only the live sentence while it plays, and only while a screen wants words.
   * Nothing is saved and no state is sent: the position is the sentence's, the word is for the screen to draw.
   */
  async function onWord(d) {
    if (!wordsWanted || !S || !S.started || !S.playing) return
    if (typeof d.id !== 'number' || d.id !== S.speakingId) return
    const idx = indexOfId(d.id)
    if (idx < 0) return
    const span = wordSpan(S.buffer[idx].text, d.start, d.end)
    if (span) showWord(d.id, span.start, span.end)
  }

  /** Every ask of the screen renews the lease: a view that is gone stops asking, and the words go off when the lease runs out */
  function armWordsLease() {
    if (wordsLease !== null) clearTimer(wordsLease)
    wordsLease = setTimer(() => {
      wordsLease = null
      run(() => setWords(false)).catch(() => {})
    }, WORDS_LEASE_MS)
  }
  function disarmWordsLease() {
    if (wordsLease !== null) clearTimer(wordsLease)
    wordsLease = null
  }

  /** A screen asks for (or stops asking for) the words. Native is told while a session runs; a restart carries the flag */
  async function setWords(on) {
    wordsWanted = !!on
    if (wordsWanted) armWordsLease()
    else {
      disarmWordsLease()
      clearWord()
    }
    if (S && S.started) {
      try {
        await native('words', { on: wordsWanted })
      } catch (e) {
        if (isGone(e)) markGone()
        else log('readAloud: words failed: ' + (e && e.message))
      }
    }
    return stateOf()
  }

  /** The speed changed on native's side (the watch, the screen's own control is the core's): the core keeps it, nothing is sent back */
  async function onNativeRate(d) {
    const r = Number(d && d.rate)
    if (!(r > 0)) return
    rate = r
    await writeRate().catch((e) => log('readAloud: the speed not saved: ' + (e && e.message)))
    if (S) {
      S.rate = r
      await saveNow(now())
    }
  }

  /** A media key while read aloud owns playback (native reports it: readAloud.mediaKey). The decisions are TtsService.handleMediaKey's (Kotlin path, TtsService.kt) */
  async function onMediaKey(d) {
    if (!S) return stateOf()
    const key = Number(d.keyCode)
    if (key === KC.PLAY) return playOrResume()
    if (key === KC.PAUSE) return pause()
    // HEADSETHOOK and PLAY_PAUSE toggle: pause when playing, else play (startPlayback)
    if (key === KC.HEADSETHOOK || key === KC.PLAY_PAUSE) return S.playing ? pause() : playOrResume()
    if (key === KC.NEXT || key === KC.FAST_FORWARD) return skip('sentence', 1)
    if (key === KC.PREVIOUS || key === KC.REWIND) return skip('sentence', -1)
    if (key === KC.STOP) return stop()
    return stateOf() // any other key is not read aloud's
  }

  /** Plays the session: a running one resumes, a restored one opens its book and starts at the cursor */
  async function playOrResume() {
    if (!S) return stateOf()
    if (S.started) return play()
    return resumeSession({})
  }

  /** Start of the app: a restored paused session is previewed at once (the book is opened, nothing is sent). Emits readAloudPreview */
  async function previewAtStart() {
    if (!S || S.started) return
    const p = await preview()
    emitToUi('readAloudPreview', p)
  }

  /**
   * The speech failed. Native has paused and dropped the sentence that failed. The core shows the message on the screen when one is
   * open (ui `readAloudError`, a toast as ttsSession.js shows it); when none is (the watch started it, the app is closed) the watch
   * gets it as its error status (`error` in state, until the next play). The session is restored at its saved sentence, which does
   * not move, so a play speaks that sentence again.
   */
  async function onError(d, t) {
    if (!S) return
    const message = d.message || 'Text to speech error'
    log('readAloud: native error: ' + message)
    clearWord()
    S.playing = false
    S.focusPaused = false
    const sent = await emitToUi('readAloudError', { message })
    S.error = sent && sent.delivered === true ? null : message
    markGone()
    return saveNow(at0(t))
  }

  /** The queue ran out after the last sentence: the book is read to the end (fraction 1), then the session is forgotten */
  async function onEnded(d, t) {
    if (!S) return
    if (S.cfi) await savePosition(at0(t), 1)
    await markFinished()
    await forget()
  }

  /**
   * The book read to its end is finished (the `ended` contract: the book is finished). The download gets the flag the way the Mark as
   * finished button sets it (db.setLocalMediaProgressFinished), the server gets isFinished in a progress update. Only with the progress kept.
   */
  async function markFinished() {
    if (!S || !S.keepProgress) return
    if (S.localLibraryItemId) {
      await db.serial(() => db.methods.setLocalMediaProgressFinished({ localLibraryItemId: S.localLibraryItemId, isFinished: true })).catch((e) => log('readAloud: finished not saved on the download: ' + (e && e.message)))
    }
    if (S.serverLibraryItemId) {
      await progress.updateMedia({ libraryItemId: S.serverLibraryItemId, serverConnectionConfigId: S.serverConnectionConfigId, updatePayload: { isFinished: true } }).catch((e) => log('readAloud: finished not saved on the server: ' + (e && e.message)))
    }
  }

  // ---- the account the session belongs to ----
  /** The signed-in server connection (the device's last one; null when nobody is signed in) */
  async function signedInConfigId() {
    if (!db.methods || !db.methods.getDeviceData) return null
    const data = await db.methods.getDeviceData({})
    return (data && data.lastServerConnectionConfigId) || null
  }

  // ---- the one-time import of the old read-aloud data (readAloudImport.js, step S4) ----
  // Its own queue, not run(): the import also runs with the switch off (the watch can start a book with no screen)
  let importQueue = Promise.resolve()
  const runImport = (fn) => {
    const p = importQueue.then(fn)
    importQueue = p.then(
      () => {},
      () => {}
    )
    return p
  }
  const importDoneOf = (source) => db.serial(() => db.store.get(COLLECTIONS.readAloud, markerKey(source))).then((m) => !!m && m.done === true)

  /** Imports one source (inside runImport). The device data gives the signed-in account; nothing is written for another one */
  async function importOld({ source, payload }) {
    const device = db.methods && db.methods.getDeviceData ? await db.methods.getDeviceData({}) : null
    const report = await importOldData({ db, source, payload: payload || {}, device, now: now() })
    // The import can run after restore() (the screen sends it at its start): the speed it wrote is the one in use from now on
    if (report.rate) await adoptSavedRate()
    return report
  }

  /** The saved speed (store readAloud/rate) becomes the speed of the live session, when it has one (a paused one is not playing) */
  async function adoptSavedRate() {
    const saved = await db.serial(() => db.store.get(COLLECTIONS.readAloud, RATE_KEY))
    if (!saved || !(saved.rate > 0)) return
    rate = saved.rate
    if (S) S.rate = rate
  }

  /** The Android native values (TtsSnapshot.session, ReadAloudPrefs.savedRate). Both reads must answer, or nothing is marked and the next start tries again */
  async function importNative() {
    if (await importDoneOf('native')) return { done: true, source: 'native' }
    let snap
    let speed
    try {
      snap = await bridge.call('tts', 'getSnapshot', {})
      speed = await bridge.call('tts', 'getRate', {})
    } catch (e) {
      log('readAloud: the old native session is not readable, the import waits for the next start: ' + (e && e.message))
      return { done: false, source: 'native', waiting: true }
    }
    return importOld({ source: 'native', payload: { session: parseOld(snap && snap.session), rate: speed && speed.rate } })
  }

  /**
   * Sign-out (db.js logout): the session of a server account is forgotten, a running one is stopped first (native), and nothing
   * is saved to the server. A session without an account (none was known when it started) is left alone.
   */
  async function signOutRule() {
    if (!S || !S.serverConnectionConfigId) return stateOf()
    if (S.started) {
      try {
        await native('stop', {})
      } catch (e) {
        log('readAloud: stop at sign-out failed: ' + (e && e.message))
      }
    }
    await forget()
    return stateOf()
  }

  // ---- startup: the switch and the saved session ----
  /** The saved session comes back paused. Nothing is opened or sent until resume() or begin() (or preview() to show it) */
  async function restore() {
    const savedRate = await db.serial(() => db.store.get(COLLECTIONS.readAloud, RATE_KEY))
    if (savedRate && savedRate.rate > 0) rate = savedRate.rate
    const rec = await db.serial(() => db.store.get(COLLECTIONS.readAloud, KEY))
    if (!rec || !rec.cfi || (!rec.localLibraryItemId && !rec.serverLibraryItemId)) return stateOf()
    // The session belongs to the account it was read with (ttsSession.js restoreFrom and checkRestoredOwner): another account, or
    // nobody signed in, forgets it. A record without an account (none was known when it was saved) is kept
    if (rec.serverConnectionConfigId && rec.serverConnectionConfigId !== (await signedInConfigId())) {
      await forgetRecord()
      return stateOf()
    }
    streamSeq = Math.max(streamSeq, rec.streamSeq || 0)
    // The speed the app saved wins; a session restored without one (the watch started it) keeps its own
    if (!(savedRate && savedRate.rate > 0) && rec.rate > 0) rate = rec.rate
    const chapters = Array.isArray(rec.chapters) ? rec.chapters.map((c) => ({ id: c.id, title: c.title, spine: c.spine })) : []
    const spine = rec.spine || 0
    const chapterIndex = indexAtSpine(chapters, spine)
    const ids = await withDownload({ localLibraryItemId: rec.localLibraryItemId || null, libraryItemId: rec.serverLibraryItemId || null, serverConnectionConfigId: rec.serverConnectionConfigId || null })
    S = newSession(
      { localLibraryItemId: ids.localLibraryItemId || null, serverLibraryItemId: rec.serverLibraryItemId || null, serverConnectionConfigId: rec.serverConnectionConfigId || null, title: rec.title || '', author: rec.author || '', coverUri: rec.coverUri || '', coverPath: rec.coverPath || null, voiceId: rec.voiceId || null, lang: rec.lang || null },
      { cfi: rec.cfi, spine, sentenceId: rec.sentenceId ?? null, percent: rec.percent ?? null, rate, keepProgress: rec.keepProgress !== false, updatedAt: rec.savedAt || 0, chapters, chapterIndex, range: { index: chapterIndex, start: rec.chapterStart || 0, end: rec.chapterEnd || 0 } }
    )
    // The record was saved while the session played; the restored session is paused (S.playing is false), so the record says so too.
    // Only the flag changes: the place and the time stay as they were saved
    if (rec.playing) await db.serial(() => db.store.put(COLLECTIONS.readAloud, KEY, { ...rec, playing: false }))
    return stateOf()
  }

  /** Reads the switch (system.flags coreRead) and subscribes to native's events. Call once, when the core is created */
  function start() {
    serveUi()
    gate = bridge.call('system', 'flags', {}).then(
      (f) => {
        legacyOn = f?.coreReadBefore === true
        return f?.coreRead === true
      },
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
    bridge.on('readAloud', 'mediaKey', (d) => run(() => onMediaKey(d || {})).catch(() => {}))
    bridge.on('readAloud', 'focusGained', () => run(() => onFocusGained()).catch(() => {}))
    bridge.on('readAloud', 'rate', (d) => run(() => onNativeRate(d || {})).catch(() => {}))
    bridge.on('readAloud', 'word', (d) => runQuiet(() => onWord(d || {})).catch(() => {}))
    if (db.onSignOut) db.onSignOut(() => run(signOutRule).catch(() => {}))
    if (serverPlace) serverPlace.onDecide((hold, answer) => run(() => decideHold(hold, answer)).then((r) => r === true))
    // An upgrade from the switch: the core's data is the newest, so the old values are marked done without being read (markCoreOwned)
    restored = runImport(() => gate.then(() => (legacyOn ? markCoreOwned({ db, now: now() }) : importNative())))
      .catch((e) => log('readAloud: import of the old data failed: ' + (e && e.message)))
      .then(() => run(restore))
      .catch((e) => log('readAloud: restore failed: ' + (e && e.message)))
    return restored
      .then(() => run(previewAtStart))
      .catch((e) => log('readAloud: preview at start failed: ' + (e && e.message)))
  }

  return {
    start,
    /** Resolves once the switch is known and the saved session (if any) is read (the start's import and restore included) */
    ready: () => restored.then(() => queue),
    /** The saved place of this book when there is one, else from `req.cfi` or the start of the book */
    begin: (req) => run(() => begin(req || {})),
    /** A new session, from `req.cfi` or the start. Ignores a saved place */
    startFresh: (req) => run(() => startFresh(req || {})),
    /** Carries on from the cursor (a restored session opens its book again, or the one preview opened) */
    resume: (req) => run(() => resumeSession(req || {})),
    pause: () => run(pause),
    play: () => run(play),
    /** Plays when paused, pauses when playing (the watch's play/pause key). A restored session opens its book */
    playPause: () => run(() => (S && S.playing ? pause() : playOrResume())),
    stop: () => run(stop),
    /** A screen asks for the words of the sentence being read (true) or stops (false): see onWord */
    wantWords: (on) => run(() => setWords(on)),
    /** Sign-out: forgets the session of a server account (also hooked to db.onSignOut by start()) */
    signOut: () => run(signOutRule),
    setRate: (r) => run(() => setRate(r)),
    /** The paused session's sentences around the cursor, and its chapters (opens the book, sends nothing) */
    preview: () => run(preview),
    /** Moves to the text the reader shows from `cfi` */
    readFrom: (cfi) => run(() => readFrom(cfi)),
    /** Moves by `count` sentences ('sentence') or paragraphs ('paragraph'); negative counts go back */
    skip: (by, count) => run(() => skip(by, count)),
    jumpToChapter: (index) => run(() => jumpToChapter(index)),
    skipChapter: (direction) => run(() => skipChapter(direction)),
    seekToPercent: (percent) => run(() => seekToPercent(percent)),
    seekToPercentInChapter: (percent) => run(() => seekToPercentInChapter(percent)),
    /** The chapter sleep (tts.js owns it): native pauses before `untilSpine`; null cancels */
    armChapter: (untilSpine) => armChapter(untilSpine),
    /** True while a session runs in this core (tts.js sends its pause through here instead of the old native connector) */
    active: () => !!S && S.started === true,
    /** The switch (coreRead), read once by start(): resolves to true when the core owns read-aloud */
    enabled: () => gate,
    /** For the UI and the tests (no gate: the state as it is in this core) */
    state: () => stateOf()
  }
}
