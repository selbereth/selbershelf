/**
 * The rules of the local database, as pure functions on plain objects (the JSON the store holds). No bridge, no clock they do not
 * receive: db.js does the reading, writing and asking native about files. Moved from DbManager, DeviceManager, DeviceSettings,
 * LocalMediaProgress and AbsDatabase (Kotlin).
 */

export const COLLECTIONS = {
  device: 'device',
  localLibraryItems: 'localLibraryItems',
  localFolders: 'localFolders',
  localMediaProgress: 'localMediaProgress',
  mediaItemHistory: 'mediaItemHistory',
  playbackSession: 'playbackSession',
  openSession: 'openSession', // the core's own record of the open session (saver.js), not read by Kotlin
  readAloud: 'readAloud', // the core's record of the read-aloud session (readAloud.js), not read by Kotlin
  lastUse: 'lastUse', // when the audiobook was last used (ms, the device clock), kept by pebble.js; the read-aloud's is its own (readAloud.js)
  ebookHistory: 'ebookHistory', // the reading history of an ebook: read-aloud started and stopped (readAloud.js), keyed by the item id
  serverPlaceHold: 'serverPlaceHold', // a read-aloud that started without the server's place: held until the server answers (serverPlace.js), keyed by the item id
  finishRestart: 'finishRestart', // a finished book started again on this device, the server not yet told (serverPlace.js restartOf), keyed by the item id
  log: 'log',
  downloadItems: 'downloadItems' // Android's live download queue: Kotlin DownloadItemManager writes it, downloads.js checks it
}

export const LOG_HOURS_TO_KEEP = 48

export function defaultDeviceSettings() {
  return {
    disableAutoRewind: false,
    enableAltView: true,
    allowSeekingOnMediaControls: false,
    jumpBackwardsTime: 10,
    jumpForwardTime: 10,
    enableMp3IndexSeeking: false,
    disableShakeToResetSleepTimer: false,
    shakeSensitivity: 'MEDIUM',
    lockOrientation: 'NONE',
    hapticFeedback: 'LIGHT',
    autoSleepTimer: false,
    autoSleepTimerStartTime: '22:00',
    autoSleepTimerEndTime: '06:00',
    sleepTimerLength: 900000, // 15 minutes
    autoSleepTimerAutoRewind: false,
    autoSleepTimerAutoRewindTime: 300000, // 5 minutes
    disableSleepTimerFadeOut: false,
    disableSleepTimerResetFeedback: false,
    enableSleepTimerAlmostDoneChime: false,
    languageCode: 'en-us',
    downloadUsingCellular: 'ALWAYS',
    streamingUsingCellular: 'ALWAYS',
    androidAutoBrowseLimitForGrouping: 100,
    androidAutoBrowseSeriesSequenceOrder: 'ASC',
    volumeBoost: 0 // dB of gain past max volume (Android local player), 0 is off
  }
}

export function defaultDeviceData() {
  return { serverConnectionConfigs: [], lastServerConnectionConfigId: null, deviceSettings: defaultDeviceSettings(), lastPlaybackSession: null }
}

/**
 * Settings added in later app versions are missing (null) in data saved by older ones: fill them with the defaults.
 * Returns {data, changed}. Never touches a value that is set.
 */
export function normalizeDeviceData(raw) {
  const data = raw && typeof raw === 'object' ? { ...raw } : defaultDeviceData()
  let changed = !raw
  if (!Array.isArray(data.serverConnectionConfigs)) {
    data.serverConnectionConfigs = []
    changed = true
  }
  if (data.lastServerConnectionConfigId === undefined) {
    data.lastServerConnectionConfigId = null
    changed = true
  }
  if (data.lastPlaybackSession === undefined) {
    data.lastPlaybackSession = null
    changed = true
  }
  if (data.deviceSettings && typeof data.deviceSettings === 'object') {
    const defaults = defaultDeviceSettings()
    const settings = { ...data.deviceSettings }
    for (const key of Object.keys(defaults)) {
      if (settings[key] === null || settings[key] === undefined) {
        settings[key] = defaults[key]
        changed = true
      }
    }
    data.deviceSettings = settings
  } else {
    data.deviceSettings = defaultDeviceSettings()
    changed = true
  }
  return { data, changed }
}

