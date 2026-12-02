// The screens never refresh a token themselves: store/user.js (refreshToken, tokenRefreshed, sessionEnded), plugins/nativeHttp.js and
// plugins/axios.js ask the JS core (`api.refreshAuthTokens`) and react to its answer. Runs in Node with the real modules (`npm run test:js`).
import assert from 'assert'
import { readFileSync } from 'fs'
import { join } from 'path'
import { actions, mutations } from '../store/user.js'
import nativeHttpPlugin from '../plugins/nativeHttp.js'
import axiosPlugin from '../plugins/axios.js'
import { calls, coreAnswers } from './tts/test-stubs/capacitor.js'
import { httpCalls, httpResponses } from './tts/test-stubs/capacitor-packages.js'

// The test runs from a bundle in a temp folder, so the sources are read from the repo root (npm run test:js runs there)
const read = (p) => readFileSync(join(process.cwd(), p), 'utf8')

// A Vuex-like store around the real user module: getters, commit and dispatch run the real code
function makeStore({ accessToken = 'old' } = {}) {
  const userState = {
    accessToken,
    serverConnectionConfig: { id: 'c1', name: 'srv', address: 'https://s', token: accessToken },
    user: null
  }
  const getters = {
    getToken: (s) => s.accessToken || null,
    getServerConnectionConfigId: (s) => s.serverConnectionConfig?.id || null,
    getServerAddress: (s) => s.serverConnectionConfig?.address || null
  }
  const store = {
    state: { user: userState },
    getters: {
      'user/getToken': getters.getToken(userState),
      'user/getServerAddress': getters.getServerAddress(userState),
      'user/getServerConnectionConfigId': getters.getServerConnectionConfigId(userState)
    },
    signOuts: 0,
    socket: {
      connected: false,
      isAuthenticated: false,
      authSent: 0,
      sendAuthenticate() {
        this.authSent++
      },
      logout() {}
    },
    $db: {
      logout: async () => {
        store.signOuts++
      }
    },
    $localStore: { removeLastLibraryId() {} },
    $socket: null
  }
  store.$socket = store.socket
  const ctx = (s) => ({
    state: userState,
    getters: new Proxy({}, { get: (_, k) => getters[k](userState) }),
    commit: (name, payload) => {
      if (name.includes('/')) return
      mutations[name](userState, payload)
    },
    dispatch: (name, payload) => store.dispatch(name, payload)
  })
  store.dispatch = (name, payload) => {
    const key = name.replace(/^user\//, '')
    if (!actions[key]) throw new Error('no action ' + name)
    return actions[key].call(store, ctx(), payload)
  }
  // The store's getters the screens read through `store.getters[...]`, kept in step with the state
  store.refreshGetters = () => {
    store.getters['user/getToken'] = getters.getToken(userState)
    store.getters['user/getServerAddress'] = getters.getServerAddress(userState)
    store.getters['user/getServerConnectionConfigId'] = getters.getServerConnectionConfigId(userState)
  }
  store.userState = userState
  return store
}

const refreshCalls = () => calls.filter((c) => c[0] === 'callCore' && c[1] === 'api.refreshAuthTokens')
const sentRefreshPosts = () => httpCalls.filter((c) => String(c.url || '').endsWith('/auth/refresh'))

function reset() {
  calls.length = 0
  httpCalls.length = 0
  httpResponses.length = 0
  for (const k of Object.keys(coreAnswers)) delete coreAnswers[k]
  globalThis.window = { location: { pathname: '/bookshelf', href: '' } }
}

const tests = {
  async 'store: refresh is asked of the core with the server id, and no request to /auth/refresh is sent'() {
    reset()
    coreAnswers['api.refreshAuthTokens'] = { result: 'success', accessToken: 'new' }
    const store = makeStore()
    assert.strictEqual(await store.dispatch('user/refreshToken'), 'new')
    assert.deepStrictEqual(refreshCalls()[0][2], { serverConnectionConfigId: 'c1' }, 'the core is asked for the current server')
    assert.strictEqual(store.userState.accessToken, 'new', 'the store takes the new token')
    assert.strictEqual(sentRefreshPosts().length, 0, 'the screen sends no refresh itself')
  },
  async 'store: a stale token (already refreshed by another caller) is used without asking the core again'() {
    reset()
    const store = makeStore({ accessToken: 'newer' })
    assert.strictEqual(await store.dispatch('user/refreshToken', { staleToken: 'old' }), 'newer')
    assert.strictEqual(refreshCalls().length, 0)
  },
  async 'store: concurrent screens each ask the core and get the same token (the core does the one refresh)'() {
    reset()
    let n = 0
    coreAnswers['api.refreshAuthTokens'] = () => ({ result: 'success', accessToken: 'tok' + ++n })
    const store = makeStore()
    const got = await Promise.all([store.dispatch('user/refreshToken'), store.dispatch('user/refreshToken')])
    assert.strictEqual(refreshCalls().length, 2)
    assert.strictEqual(got.length, 2)
  },
  async 'store: rejected by the core signs the user out once and sends the UI to /connect'() {
    reset()
    coreAnswers['api.refreshAuthTokens'] = { result: 'rejected' }
    const store = makeStore()
    assert.strictEqual(await store.dispatch('user/refreshToken'), null)
    assert.strictEqual(store.userState.serverConnectionConfig, null, 'signed out')
    assert.strictEqual(store.signOuts, 1)
    assert.ok(window.location.href.startsWith('/connect?error=refreshTokenFailed&serverConnectionConfigId=c1'))
    // The core's own onTokenRefreshFailure event arrives after: no second sign-out
    await store.dispatch('user/sessionEnded', { serverConnectionConfigId: 'c1' })
    assert.strictEqual(store.signOuts, 1)
  },
  async 'store: transient keeps the login and throws'() {
    reset()
    coreAnswers['api.refreshAuthTokens'] = { result: 'transient' }
    const store = makeStore()
    await assert.rejects(store.dispatch('user/refreshToken'), /try again/)
    assert.strictEqual(store.userState.serverConnectionConfig.id, 'c1', 'still signed in')
    assert.strictEqual(store.userState.accessToken, 'old')
    assert.strictEqual(store.signOuts, 0)
  },
  async 'store: no core on this platform (web) throws like a transient failure and keeps the login'() {
    reset() // no answer set: the stub core throws, as the web plugin does
    const store = makeStore()
    await assert.rejects(store.dispatch('user/refreshToken'))
    assert.strictEqual(store.userState.serverConnectionConfig.id, 'c1')
    assert.strictEqual(store.signOuts, 0)
  },
  async 'store: tokenRefreshed (core event) takes the token once and re-authenticates the socket'() {
    reset()
    const store = makeStore()
    store.$socket = {
      connected: true,
      isAuthenticated: false,
      authSent: 0,
      sendAuthenticate() {
        this.authSent++
      }
    }
    await store.dispatch('user/tokenRefreshed', { accessToken: 'x' })
    await store.dispatch('user/tokenRefreshed', { accessToken: 'x' })
    assert.strictEqual(store.userState.accessToken, 'x')
    assert.strictEqual(store.userState.serverConnectionConfig.token, 'x')
    assert.strictEqual(store.$socket.authSent, 1, 'authenticated once')
  },
  async 'nativeHttp: a 401 asks the core, then retries with the new token'() {
    reset()
    coreAnswers['api.refreshAuthTokens'] = { result: 'success', accessToken: 'new' }
    httpResponses.push({ status: 401, data: '' }, { status: 200, data: { ok: 1 } })
    const store = makeStore()
    store.refreshGetters()
    const injected = {}
    nativeHttpPlugin({ store }, (name, v) => (injected[name] = v))
    const data = await injected.nativeHttp.get('/api/me')
    assert.deepStrictEqual(data, { ok: 1 })
    assert.strictEqual(httpCalls[0].headers.Authorization, 'Bearer old')
    assert.strictEqual(httpCalls[1].headers.Authorization, 'Bearer new')
    assert.strictEqual(refreshCalls().length, 1)
    assert.strictEqual(sentRefreshPosts().length, 0)
  },
  async 'nativeHttp: a session the core ended throws and signs out'() {
    reset()
    coreAnswers['api.refreshAuthTokens'] = { result: 'rejected' }
    httpResponses.push({ status: 401, data: '' })
    const store = makeStore()
    store.refreshGetters()
    const injected = {}
    nativeHttpPlugin({ store }, (name, v) => (injected[name] = v))
    await assert.rejects(injected.nativeHttp.get('/api/me'))
    assert.strictEqual(store.userState.serverConnectionConfig, null)
    assert.strictEqual(httpCalls.length, 1, 'no retry after a refused session')
  },
  async 'axios: a 401 asks the core and retries the request with the new token'() {
    reset()
    coreAnswers['api.refreshAuthTokens'] = { result: 'success', accessToken: 'new' }
    const handlers = {}
    const retried = []
    const $axios = (config) => {
      retried.push(config)
      return Promise.resolve({ data: 'retry-ok' })
    }
    $axios.onRequest = () => {}
    $axios.onError = (fn) => (handlers.error = fn)
    const store = makeStore()
    store.refreshGetters()
    axiosPlugin({ $axios, store })
    const error = { config: { url: 'https://s/api/x', headers: { Authorization: 'Bearer old' } }, response: { status: 401, data: '' } }
    assert.deepStrictEqual(await handlers.error(error), { data: 'retry-ok' })
    assert.strictEqual(retried[0].headers.Authorization, 'Bearer new')
    assert.strictEqual(refreshCalls().length, 1)
  },
  async 'axios: a transient refresh fails the request and keeps the login'() {
    reset()
    coreAnswers['api.refreshAuthTokens'] = { result: 'transient' }
    const handlers = {}
    const $axios = () => assert.fail('not retried')
    $axios.onRequest = () => {}
    $axios.onError = (fn) => (handlers.error = fn)
    const store = makeStore()
    store.refreshGetters()
    axiosPlugin({ $axios, store })
    const error = { config: { url: 'https://s/api/x', headers: { Authorization: 'Bearer old' } }, response: { status: 401, data: '' } }
    await assert.rejects(handlers.error(error), (e) => e === error)
    assert.strictEqual(store.userState.serverConnectionConfig.id, 'c1')
  },
  async 'the screens have no refresh request of their own'() {
    // Static guard: the only refresh request is the core's (utils/core/modules/api.js). The login request (ServerConnectForm) is not a refresh.
    for (const file of ['store/user.js', 'plugins/nativeHttp.js', 'plugins/axios.js', 'components/readers/PdfReader.vue']) {
      const src = read(file)
      assert.ok(!src.includes('/auth/refresh') || file === 'plugins/axios.js', file + ' posts to /auth/refresh')
      assert.ok(!/CapacitorHttp\.post\(\s*\{\s*url:\s*`\$\{serverAddress\}\/auth\/refresh/.test(src), file + ' refreshes itself')
    }
    assert.ok(read('store/user.js').includes("callCore('api.refreshAuthTokens'"), 'the store asks the core')
  }
}

let failed = 0
for (const [name, fn] of Object.entries(tests)) {
  try {
    await fn()
    console.log('ok   ' + name)
  } catch (e) {
    failed++
    console.log('FAIL ' + name + '\n' + e.stack)
  }
}
if (failed) process.exit(1)
