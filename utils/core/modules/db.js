/**
 * The local database in the core. The data is JSON in the `store` connector (collection + key); every rule is in dbRules.js.
 * Served to the UI as `db.<name>` (plugins/capacitor/AbsDatabase.js maps AbsDatabase.<name> to it on Android) with the same
 * arguments and results the AbsDatabase plugin had. Native code that has not moved yet reads the same rows (DbManager).
 *
 * Reads go to the store every time (no copy kept here), writes are serialised, so Kotlin and JS never work from stale data.
 * "Not found" answers nothing (undefined) like the plugin's call.resolve() did: the UI tests the answer for truthiness.
 */
import * as rules from './dbRules'

const { accessKey } = rules

const { COLLECTIONS: C } = rules

export function dbModule(bridge, { log = console.log, now = () => Date.now(), emitToUi = () => {}, btoa = globalThis.btoa } = {}) {
  const parse = (s) => JSON.parse(s)

  // iOS local items keep paths relative to the downloads folder (`_contentUrl`, store move 2026-11-26; the app's container path changes
  // on reinstall). Reads add the absolute paths the UI and the rules use, writes take them off again. Android items have no
  // `_contentUrl`, so they pass through untouched and the folder is never asked for.
  let filesBase = null
  const isRelativeItem = (i) => !!i && typeof i === 'object' && ('_contentUrl' in i || (i.localFiles || []).some((f) => f && '_contentUrl' in f))
  const present = async (item) => {
    if (!isRelativeItem(item)) return item
    if (!filesBase) filesBase = await bridge.call('files', 'base', {})
    return rules.presentLocalItem(item, filesBase)
  }
  const unpresent = (item) => (isRelativeItem(item) ? rules.unpresentLocalItem(item) : item)

  const store = {
    async get(collection, key) {
      const r = await bridge.call('store', 'get', { collection, key })
      const v = r && r.value !== null && r.value !== undefined ? parse(r.value) : null
      return collection === C.localLibraryItems ? present(v) : v
    },
    async list(collection) {
      const r = await bridge.call('store', 'list', { collection })
      const all = ((r && r.items) || []).map((i) => parse(i.value))
      return collection === C.localLibraryItems ? Promise.all(all.map(present)) : all
    },
    put: (collection, key, value) =>
      bridge.call('store', 'put', { collection, key, value: JSON.stringify(collection === C.localLibraryItems ? unpresent(value) : value) }),
    delete: (collection, key) => bridge.call('store', 'delete', { collection, key })
  }

  // Writes one after the other: a read-modify-write never interleaves with another
  let tail = Promise.resolve()
  const serial = (fn) => {
    const run = tail.then(fn, fn)
    tail = run.catch(() => {})
    return run
  }

  const deviceSync = (args = {}) => bridge.call('device', 'sync', args).catch((e) => log('db: device.sync failed ' + e.message))

  // Phase 6: the UI mirror. start() reads the switch system.flags {coreUi} (default off). While it is off nothing is sent and the UI
  // keeps its own copy of the device data, as before. While it is on, every saved device data goes to the visible UI as `deviceChanged`
  // (so a change the core makes on its own, such as a sign-out after a refused refresh, reaches the UI's copy too)
  let mirror = false
  // iOS (system.flags coreStore, always true there: the core store is its only database): access tokens are kept in secure storage
  // under access:<id>, not in the device record. Android never sets it, so its records keep the token as before.
  let tokenStore = false
  async function start() {
    try {
      const flags = await bridge.call('system', 'flags', {})
      mirror = !!(flags && flags.coreUi === true)
      tokenStore = !!(flags && flags.coreStore === true)
    } catch (e) {
      mirror = false
      tokenStore = false
      log('db: switch not read, UI mirror off: ' + e.message)
    }
    return mirror
  }

  async function readDevice() {
    const data = rules.normalizeDeviceData(await store.get(C.device, 'data')).data
    for (const c of data.serverConnectionConfigs) {
      // Only a record whose token was moved (tokenInSecure, set by the store move) is filled from secure storage, so a record that
      // never had one (Android, a signed-out iOS connection) makes no new native call
      if (!c.token && c.tokenInSecure === true) {
        const r = await bridge.call('secure', 'get', { key: accessKey(c.id) })
        if (r && typeof r.value === 'string' && r.value !== '') c.token = r.value
      }
    }
    return data
  }
  const saveDevice = async (data) => {
    // Each token goes to secure storage and the record keeps the connection without it: always with the switch on, and for a
    // connection whose token was moved once (tokenInSecure) also with the switch off, so a token never returns to the store JSON.
    // Android never has tokenInSecure and never sets coreStore, so it saves as before.
    const moves = (c) => tokenStore || c.tokenInSecure === true
    if (data.serverConnectionConfigs.some(moves)) {
      const configs = []
      for (const c of data.serverConnectionConfigs) {
        if (!moves(c)) {
          configs.push(c)
          continue
        }
        if (c.token) await bridge.call('secure', 'put', { key: accessKey(c.id), value: c.token })
        const { token: _kept, ...rest } = c
        configs.push(c.token || c.tokenInSecure ? { ...rest, tokenInSecure: true } : rest)
      }
      await store.put(C.device, 'data', { ...data, serverConnectionConfigs: configs })
    } else {
      await store.put(C.device, 'data', data)
    }
    if (mirror) emitToUi('deviceChanged', { deviceData: data })
  }

  const nonEmpty = (v) => (v === undefined || v === null || v === '' ? null : v)
  const methods = {}
  const signOutHooks = []
  const define = (name, fn, { write = false } = {}) => {
    methods[name] = fn
    bridge.serve('core', 'db.' + name, write ? (args) => serial(() => fn(args || {})) : (args) => fn(args || {}))
  }

  // ---- device data and settings
  define('getDeviceData', () => readDevice())

  define('updateDeviceSettings', async (settings) => {
    const data = await readDevice()
    data.deviceSettings = rules.normalizeDeviceData({ ...data, deviceSettings: settings }).data.deviceSettings
    await saveDevice(data)
    await deviceSync({ settingsChanged: true })
    return data
  }, { write: true })

  /** The UI asks whether its mirror of the device data is on (Phase 6 switch coreUi) */
  define('mirrorSwitch', () => ({ coreUi: mirror }))

  // ---- server connections
  define('setCurrentServerConnectionConfig', async (payload) => {
    const data = await readDevice()
    const { id, userId, username, version, token, refreshToken, customHeaders, address } = payload
    let config = data.serverConnectionConfigs.find((c) => c.id === id)
    if (!config) {
      // New server connection
      const newId = rules.base64Id(`${address || ''}@${username}`, btoa)
      if (nonEmpty(refreshToken)) await bridge.call('secure', 'put', { key: newId, value: refreshToken })
      config = {
        id: newId,
        index: data.serverConnectionConfigs.length,
        name: `${address || ''} (${username})`,
        address: address || '',
        version: version ?? null,
        userId,
        username,
        token,
        customHeaders: customHeaders ?? null
      }
      data.serverConnectionConfigs.push(config)
      data.lastServerConnectionConfigId = config.id
      await saveDevice(data)
    } else {
      let save = false
      if (config.username !== username || config.token !== token || config.version !== version) {
        config.userId = userId
        config.username = username
        config.name = `${config.address} (${config.username})`
        config.version = version ?? null
        config.token = token
        save = true
      }
      if (nonEmpty(refreshToken)) await bridge.call('secure', 'put', { key: config.id, value: refreshToken })
      if (data.lastServerConnectionConfigId !== id) {
        data.lastServerConnectionConfigId = id
        save = true
      }
      if (save) await saveDevice(data)
    }
    await deviceSync({ currentServerId: config.id })
    return config
  }, { write: true })

  define('removeServerConnectionConfig', async ({ serverConnectionConfigId }) => {
    await bridge.call('secure', 'delete', { key: serverConnectionConfigId })
    const data = await readDevice()
    const moved = data.serverConnectionConfigs.some((c) => c.id === serverConnectionConfigId && c.tokenInSecure === true)
    if (tokenStore || moved) await bridge.call('secure', 'delete', { key: accessKey(serverConnectionConfigId) })
    const wasCurrent = data.lastServerConnectionConfigId === serverConnectionConfigId
    data.serverConnectionConfigs = data.serverConnectionConfigs.filter((c) => c.id !== serverConnectionConfigId)
    if (wasCurrent) data.lastServerConnectionConfigId = null
    await saveDevice(data)
    await deviceSync(wasCurrent ? { currentServerId: null } : {})
    return {}
  }, { write: true })

  define('getRefreshToken', async ({ serverConnectionConfigId }) => {
    const r = await bridge.call('secure', 'get', { key: serverConnectionConfigId })
    return r && r.value ? { refreshToken: r.value } : undefined
  })

  define('clearRefreshToken', async ({ serverConnectionConfigId }) => {
    const r = await bridge.call('secure', 'delete', { key: serverConnectionConfigId })
    return { success: !!(r && r.removed) }
  })

  /**
   * The server gave new tokens (api.js refresh). The refresh token goes to secure storage when it is new, the access token to the
   * saved connection (a queued download can refresh a server that is not the current one). The UI is told only for the current server.
   */
  define('updateTokens', async ({ serverConnectionConfigId, accessToken, refreshToken }) => {
    const stored = await bridge.call('secure', 'get', { key: serverConnectionConfigId })
    if (nonEmpty(refreshToken) && refreshToken !== (stored && stored.value)) await bridge.call('secure', 'put', { key: serverConnectionConfigId, value: refreshToken })
    const data = await readDevice()
    const config = data.serverConnectionConfigs.find((c) => c.id === serverConnectionConfigId)
    const isCurrent = data.lastServerConnectionConfigId === serverConnectionConfigId
    if (config) {
      config.token = accessToken
      await saveDevice(data)
    }
    // Native keeps its own copy of the current connection: refreshing it makes the new access token the one it sends
    await deviceSync(isCurrent ? { currentServerId: serverConnectionConfigId } : {})
    if (isCurrent) emitToUi('onTokenRefresh', { accessToken })
    return {}
  }, { write: true })

  /** The server refused the refresh token for good: forget it, and when that was the current server sign out (the UI goes to login) */
  define('clearSession', async ({ serverConnectionConfigId }) => {
    await bridge.call('secure', 'delete', { key: serverConnectionConfigId })
    const data = await readDevice()
    if (data.lastServerConnectionConfigId !== serverConnectionConfigId) return { current: false }
    data.lastServerConnectionConfigId = null
    await saveDevice(data)
    await deviceSync({ currentServerId: null })
    emitToUi('onTokenRefreshFailure', { error: 'Token refresh failed', serverConnectionConfigId })
    return { current: true }
  }, { write: true })

  define('getAccessToken', async ({ serverConnectionConfigId }) => {
    const data = await readDevice()
    const config = data.serverConnectionConfigs.find((c) => c.id === serverConnectionConfigId)
    return { token: (config && config.token) || '' }
  })

  define('logout', async () => {
    const data = await readDevice()
    data.lastServerConnectionConfigId = null
    await saveDevice(data)
    await deviceSync({ currentServerId: null })
    // Sign-out hooks (readAloud.js forgets the session of the account). Fired without waiting: they take the same lock
    for (const hook of signOutHooks) hook()
    return {}
  }, { write: true })

  // ---- local folders and library items
  define('getLocalFolders', async () => ({ value: await store.list(C.localFolders) }))
  define('getLocalFolder', async ({ folderId }) => (await store.get(C.localFolders, folderId)) || undefined)
  define('getLocalLibraryItem', async ({ id }) => (await store.get(C.localLibraryItems, id)) || undefined)
  define('getLocalLibraryItemByLId', async ({ libraryItemId }) => (await store.list(C.localLibraryItems)).find((i) => i.libraryItemId === libraryItemId) || undefined)
  define('getLocalLibraryItems', async ({ mediaType }) => {
    const all = await store.list(C.localLibraryItems)
    return { value: mediaType ? all.filter((i) => i.mediaType === mediaType) : all }
  })
  define('getLocalLibraryItemsInFolder', async ({ folderId }) => ({ value: (await store.list(C.localLibraryItems)).filter((i) => i.folderId === folderId) }))

  define('updateLocalTrackOrder', async ({ localLibraryItemId, tracks }) => {
    const item = await store.get(C.localLibraryItems, localLibraryItemId || '')
    // Native resolved nothing both for a missing item and for an order that did not change (AbsDatabase.kt updateLocalTrackOrder): so do we
    if (!item) return undefined
    const { changed } = rules.reorderTracks(item, tracks || [])
    if (!changed) return undefined
    await store.put(C.localLibraryItems, item.id, item)
    return item
  }, { write: true })

  // ---- local media progress
  define('getAllLocalMediaProgress', async () => ({ value: await store.list(C.localMediaProgress) }))

  define('getLocalMediaProgressForServerItem', async ({ libraryItemId, episodeId }) => {
    const ep = nonEmpty(episodeId)
    return (await store.list(C.localMediaProgress)).find((p) => libraryItemId === p.libraryItemId && (ep === null || p.episodeId === ep)) || undefined
  })

  define('removeLocalMediaProgress', async ({ localMediaProgressId }) => {
    await store.delete(C.localMediaProgress, localMediaProgressId)
    return undefined
  }, { write: true })

  define('updateLocalEbookProgress', async ({ localLibraryItemId, ebookLocation, ebookProgress }) => {
    const location = ebookLocation ?? ''
    const progressValue = ebookProgress ?? 0
    let progress = await store.get(C.localMediaProgress, localLibraryItemId)
    if (!progress) {
      const item = await store.get(C.localLibraryItems, localLibraryItemId)
      if (!item) return { error: 'Library Item not found' }
      progress = rules.newLocalMediaProgress(item, { id: localLibraryItemId, duration: item.media.duration || 0, ebookLocation: location, ebookProgress: progressValue, lastUpdate: now() })
    } else {
      progress = rules.applyEbookProgress(progress, location, progressValue, now())
    }
    await store.put(C.localMediaProgress, progress.id, progress)
    return { localMediaProgress: progress }
  }, { write: true })

  /** Marks a local book or episode finished (or not). Creates its local progress when there is none. The server part is progress.js */
  define('setLocalMediaProgressFinished', async ({ localLibraryItemId, localEpisodeId, isFinished }) => {
    const libraryId = localLibraryItemId || ''
    const episode = nonEmpty(localEpisodeId)
    const progressId = rules.localMediaProgressId(libraryId, episode)
    const finished = isFinished === true
    const nowMs = now()
    let progress = await store.get(C.localMediaProgress, progressId)
    if (progress) {
      progress = rules.applyIsFinished(progress, finished, nowMs)
    } else {
      const item = await store.get(C.localLibraryItems, libraryId)
      if (!item) return { error: 'Library Item not found' }
      if (!rules.isPodcast(item) && episode) return { error: 'Invalid library item not a podcast' }
      let duration = item.media.duration || 0
      let serverEpisodeId = null
      if (episode) {
        const ep = (item.media.episodes || []).find((e) => e.id === episode)
        if (!ep) return { error: 'Podcast episode not found' }
        duration = ep.duration || 0
        serverEpisodeId = ep.serverEpisodeId ?? null
      }
      progress = rules.newLocalMediaProgress(item, {
        id: progressId, localEpisodeId: episode, episodeId: serverEpisodeId, duration,
        progress: finished ? 1.0 : 0.0, currentTime: 0, isFinished: finished, lastUpdate: nowMs,
        startedAt: finished ? nowMs : 0, finishedAt: finished ? nowMs : null
      })
    }
    await store.put(C.localMediaProgress, progress.id, progress)
    return { localMediaProgress: progress }
  }, { write: true })

  /**
   * A download finished: native sends the server's progress for the item (it only reports the facts: the ids it resolved and the
   * server's progress). The newer-wins rule (dbRules.isServerProgressNewer, the same as sync.js) decides: a newer server progress
   * replaces the local row, an older or equal one leaves it, and a missing row is created from the server. Returns the resulting row
   * ({localMediaProgress}, null when the server progress cannot be compared), which is what the UI shows.
   */
  define('applyDownloadedMediaProgress', async ({ id, localLibraryItemId, localEpisodeId, link = {}, progress }) => {
    const episode = nonEmpty(localEpisodeId)
    const progressId = nonEmpty(id) || rules.localMediaProgressId(localLibraryItemId || '', episode)
    const existing = await store.get(C.localMediaProgress, progressId)
    const server = progress || {}
    if (typeof server.lastUpdate !== 'number') return { localMediaProgress: existing ?? null }
    if (existing && !rules.isServerProgressNewer(existing, server)) return { localMediaProgress: existing }
    const row = existing
      ? rules.applyServerProgress(existing, server)
      : rules.applyServerProgress(
          rules.newLocalMediaProgress(
            { id: localLibraryItemId || '', ...link },
            { id: progressId, localEpisodeId: episode, episodeId: link.episodeId ?? null, duration: 0, lastUpdate: server.lastUpdate, startedAt: 0 }
          ),
          server
        )
    await store.put(C.localMediaProgress, row.id, row)
    return { localMediaProgress: row }
  }, { write: true })

  /** A server progress arrived by web socket: update the matching local progress, or create it for a local item */
  define('syncServerMediaProgressWithLocalMediaProgress', async ({ mediaProgress, localLibraryItemId, localEpisodeId, localMediaProgressId }) => {
    const episode = nonEmpty(localEpisodeId)
    if (!nonEmpty(localMediaProgressId)) {
      const item = await store.get(C.localLibraryItems, localLibraryItemId || '')
      if (!item) {
        log('db: syncServerMediaProgress: local library item not found')
        return undefined
      }
      const progress = rules.newLocalMediaProgress(item, {
        id: rules.localMediaProgressId(localLibraryItemId, episode),
        localEpisodeId: episode,
        duration: mediaProgress.duration,
        progress: mediaProgress.progress,
        currentTime: mediaProgress.currentTime,
        isFinished: mediaProgress.isFinished,
        ebookLocation: mediaProgress.ebookLocation ?? null,
        ebookProgress: mediaProgress.ebookProgress ?? null,
        lastUpdate: mediaProgress.lastUpdate,
        startedAt: mediaProgress.startedAt,
        finishedAt: mediaProgress.finishedAt ?? null,
        episodeId: mediaProgress.episodeId ?? null
      })
      await store.put(C.localMediaProgress, progress.id, progress)
      return progress
    }
    const existing = await store.get(C.localMediaProgress, localMediaProgressId)
    if (!existing) {
      log('db: syncServerMediaProgress: local media progress not found ' + localMediaProgressId)
      return undefined
    }
    await addSyncEvent(mediaProgress, 'Received from webhook event')
    const updated = rules.applyServerProgress(existing, mediaProgress)
    await store.put(C.localMediaProgress, updated.id, updated)
    return updated
  }, { write: true })

  async function addSyncEvent(mediaProgress, description) {
    const id = rules.mediaItemIdOf(mediaProgress)
    const history = await store.get(C.mediaItemHistory, id)
    if (!history) {
      log('db: addSyncEvent: media item history not created yet for ' + id)
      return
    }
    history.events = history.events || []
    history.events.push(rules.syncEvent(mediaProgress.currentTime, description, now()))
    await store.put(C.mediaItemHistory, id, history)
    emitToUi('onMediaItemHistoryUpdated', history)
  }

  /** MediaEventManager.addPlaybackEvent: the history of a session's item gets an event; the history is created when it does not exist */
  async function addPlaybackEvent(name, session, syncResult) {
    const id = rules.sessionMediaItemId(session)
    let history = await store.get(C.mediaItemHistory, id)
    if (!history) {
      history = {
        id, mediaDisplayTitle: session.displayTitle || 'Unset', libraryItemId: session.libraryItemId || '', episodeId: session.episodeId ?? null,
        isLocal: false, serverConnectionConfigId: session.serverConnectionConfigId ?? null, serverAddress: session.serverAddress ?? null,
        serverUserId: session.userId ?? null, createdAt: now(), events: []
      }
    }
    history.events = history.events || []
    history.events.push(rules.playbackEvent(name, session.currentTime, syncResult, now()))
    await store.put(C.mediaItemHistory, id, history)
    emitToUi('onMediaItemHistoryUpdated', history)
  }

  define('getMediaItemHistory', async ({ mediaId }) => (await store.get(C.mediaItemHistory, mediaId || '')) || undefined)

  // ---- startup and cleanup
  /** Core start: apply defaults for settings an older version did not have, then tell Kotlin to take the new copy */
  define('startup', async () => {
    const { data, changed } = rules.normalizeDeviceData(await store.get(C.device, 'data'))
    if (changed) {
      await saveDevice(data)
      await deviceSync()
    }
    return { changed }
  }, { write: true })

  /** The UI opens: remove progress, local files and logs that no longer have anything behind them (was AbsDatabase.load) */
  define('cleanup', async () => {
    const result = { progressRemoved: 0, itemsChanged: 0, itemsRemoved: 0, logsRemoved: 0 }
    let items = await store.list(C.localLibraryItems)
    for (const id of rules.staleLocalMediaProgressIds(await store.list(C.localMediaProgress), items)) {
      log('db: cleanup: removing local media progress ' + id)
      await store.delete(C.localMediaProgress, id)
      result.progressRemoved++
    }
    for (const item of items) {
      const exists = {}
      for (const f of item.localFiles || []) {
        const r = await bridge.call('files', 'exists', rules.localFileProbe(f))
        exists[f.id] = !!(r && r.exists)
      }
      const out = rules.cleanLocalLibraryItem(item, exists)
      if (out.remove) {
        log('db: cleanup: local only item ' + item.id + ' - removing')
        await store.delete(C.localLibraryItems, item.id)
        result.itemsRemoved++
      } else if (out.changed) {
        log('db: cleanup: saving local library item ' + item.id)
        await store.put(C.localLibraryItems, item.id, out.item)
        result.itemsChanged++
      }
    }
    for (const id of rules.oldLogIds(await store.list(C.log), now())) {
      await store.delete(C.log, id)
      result.logsRemoved++
    }
    return result
  }, { write: true })

  /**
   * The fallback of applyDownloadedMediaProgress: native could not get the answer in time (a queued call is dropped after its timeout,
   * CoreHost), so it sends the same arguments as an event, which the core keeps until it runs. Same rule, same write, once in order.
   */
  const onDownloadedMediaProgress = (args) =>
    serial(() => methods.applyDownloadedMediaProgress(args || {})).catch((e) => log('db: downloaded media progress failed: ' + e.message))

  return { methods, store, serial, start, addSyncEvent, addPlaybackEvent, now, onDownloadedMediaProgress, onSignOut: (hook) => signOutHooks.push(hook), startup: () => serial(() => methods.startup({})) }
}
