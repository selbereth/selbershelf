/**
 * The place an ebook is read at, owned by the core. Two places exist: the device's copy (localMediaProgress, the downloaded book) and
 * the server's (the screen reports the server place it has, as a fact). Served as `ebook.<name>` on the `core` connector:
 *  - ebook.openPlace({localLibraryItemId, server}) -> {ebookLocation, ebookProgress, lastUpdate, source} or null.
 *    Opening a book starts at the newer of the two places (dbRules.isServerProgressNewer: a tie keeps the device's copy).
 *  - ebook.pageTurn({localLibraryItemId, serverLibraryItemId, serverConnectionConfigId, ebookLocation, ebookProgress}) -> {local, server}.
 *    Written when the user turned a page (forwards or backwards). The screen reports only that: a render, a resize or a move the
 *    book made itself is never reported, so it is never written. The write carries the time of the turn (lastUpdate).
 */
import * as rules from './dbRules'

const isCfi = (value) => typeof value === 'string' && value.startsWith('epubcfi')

/**
 * The newer of two places ({ebookLocation, ebookProgress?, lastUpdate?}). A place with no location is not a place. The one with the
 * larger lastUpdate wins; a tie, or a place with no time, keeps `local`.
 */
export function newerPlace(local, server) {
  const usable = (p) => p && isCfi(p.ebookLocation)
  const mine = usable(local) ? local : null
  const theirs = usable(server) ? server : null
  if (!mine && !theirs) return null
  if (!mine) return theirs
  if (!theirs) return mine
  return rules.isServerProgressNewer(mine, theirs) ? theirs : mine
}

export function ebookPlaceModule(bridge, { db, progress, now = () => Date.now(), log = () => {} }) {
  const serve = (method, fn) => bridge.serve('core', 'ebook.' + method, (args) => fn(args || {}))

  async function localRow(localLibraryItemId) {
    if (!localLibraryItemId) return null
    return db.serial(() => db.store.get(rules.COLLECTIONS.localMediaProgress, rules.localMediaProgressId(localLibraryItemId, null)))
  }

  serve('openPlace', async ({ localLibraryItemId, server }) => {
    const row = await localRow(localLibraryItemId)
    const local = row ? { ebookLocation: row.ebookLocation, ebookProgress: row.ebookProgress, lastUpdate: row.lastUpdate, source: 'local' } : null
    const theirs = server ? { ebookLocation: server.ebookLocation, ebookProgress: server.ebookProgress, lastUpdate: server.lastUpdate, source: 'server' } : null
    const place = newerPlace(local, theirs)
    if (!place) return null
    return { ebookLocation: place.ebookLocation, ebookProgress: place.ebookProgress ?? null, lastUpdate: place.lastUpdate ?? null, source: place.source }
  })

  serve('pageTurn', async ({ localLibraryItemId = null, serverLibraryItemId = null, serverConnectionConfigId = null, ebookLocation, ebookProgress = null }) => {
    if (!isCfi(ebookLocation)) return { local: false, server: false }
    // A user's turn is not compared by time with what is stored: its time is the device's now, and the place is what the user sees
    const at = now()
    let wroteLocal = false
    if (localLibraryItemId) {
      // With no percentage the saved one stays (0 is never written over it)
      const row = await localRow(localLibraryItemId)
      const kept = row && typeof row.ebookProgress === 'number' ? row.ebookProgress : 0
      await db.serial(() => db.methods.updateLocalEbookProgress({ localLibraryItemId, ebookLocation, ebookProgress: typeof ebookProgress === 'number' ? ebookProgress : kept }))
      wroteLocal = true
    }
    let wroteServer = false
    if (serverLibraryItemId) {
      const updatePayload = { ebookLocation, lastUpdate: at }
      if (typeof ebookProgress === 'number') updatePayload.ebookProgress = ebookProgress
      try {
        const r = await progress.updateMedia({ libraryItemId: serverLibraryItemId, serverConnectionConfigId, updatePayload })
        if (r && r.error) log('ebook: server progress not saved: ' + r.error)
        else wroteServer = true
      } catch (e) {
        log('ebook: server progress not saved: ' + (e && e.message))
      }
    }
    return { local: wroteLocal, server: wroteServer }
  })

  return {}
}
