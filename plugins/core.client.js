import Vue from 'vue'
import { Capacitor } from '@capacitor/core'
import { Dialog } from '@capacitor/dialog'
import { callCore, onCore } from './capacitor/AbsCore'
import { startUiClient } from './coreUiClient'
import { chooseReadAloud } from '@/utils/tts/readAloudSession'
import { importOldReadAloud } from '@/utils/tts/readAloudImport'
import { runOldDataPrompt } from './oldDataPrompt'

/**
 * The UI is a client of the JS core (Android and iOS). It listens to the core's events and, when the
 * switch coreUi is on (Phase 6, read by the core at start), keeps the store's device data in step with what the core saved
 * (`deviceChanged`). With the switch off the UI only logs the events, and its own copy is the only one, as before.
 * The steps and the wait for a core that is still starting are in coreUiClient.js.
 */
export default async function ({ store }) {
  const platform = Capacitor.getPlatform()
  if (platform !== 'android' && platform !== 'ios') return
  const result = await startUiClient({ callCore, onCore, commit: (mutation, payload) => store.commit(mutation, payload) })
  // Read-aloud: the core owns it on Android; iOS and the browser keep the screen's own session. Before the layout mounts
  await chooseReadAloud({ platform, callCore, onCore, log: (m) => console.log('[readAloud] ' + m) })
  // The old read-aloud values of the WebView (session, speed, history) go to the core once, on Android only: iOS and the browser still
  // write them, so marking them done there would lose their later writes. Not awaited: the app does not wait for it
  if (platform === 'android') importOldReadAloud({ callCore }).catch((e) => console.log('[readAloud] import of the old data failed: ' + e))
  window.__coreUiStart = { helloAttempts: result.helloAttempts, hello: !!result.hello, cleaned: !!result.cleaned, mirror: result.mirror } // read by the iOS DEBUG probe
  // iOS: the Realm file and download folders the app used before the store move. Asked once (oldDataPrompt.js); Settings can ask again.
  // Not awaited: the question waits for the user, and the app must not wait for it to start
  if (platform === 'ios') {
    window.__oldDataPrompt = oldDataPromptFor(false).catch((e) => console.log('[oldData] prompt failed: ' + e))
  }
}

/** The prompt with the app's dialogs and strings (also used by pages/settings.vue) */
export function oldDataPromptFor(fromSettings) {
  return runOldDataPrompt({
    callCore,
    confirm: async (options) => (await Dialog.confirm(options)).value === true,
    alert: (options) => Dialog.alert(options),
    getString: (key, subs) => Vue.prototype.$getString(key, subs),
    bytesPretty: (bytes) => Vue.prototype.$bytesPretty(bytes),
    fromSettings
  })
}
