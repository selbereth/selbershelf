/**
 * The server's place for a read-aloud that started without it. A read-aloud starts at once, from the best place the device knows,
 * when the server has not answered (offline, slow, unreachable, an error). Until the server answers, this book's place is HELD:
 * nothing sends the place to the server (progress.updateMedia refuses it, sync.js does not PATCH it), so the server's place is
 * not overwritten before it is read. The hold is kept in the core store, so it survives an app restart.
 *
 * The answer is asked at start, when the network says it is connected again (system/network), and every RETRY_MS while a hold
 * stands. An answer is a server place, or none (a 404 or a progress with no ebook place: no place yet). Any other failure is not an
 * answer, and the hold stands. What to do with the answer is decided by readAloud.js (decide(hold, answer) -> true releases the
 * hold): a further place moves the session, an older one is not moved to.
 *
 * Store: collection serverPlaceHold, key = the server item id: { libraryItemId, localLibraryItemId, serverConnectionConfigId,
 * reached (the last place the listener reached on this device, a CFI, or null), startedAt }.
 *
 * progress.getMedia (the server's progress for the item, 3 s timeout) is the only server call here.
 */
import { COLLECTIONS } from './dbRules'

/** How long a hold waits before the server is asked again (while it stands) */
export const RETRY_MS = 30000

/**
 * A finished book that was started again on this device, and whose restart the server has not taken yet (readAloud.js
 * restartedFinished): the server still says finished. Store collection finishRestart, key = the server item id: { at } (the time of
 * the restart). sync.js sends isFinished false with the place while it stands, and clears it when the server takes it. Only a
 * restart is recorded here: a device that never finished the book never sends isFinished (a server's finished flag is not cleared
 * by the device's place).
 */
export async function restartOf(db, libraryItemId) {
  if (!libraryItemId) return null
  return (await db.serial(() => db.store.get(COLLECTIONS.finishRestart, libraryItemId))) || null
}

export async function markRestart(db, libraryItemId, at) {
  if (!libraryItemId) return
  await db.serial(() => db.store.put(COLLECTIONS.finishRestart, libraryItemId, { at }))
}

export async function clearRestart(db, libraryItemId) {
  if (!libraryItemId) return
  await db.serial(() => db.store.delete(COLLECTIONS.finishRestart, libraryItemId))
}

const isCfi = (value) => typeof value === 'string' && value.startsWith('epubcfi')

/** Whether the item's place is held (its pushes are refused until the server answers) */
export async function isHeld(db, libraryItemId) {
  if (!libraryItemId) return false
  return !!(await db.serial(() => db.store.get(COLLECTIONS.serverPlaceHold, libraryItemId)))
}

/**
 * What the server answered, from progress.getMedia: { answered, cfi, isFinished, lastUpdate }. A 404 (no progress yet) is an answer
 * with no place. An error without a status (offline, a timeout, a server error) is no answer.
 */
export function answerOf(result) {
  if (!result || result.error) {
    if (result && result.status === 404) return { answered: true, cfi: null, isFinished: false, lastUpdate: 0 }
    return { answered: false, cfi: null, isFinished: false, lastUpdate: 0 }
  }
  return {
    answered: true,
    cfi: isCfi(result.ebookLocation) ? result.ebookLocation : null,
    isFinished: result.isFinished === true,
    lastUpdate: typeof result.lastUpdate === 'number' ? result.lastUpdate : 0
  }
}

/**
 * Whether the server's place is further in the book than `mineCfi`. By book position: the spine item first, then the place inside
 * it (the book's own CFI order, handle.compare). No place of the listener's (null) is the start of the book: any place is further.
 */
export function isFurther(handle, serverCfi, mineCfi) {
  if (!isCfi(serverCfi)) return false
  if (!isCfi(mineCfi)) return true
  const serverSpine = handle.spineOf(serverCfi)
  const mineSpine = handle.spineOf(mineCfi)
  if (serverSpine !== mineSpine) return serverSpine > mineSpine
  return handle.compare(serverCfi, mineCfi) > 0
}

