/**
 * The read-aloud session the screens use. Two owners have the same interface: ttsSession.js (the screen's own session, the old JS
 * path, still used on iOS and in the browser) and coreSession.js (the core). The choice is made once, at start (plugins/core.client.js
 * calls chooseReadAloud): Android always has the core (its read-aloud is the core's, there is no switch); the others keep ttsSession.js.
 */
import legacy from './ttsSession'
import { createCoreSession } from './coreSession'

export { ebookMeta, locationsKnown } from './ttsSession'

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
 * Makes the core the owner on Android. Elsewhere (iOS, the browser) the screen keeps its own session until the core has read-aloud there.
 * @param {{ platform: string, callCore: Function, onCore: Function, log?: Function }} deps
 * @returns {Promise<boolean>} true when the core owns read-aloud
 */
export async function chooseReadAloud({ platform, callCore, onCore, log = () => {} }) {
  if (chosen) return current !== legacy
  chosen = true
  if (platform !== 'android') {
    log('readAloud: ' + platform + ' keeps the screen session (the core does not own read-aloud there yet)')
    return false
  }
  current = createCoreSession({ callCore, onCore, log })
  return true
}

export default session
