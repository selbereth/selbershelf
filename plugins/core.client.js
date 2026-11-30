import { Capacitor } from '@capacitor/core'
import { callCore, onCore } from './capacitor/AbsCore'
import { startUiClient } from './coreUiClient'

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
  window.__coreUiStart = { helloAttempts: result.helloAttempts, hello: !!result.hello, cleaned: !!result.cleaned, mirror: result.mirror } // read by the iOS DEBUG probe
}