/**
 * @param deps.decide set later by readAloud.js (onDecide): (hold, answer) -> Promise<boolean>, true when the hold is decided and released
 * @param deps.ready resolves when the session that is restored at start is read (the answer is compared with it)
 * @param deps.enabled resolves to true when read-aloud is the core's (readAloud.enabled); with it off nothing is asked or read
 */
export function serverPlaceModule(bridge, { db, progress, now = () => Date.now(), log = () => {}, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (h) => clearTimeout(h), ready = () => Promise.resolve(), enabled = () => Promise.resolve(true) } = {}) {
  let decide = null
  let retry = null
  const asking = new Set()

  const get = (libraryItemId) => db.serial(() => db.store.get(COLLECTIONS.serverPlaceHold, libraryItemId))
  const put = (hold) => db.serial(() => db.store.put(COLLECTIONS.serverPlaceHold, hold.libraryItemId, hold))
  const remove = (libraryItemId) => db.serial(() => db.store.delete(COLLECTIONS.serverPlaceHold, libraryItemId))
  const all = () => db.store.list(COLLECTIONS.serverPlaceHold)

  /** Holds the place of a server book from now: the listener's place on this device is `reached` */
  async function hold({ libraryItemId, localLibraryItemId = null, serverConnectionConfigId = null, reached = null }) {
    if (!libraryItemId) return
    await put({ libraryItemId, localLibraryItemId, serverConnectionConfigId, reached: isCfi(reached) ? reached : null, startedAt: now() })
  }

  /** The place the listener reached on this device (kept while held, for the history when the server's place is further) */
  async function noteReached(libraryItemId, cfi) {
    if (!libraryItemId || !isCfi(cfi)) return
    const h = await get(libraryItemId)
    if (!h || h.reached === cfi) return
    await put({ ...h, reached: cfi })
  }

  async function release(libraryItemId) {
    await remove(libraryItemId)
  }

  /** Asks the server for one held item's place, and decides with the answer. Does nothing when a question is already under way */
  async function ask(libraryItemId) {
    if (asking.has(libraryItemId)) return
    asking.add(libraryItemId)
    try {
      await ready()
      const h = await get(libraryItemId)
      if (!h) return
      const answer = answerOf(await progress.getMedia({ libraryItemId, serverConnectionConfigId: h.serverConnectionConfigId }))
      if (!answer.answered) {
        log('serverPlace: no answer for the place of ' + libraryItemId + ', the place stays held')
        return
      }
      const current = await get(libraryItemId)
      if (!current || !decide) return
      if ((await decide(current, answer)) === true) await release(libraryItemId)
    } catch (e) {
      log('serverPlace: the place of ' + libraryItemId + ' is still held: ' + (e && e.message))
    } finally {
      asking.delete(libraryItemId)
    }
  }

  /** Asks for every held item, and keeps asking every RETRY_MS while one still stands */
  async function askAll() {
    if (!(await enabled())) return // the read-aloud is off: no hold is kept, nothing is read
    const holds = await all()
    for (const h of holds) await ask(h.libraryItemId)
    if ((await all()).length) schedule()
  }

  function schedule() {
    if (retry !== null) return
    retry = setTimer(() => {
      retry = null
      askAll().catch((e) => log('serverPlace: ' + (e && e.message)))
    }, RETRY_MS)
  }

  /** Subscribes to the network (a connection back asks again) and asks for the holds the app kept (an app restart) */
  function start() {
    bridge.on('system', 'network', (d) => {
      if (d && d.connected === true) askAll().catch((e) => log('serverPlace: ' + (e && e.message)))
    })
    askAll().catch((e) => log('serverPlace: ' + (e && e.message)))
  }

  return {
    start,
    hold,
    noteReached,
    release,
    ask,
    askAll,
    isHeld: (libraryItemId) => isHeld(db, libraryItemId),
    onDecide: (fn) => {
      decide = fn
    },
    clearRetry: () => {
      if (retry !== null) clearTimer(retry)
      retry = null
    }
  }
}