/** Android's Base64 URL_SAFE | NO_WRAP of the UTF-8 bytes: '-' and '_', padding kept */
export function base64Id(text, btoaFn = globalThis.btoa) {
  return btoaFn(unescape(encodeURIComponent(text))).replace(/\+/g, '-').replace(/\//g, '_')
}

export function isPodcast(item) {
  return item.mediaType === 'podcast'
}

/** Which local files of a library item to test and how: every local file is asked about once */
export function localFileProbe(file) {
  return file.contentUrl && file.contentUrl.startsWith('content:') ? { contentUrl: file.contentUrl } : { path: file.absolutePath }
}

/**
 * Cleanup of one local library item once we know which of its local files still exist ({fileId: boolean}).
 * Returns {remove: true} for a local-only item (support removed in app 0.9.67), else {item, changed}.
 */
export function cleanLocalLibraryItem(item, exists) {
  if (item.serverConnectionConfigId === null || item.serverConnectionConfigId === undefined) return { remove: true }
  const out = { ...item, media: { ...item.media } }
  let changed = false
  const files = (item.localFiles || []).filter((f) => exists[f.id] !== false)
  if (files.length !== (item.localFiles || []).length) changed = true
  out.localFiles = files
  const hasFile = (id) => files.some((f) => f.id === id)
  if (isPodcast(item)) {
    const episodes = item.media.episodes
    if (episodes) {
      const kept = episodes.filter((ep) => ep.audioTrack != null && hasFile(ep.audioTrack.localFileId))
      if (kept.length !== episodes.length) changed = true
      out.media.episodes = kept
    }
  } else {
    const tracks = item.media.tracks
    if (tracks) {
      const kept = tracks.filter((t) => hasFile(t.localFileId))
      if (kept.length !== tracks.length) changed = true
      out.media.tracks = kept
    }
  }
  if (item.coverAbsolutePath) {
    const coverFile = files.find((f) => f.absolutePath === item.coverAbsolutePath)
    if (!coverFile) {
      out.coverAbsolutePath = null
      out.coverContentUrl = null
      changed = true
    }
  }
  return { item: out, changed }
}

/** Ids of local media progress to remove: ones the server's old bug renamed, with no local item, or a podcast episode that is gone */
export function staleLocalMediaProgressIds(allProgress, items) {
  const byId = new Map(items.map((i) => [i.id, i]))
  const remove = []
  for (const p of allProgress) {
    const item = byId.get(p.localLibraryItemId)
    if (!p.id.startsWith('local')) remove.push(p.id)
    else if (!item) remove.push(p.id)
    else if (isPodcast(item)) {
      if (!p.localEpisodeId) remove.push(p.id)
      else if (!(item.media.episodes || []).some((ep) => ep.id === p.localEpisodeId)) remove.push(p.id)
    }
  }
  return remove
}

export function oldLogIds(logs, nowMs, hours = LOG_HOURS_TO_KEEP) {
  const cutoff = nowMs - 3600000 * hours
  return logs.filter((l) => l.timestamp < cutoff).map((l) => l.id)
}

/**
 * The local library item a session plays. Native sends the item as `localLibraryItem` (Android's PlaybackSession.localLibraryItemId
 * is a @JsonIgnore getter, so that key is absent from the JSON; iOS sends both). Null when the session is not a local one.
 */
export function sessionLocalItemId(session) {
  return session.localLibraryItemId || session.localLibraryItem?.id || null
}

export function localMediaProgressId(localLibraryItemId, localEpisodeId) {
  return localEpisodeId ? `${localLibraryItemId}-${localEpisodeId}` : localLibraryItemId
}

/** A new local media progress for a local library item (fields linking it to the server item copied from the item) */
export function newLocalMediaProgress(item, { id, localEpisodeId = null, episodeId = null, duration, progress = 0, currentTime = 0, isFinished = false, ebookLocation = null, ebookProgress = null, lastUpdate, startedAt = 0, finishedAt = null }) {
  return {
    id,
    localLibraryItemId: item.id,
    localEpisodeId,
    duration,
    progress,
    currentTime,
    isFinished,
    ebookLocation,
    ebookProgress,
    lastUpdate,
    startedAt,
    finishedAt,
    serverConnectionConfigId: item.serverConnectionConfigId ?? null,
    serverAddress: item.serverAddress ?? null,
    serverUserId: item.serverUserId ?? null,
    libraryItemId: item.libraryItemId ?? null,
    episodeId
  }
}

/** LocalMediaProgress.updateIsFinished */
export function applyIsFinished(progress, finished, nowMs) {
  const p = { ...progress }
  if (p.isFinished !== finished) p.progress = finished ? 1.0 : 0.0
  if (finished) p.currentTime = 0.0
  p.isFinished = finished
  p.lastUpdate = nowMs
  p.finishedAt = finished ? nowMs : null
  return p
}

/** LocalMediaProgress.updateEbookProgress */
export function applyEbookProgress(progress, ebookLocation, ebookProgress, nowMs) {
  return { ...progress, lastUpdate: nowMs, ebookProgress, ebookLocation }
}

/**
 * The newer-wins rule between a local progress and the server's: the server's replaces the local one only when its lastUpdate is
 * newer (a tie keeps the local one). A server progress without a numeric lastUpdate cannot be compared, so it is never newer.
 */
export function isServerProgressNewer(local, server) {
  return typeof server.lastUpdate === 'number' && server.lastUpdate > local.lastUpdate
}

/**
 * LocalMediaProgress.updateFromServerMediaProgress. A server row that leaves out the ebook fraction keeps the local one (a missing
 * fraction is not a reset to none: the fraction is the one the reader saw last)
 */
export function applyServerProgress(progress, server) {
  return {
    ...progress,
    isFinished: server.isFinished,
    progress: server.progress,
    currentTime: server.currentTime,
    ebookProgress: server.ebookProgress ?? progress.ebookProgress ?? null,
    ebookLocation: server.ebookLocation ?? null,
    duration: server.duration,
    lastUpdate: server.lastUpdate,
    finishedAt: server.finishedAt ?? null,
    startedAt: server.startedAt
  }
}

/** The audio tracks of a local item's media, as the same objects (a podcast's are its episodes') */
export function audioTracksOf(item) {
  if (isPodcast(item)) return (item.media.episodes || []).map((e) => e.audioTrack).filter(Boolean)
  return item.media.tracks || []
}

/** AbsDatabase.updateLocalTrackOrder: renumber the tracks 1.. in the order given. Returns {item, changed} (item is mutated). */
export function reorderTracks(item, order) {
  const tracks = audioTracksOf(item)
  let index = 1
  let changed = false
  for (const entry of order) {
    const track = tracks.find((t) => t.localFileId === entry.localFileId)
    if (!track) continue
    if (track.index !== index) changed = true
    track.index = index++
  }
  return { item, changed }
}

/** MediaItemHistory id of a progress: the server item when linked to one, else the local item */
export function mediaItemIdOf(p) {
  if (p.libraryItemId !== null && p.libraryItemId !== undefined) return p.episodeId ? `${p.libraryItemId}-${p.episodeId}` : p.libraryItemId
  return p.localEpisodeId ? `${p.localLibraryItemId}-${p.localEpisodeId}` : p.localLibraryItemId
}

export function syncEvent(currentTime, description, nowMs) {
  return { name: 'Sync', type: 'Sync', description, currentTime, serverSyncAttempted: false, serverSyncSuccess: null, serverSyncMessage: null, timestamp: nowMs }
}

/** PlaybackSession.mediaItemId */
export function sessionMediaItemId(s) {
  return s.episodeId ? `${s.libraryItemId}-${s.episodeId}` : s.libraryItemId || ''
}

/** The part of a PlaybackSession the server takes for a session (ApiHandler.createPartialPlaybackSession) */
export function partialPlaybackSession(s) {
  return {
    id: s.id, userId: s.userId, libraryItemId: s.libraryItemId, episodeId: s.episodeId ?? null, mediaType: s.mediaType,
    displayTitle: s.displayTitle, displayAuthor: s.displayAuthor, duration: s.duration, playMethod: s.playMethod, startedAt: s.startedAt,
    updatedAt: s.updatedAt, timeListening: s.timeListening, currentTime: s.currentTime, mediaPlayer: s.mediaPlayer
  }
}

/** LocalMediaProgress.kt:48 `isFinished = playbackSession.progress >= 0.99` (the finished rule of the local progress) */
export const FINISHED_PROGRESS = 0.99

export function isFinishedByProgress(progress) {
  return progress >= FINISHED_PROGRESS
}

/** PlaybackSession.getTotalDuration (PlaybackSession.kt:150-154): the sum of the audio track durations */
export function sessionTotalDuration(session) {
  return (session.audioTracks || []).reduce((sum, track) => sum + track.duration, 0)
}

/**
 * PlaybackSession.progress (PlaybackSession.kt:83-84): currentTime / total duration. The Kotlin division gives Infinity (a finished
 * book) for a total of 0 and NaN for a missing duration; there is no usable progress then, so it is 0 (the Kotlin progressPercent also shows NaN as 0)
 */
export function sessionProgress(session) {
  const total = sessionTotalDuration(session)
  if (!Number.isFinite(total) || total <= 0) return 0
  return session.currentTime / total
}

/** LocalMediaProgress.updateFromPlaybackSession (LocalMediaProgress.kt:44-50): an existing local progress takes the session's position */
export function applyPlaybackSession(progress, session) {
  const p = { ...progress }
  p.currentTime = session.currentTime
  p.progress = sessionProgress(session)
  p.lastUpdate = session.updatedAt
  p.isFinished = isFinishedByProgress(p.progress)
  p.finishedAt = p.isFinished ? p.lastUpdate : null
  return p
}

/**
 * PlaybackSession.getNewLocalMediaProgress (PlaybackSession.kt:428-448): a new row is saved with isFinished false and
 * finishedAt null whatever its progress (the Kotlin kept this; the next save applies the rule)
 */
export function newLocalMediaProgressFromSession(session) {
  return {
    id: localMediaProgressId(session.localLibraryItemId || '', session.localEpisodeId),
    localLibraryItemId: session.localLibraryItemId || '',
    localEpisodeId: session.localEpisodeId ?? null,
    duration: sessionTotalDuration(session),
    progress: sessionProgress(session),
    currentTime: session.currentTime,
    isFinished: false,
    ebookLocation: null,
    ebookProgress: null,
    lastUpdate: session.updatedAt,
    startedAt: session.startedAt,
    finishedAt: null,
    serverConnectionConfigId: session.serverConnectionConfigId ?? null,
    serverAddress: session.serverAddress ?? null,
    serverUserId: session.userId ?? null,
    libraryItemId: session.libraryItemId ?? null,
    episodeId: session.episodeId ?? null
  }
}

export function playbackEvent(name, currentTime, syncResult, nowMs) {
  return {
    name, type: 'Playback', description: '', currentTime,
    serverSyncAttempted: (syncResult && syncResult.serverSyncAttempted) || false,
    serverSyncSuccess: syncResult ? syncResult.serverSyncSuccess ?? null : null,
    serverSyncMessage: syncResult ? syncResult.serverSyncMessage ?? null : null,
    timestamp: nowMs
  }
}

/** A relative path as a file URL under `base` (the encoding of iOS URL paths: letters, digits and -._~!$&'()*+,;=:@ stay as they are) */
export function fileUrl(base, path) {
  const keep = /%(21|24|26|27|28|29|2A|2B|2C|3B|3D|3A|40)/gi
  const encoded = path.split('/').map((part) => encodeURIComponent(part).replace(keep, (m) => decodeURIComponent(m))).join('/')
  return base.replace(/\/?$/, '/') + encoded
}

/**
 * An iOS local item as the UI and the rules use it: absolute contentUrl/coverContentUrl, and each file's contentUrl, absolutePath
 * (a file system path, for files.exists) and basePath, from the relative `_contentUrl` paths. base = {url, path} of the downloads folder.
 */
export function presentLocalItem(item, base) {
  const url = (p) => (typeof p === 'string' ? fileUrl(base.url, p) : null)
  const path = (p) => (typeof p === 'string' ? base.path.replace(/\/$/, '') + '/' + p : null)
  const out = {
    ...item,
    contentUrl: url(item._contentUrl),
    coverContentUrl: url(item._coverContentUrl),
    localFiles: (item.localFiles || []).map((f) => ({ ...f, contentUrl: url(f._contentUrl), absolutePath: path(f._contentUrl), basePath: f.filename ?? null }))
  }
  const ebook = item.media && item.media.ebookFile
  if (ebook && '_contentUrl' in ebook) out.media = { ...item.media, ebookFile: { ...ebook, contentUrl: url(ebook._contentUrl) } }
  return out
}

/** The stored shape again: the paths presentLocalItem added are taken off */
export function unpresentLocalItem(item) {
  const { contentUrl: _c, coverContentUrl: _cc, ...rest } = item
  rest.localFiles = (item.localFiles || []).map(({ contentUrl: _u, absolutePath: _a, basePath: _b, ...f }) => f)
  const ebook = item.media && item.media.ebookFile
  if (ebook && '_contentUrl' in ebook) {
    const { contentUrl: _e, ...e } = ebook
    rest.media = { ...item.media, ebookFile: e }
  }
  return rest
}

/** The secure-storage key of a connection's access token (iOS keeps it there, never in the store JSON; StoreDatabase.swift TokenKeys) */
export const accessKey = (configId) => 'access:' + configId

/** Fields of a device data object that hold secrets: never print them (logcat and the web console are readable by anyone with the log) */
const SECRET_FIELDS = ['token', 'refreshToken', 'accessToken']
const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie)$/i

/**
 * A copy of one server connection config that is safe to log: its tokens (and secret custom headers) become '<redacted>'.
 * Empty values stay empty so the log still shows which fields are set. Never changes its input.
 */
export function redactServerConnectionConfig(config) {
  if (!config || typeof config !== 'object') return config
  const r = { ...config }
  for (const f of SECRET_FIELDS) if (r[f]) r[f] = '<redacted>'
  if (r.customHeaders && typeof r.customHeaders === 'object') {
    r.customHeaders = Object.fromEntries(
      Object.entries(r.customHeaders).map(([k, v]) => [k, SECRET_HEADER.test(k) && v ? '<redacted>' : v])
    )
  }
  return r
}

/**
 * A copy of device data that is safe to log: the tokens of each server connection (and secret custom headers) become '<redacted>'.
 * Never changes its input.
 */
export function redactDeviceData(data) {
  if (!data || typeof data !== 'object') return data
  const out = { ...data }
  if (Array.isArray(data.serverConnectionConfigs)) {
    out.serverConnectionConfigs = data.serverConnectionConfigs.map(redactServerConnectionConfig)
  }
  return out
}
