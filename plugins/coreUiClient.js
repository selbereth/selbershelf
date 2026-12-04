/**
 * The UI's start as a client of the JS core (used by plugins/core.client.js; plain JS so Node tests can run it: utils/core/uiClient.test.js).
 *
 * The core may still be starting when the UI opens (JavaScriptCore on iOS, the hidden web view on Android). A call made before the
 * core is ready waits in native's queue and times out after `timeoutMs`. Before, the first timeout (of `hello`) ended the whole
 * start, so on a slow core start the clean-up and the device-data copy were skipped for the session. Now `hello` is asked again
 * until it is answered (at most `helloAttempts` times), and the clean-up and the mirror each run whatever happened before them.
 *
 *   startUiClient({ callCore, onCore, commit, log, helloAttempts, retryDelayMs, sleep })
 *     callCore(method, args, timeoutMs), onCore(handler): plugins/capacitor/AbsCore.js
 *     commit(mutation, payload): the Vuex store's commit
 * Resolves with { hello, helloAttempts, cleaned, mirror } (null where a step failed; helloAttempts = how many times hello was asked).
 */
export const HELLO_ATTEMPTS = 12 // 12 x (10 s timeout + 2 s pause): a core that is not ready after about 2 minutes is reported
export const HELLO_TIMEOUT_MS = 10000
export const RETRY_DELAY_MS = 2000
export const CLEANUP_TIMEOUT_MS = 60000

/**
 * The console line of a core event: its name only. The payload is never written: word and sentence events come several times a
 * second (each console message costs the Android main thread a log write), a state carries the chapters, and deviceChanged carries
 * the device record with the server tokens. The second argument is kept for the callers' shape and is not written.
 */
export function coreEventLogLine(event, _data) {
  return '[core] event ' + event
}

export async function startUiClient({
  callCore,
  onCore,
  commit,
  log = console.log,
  error = console.error,
  helloAttempts = HELLO_ATTEMPTS,
  retryDelayMs = RETRY_DELAY_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
  const result = { hello: null, helloAttempts: 0, cleaned: null, mirror: null }
  let mirror = false
  try {
    await onCore((event, data) => {
      log(coreEventLogLine(event, data))
      if (event === 'deviceChanged' && mirror && data?.deviceData) {
        commit('setDeviceData', data.deviceData)
        log('[core] mirror: device data set from core, lastServerConnectionConfigId ' + data.deviceData.lastServerConnectionConfigId)
      }
    })
  } catch (e) {
    error('[core] events not reachable: ' + e)
  }

  // The core answers hello once it is ready; until then each call times out and is asked again
  for (let attempt = 1; attempt <= helloAttempts && !result.hello; attempt++) {
    result.helloAttempts = attempt
    try {
      result.hello = (await callCore('hello', {}, HELLO_TIMEOUT_MS)) || { ok: true }
      log('[core] hello answered ' + JSON.stringify(result.hello) + (attempt > 1 ? ' (attempt ' + attempt + ')' : ''))
    } catch (e) {
      log('[core] hello not answered (attempt ' + attempt + '): ' + e)
      if (attempt < helloAttempts) await sleep(retryDelayMs)
    }
  }
  if (!result.hello) error('[core] not reachable: hello was not answered after ' + helloAttempts + ' attempts')

  // Remove progress, local files and logs with nothing behind them (the native plugin did this when the screen opened)
  try {
    result.cleaned = await callCore('db.cleanup', {}, CLEANUP_TIMEOUT_MS)
    log('[core] db cleanup ' + JSON.stringify(result.cleaned))
  } catch (e) {
    error('[core] db cleanup failed: ' + e)
  }

  // Phase 6: the switch. When it is on, take the core's copy once (events sent before this point are not replayed to the store)
  try {
    const { coreUi } = (await callCore('db.mirrorSwitch')) || {}
    log('[core] ui mirror ' + (coreUi ? 'on' : 'off'))
    result.mirror = !!coreUi
    if (coreUi) {
      mirror = true
      commit('setDeviceData', await callCore('db.getDeviceData'))
      log('[core] mirror: device data read from core at start')
    }
  } catch (e) {
    error('[core] mirror start failed: ' + e)
  }
  return result
}
