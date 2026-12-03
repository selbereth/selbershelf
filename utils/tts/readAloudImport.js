/**
 * Hands the read-aloud data the old screen path kept in the WebView's localStorage to the core, once (upgrade step S4). The core
 * decides and writes (utils/core/modules/readAloudImport.js); this file only reads the old values and passes them on.
 *   ttsLastSession          the last session (ttsSession.js persist)
 *   ttsRate                 the speed (ttsSession.js setRate, a String)
 *   ebookHistory-<itemId>   the reading history of a book (ebookHistory.js addHistoryEvent)
 * The native values (Android tts_snapshot and tts_prefs) are read by the core itself, at its start.
 */
import { loadHistory } from '../ebookHistory'

export const LAST_SESSION_KEY = 'ttsLastSession'
export const RATE_STORAGE_KEY = 'ttsRate'
const HISTORY_PREFIX = 'ebookHistory-'

/** The old values as the core's import takes them. A storage that cannot be read gives nothing */
export function readOldWebValues(storage = globalThis.localStorage) {
  const out = { session: null, rate: null, history: {} }
  try {
    const session = JSON.parse(storage.getItem(LAST_SESSION_KEY) || 'null')
    out.session = session && typeof session === 'object' ? session : null
    const rate = Number(storage.getItem(RATE_STORAGE_KEY))
    out.rate = rate > 0 ? rate : null
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (!key || !key.startsWith(HISTORY_PREFIX)) continue
      const itemId = key.slice(HISTORY_PREFIX.length)
      const events = loadHistory(itemId, storage)
      if (itemId && events.length) out.history[itemId] = events
    }
  } catch (e) {
    // localStorage can be unavailable: nothing to hand over
  }
  return out
}

/**
 * Asks the core whether the screen's values were handed over already; if not, sends them (once). The core marks the source done.
 * `source` is 'web' on Android and 'web-ios' on iOS (the core keeps a marker for each; see SCREEN_SOURCES in readAloudImport.js).
 * @param {{ callCore: Function, storage?: Storage, source?: string }} deps
 */
export async function importOldReadAloud({ callCore, storage = globalThis.localStorage, source = 'web' }) {
  const done = await callCore('readAloud.importDone', { source })
  if (done && done.done === true) return { done: true }
  return callCore('readAloud.importOld', { source, ...readOldWebValues(storage) })
}
