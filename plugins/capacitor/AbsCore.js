import { registerPlugin, WebPlugin } from '@capacitor/core'

/** The web build has no core: the core runs natively on Android and iOS (CoreHost.kt, CoreHost.swift). Every call fails here and no event arrives. */
class AbsCoreWeb extends WebPlugin {
  async call() {
    throw new Error('The JS core is not available on this platform')
  }
}

export const AbsCore = registerPlugin('AbsCore', { web: () => new AbsCoreWeb() })

/**
 * The UI is a client of the core. `callCore(method, args)` asks a method the core serves and resolves with its answer;
 * `onCore(handler)` receives the events the core sends to the UI: handler(event, data). Returns a function that unsubscribes.
 */
export async function callCore(method, args = {}, timeoutMs = 10000) {
  const { result } = await AbsCore.call({ method, args, timeoutMs })
  return result
}

export async function onCore(handler) {
  const listener = await AbsCore.addListener('core', ({ event, data }) => handler(event, data))
  return () => listener.remove()
}

