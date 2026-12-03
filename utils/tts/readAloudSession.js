/**
 * The read-aloud session the screens use. Two owners have the same interface: ttsSession.js (the screen, the old path) and
 * coreSession.js (the core, switch system.flags coreRead). The choice is made once, at start (plugins/core.client.js calls
 * chooseReadAloud): with the switch off nothing changes, every call goes to ttsSession.js as before.
 */
import legacy from './ttsSession'
import { createCoreSession } from './coreSession'

export { ebookMeta, locationsKnown } from './ttsSession'

/**
 * iOS uses the core read-aloud only when this is true. A code constant for now, not a user toggle: it stays false until a simulator
 * run proves playback end to end (ios ReadAloudConnector.swift; the core switch coreRead is read from UserDefaults core.coreRead).
 * Android is not affected: its screen asks the core switch as before.
 */
export const IOS_USES_CORE_READ_ALOUD = false

let current = legacy
let chosen = false

/** The methods of the session, forwarded to the chosen owner */
const METHODS = [
  'init',
  'restore',
  'checkRestoredOwner',
  'start',
  'resume',
  'preview',
  'stop',
  'playPause',
  'skip',
  'setRate',
  'jumpToChapter',
  'skipChapter',
  'seekToPercent',
  'seekToPercentInChapter',
  'readFrom',
  'setSleepTimer',
  'adjustSleepTimer',
  'cancelSleepTimer',
  'attachReader',
  'detachReader',
  'getState',
  'getWindow',
  'wantWords',
  'loadHistory',
  'markHistory'
]

const session = {
  get currentCfi() {
    return current.currentCfi
  },
  get readerAttached() {
    return current.readerAttached
  }
}
for (const name of METHODS) {
  session[name] = (...args) => {
    // Only the methods the owner has (the old session has no loadHistory or markHistory: the screen keeps its own copy then)
    if (typeof current[name] !== 'function') return undefined
    return current[name](...args)
  }
}

/** True when the core owns read-aloud (the history and the text view then come from the core) */
export const usesCore = () => current !== legacy

/** Tests only: forgets the choice so the switch can be asked again */
export function resetReadAloudChoice() {
  chosen = false
  current = legacy
}

/**
 * Asks the core for the switch and, when it is on, makes the core the owner. Any failure (no core, no answer) keeps the old path.
 * @param {{ callCore: Function, onCore: Function, log?: Function, timeoutMs?: number, platform?: string, iosUsesCore?: boolean }} deps
 *   platform 'ios' keeps the old path unless iosUsesCore (default IOS_USES_CORE_READ_ALOUD) is true
 * @returns {Promise<boolean>} true when the core owns read-aloud
 */
export async function chooseReadAloud({ callCore, onCore, log = () => {}, timeoutMs = 5000, platform = '', iosUsesCore = IOS_USES_CORE_READ_ALOUD }) {
  if (chosen) return current !== legacy
  chosen = true
  if (platform === 'ios' && !iosUsesCore) {
    log('readAloud: iOS keeps its own read-aloud (IOS_USES_CORE_READ_ALOUD is off)')
    return false
  }
  try {
    const answer = await Promise.race([
      callCore('readAloud.switch', {}, timeoutMs),
      new Promise((_, reject) => setTimeout(() => reject(new Error('no answer')), timeoutMs))
    ])
    if (answer?.on !== true) return false
    current = createCoreSession({ callCore, onCore, log })
    return true
  } catch (e) {
    log('readAloud: the core does not answer the switch, the screen keeps its own read-aloud: ' + (e && e.message))
    return false
  }
}

export default session
