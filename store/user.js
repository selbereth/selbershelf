import { Browser } from '@capacitor/browser'
import { AbsLogger, callCore } from '@/plugins/capacitor'

// The session end in progress: several refusals at once log the user out once (the core clears the session, the UI follows)
let endingSession = null

export const state = () => ({
  user: null,
  accessToken: null,
  serverConnectionConfig: null,
  settings: {
    mobileOrderBy: 'addedAt',
    mobileOrderDesc: true,
    mobileFilterBy: 'all',
    playbackRate: 1,
    collapseSeries: false,
    collapseBookSeries: false,
    podcastEpisodesOrderBy: 'publishedAt',
    podcastEpisodesOrderDesc: null,
    podcastEpisodesFilterBy: 'incomplete'
  }
})

export const getters = {
  getIsRoot: (state) => state.user && state.user.type === 'root',
  getIsAdminOrUp: (state) => state.user && (state.user.type === 'admin' || state.user.type === 'root'),
  getToken: (state) => {
    return state.accessToken || null
  },
  getServerConnectionConfigId: (state) => {
    return state.serverConnectionConfig?.id || null
  },
  getServerAddress: (state) => {
    return state.serverConnectionConfig?.address || null
  },
  getServerConfigName: (state) => {
    return state.serverConnectionConfig?.name || null
  },
  getUserMediaProgress:
    (state) =>
    (libraryItemId, episodeId = null) => {
      if (!state.user?.mediaProgress) return null
      return state.user.mediaProgress.find((li) => {
        if (episodeId && li.episodeId !== episodeId) return false
        return li.libraryItemId == libraryItemId
      })
    },
  getUserBookmarksForItem: (state) => (libraryItemId) => {
    if (!state?.user?.bookmarks) return []
    return state.user.bookmarks.filter((bm) => bm.libraryItemId === libraryItemId)
  },
  getUserSetting: (state) => (key) => {
    return state.settings?.[key] ?? null
  },
  getUserCanUpdate: (state) => {
    return !!state.user?.permissions?.update
  },
  getUserCanDelete: (state) => {
    return !!state.user?.permissions?.delete
  },
  getUserCanDownload: (state) => {
    return !!state.user?.permissions?.download
  },
  getUserCanAccessExplicitContent: (state) => {
    return !!state.user?.permissions?.accessExplicitContent
  }
}

export const actions = {
  // When changing libraries make sure sort and filter is still valid
  checkUpdateLibrarySortFilter({ state, dispatch, commit }, mediaType) {
    const settingsUpdate = {}
    if (mediaType == 'podcast') {
      if (state.settings.mobileOrderBy == 'media.metadata.authorName' || state.settings.mobileOrderBy == 'media.metadata.authorNameLF') {
        settingsUpdate.mobileOrderBy = 'media.metadata.author'
      }
      if (state.settings.mobileOrderBy == 'media.duration') {
        settingsUpdate.mobileOrderBy = 'media.numTracks'
      }
      if (state.settings.mobileOrderBy == 'media.metadata.publishedYear') {
        settingsUpdate.mobileOrderBy = 'media.metadata.title'
      }
      const invalidFilters = ['series', 'authors', 'narrators', 'languages', 'progress', 'issues']
      const filterByFirstPart = (state.settings.mobileFilterBy || '').split('.').shift()
      if (invalidFilters.includes(filterByFirstPart)) {
        settingsUpdate.mobileFilterBy = 'all'
      }
    } else {
      if (state.settings.mobileOrderBy == 'media.metadata.author') {
        settingsUpdate.mobileOrderBy = 'media.metadata.authorName'
      }
      if (state.settings.mobileOrderBy == 'media.numTracks') {
        settingsUpdate.mobileOrderBy = 'media.duration'
      }
    }
    if (Object.keys(settingsUpdate).length) {
      dispatch('updateUserSettings', settingsUpdate)
    }
  },
  async updateUserSettings({ state, commit }, payload) {
    if (!payload) return false

    let hasChanges = false
    const existingSettings = { ...state.settings }
    for (const key in existingSettings) {
      if (payload[key] !== undefined && existingSettings[key] !== payload[key]) {
        hasChanges = true
        existingSettings[key] = payload[key]
      }
    }
    if (hasChanges) {
      commit('setSettings', existingSettings)
      await this.$localStore.setUserSettings(existingSettings)
      this.$eventBus.$emit('user-settings', state.settings)
    }
  },
  async loadUserSettings({ state, commit }) {
    const userSettingsFromLocal = await this.$localStore.getUserSettings()

    if (userSettingsFromLocal) {
      const userSettings = { ...state.settings }
      for (const key in userSettings) {
        if (userSettingsFromLocal[key] !== undefined) {
          userSettings[key] = userSettingsFromLocal[key]
        }
      }
      commit('setSettings', userSettings)
      this.$eventBus.$emit('user-settings', state.settings)
    }
  },
  async openWebClient({ getters }, path = null) {
    const serverAddress = getters.getServerAddress
    if (!serverAddress) {
      console.error('openWebClient: No server address')
      return
    }
    try {
      let url = serverAddress.replace(/\/$/, '') // Remove trailing slash
      if (path?.startsWith('/')) url += path

      await Browser.open({ url })
    } catch (error) {
      console.error('Error opening browser', error)
    }
  },
  // Signs out of this device only. Nothing here calls the server: the sign-out of a session belongs to the JS core
  async logout({ state, commit }) {
    await this.$db.logout()
    this.$socket.logout()
    this.$localStore.removeLastLibraryId()
    commit('logout')
    commit('libraries/setCurrentLibrary', null, { root: true })
    await AbsLogger.info({ tag: 'user', message: `Logged out from server ${state.serverConnectionConfig?.name || 'Not connected'}` })
  },
  /**
   * The screens' only way to a new access token. The JS core owns the refresh (utils/core/modules/api.js, `api.refreshAuthTokens`):
   * it refreshes once per server however many callers ask, saves the tokens, and clears the session itself when the server refuses
   * the refresh token. Here the store only takes the answer.
   * @param {{ serverConnectionConfigId?: string, staleToken?: string }} [options] the server (default the current one); the token the
   *   refused request was sent with: when the store already holds a newer one, that one is returned without asking the core.
   * @returns {Promise<string|null>} the access token, or null when the session is over (the core refused it; the UI is signed out).
   * Throws when the refresh could not be completed (no network, server error, no core on this platform): the login is kept.
   */
  async refreshToken({ getters, state, dispatch }, { serverConnectionConfigId, staleToken } = {}) {
    const currentId = getters.getServerConnectionConfigId
    const id = serverConnectionConfigId || currentId
    if (!id) return null
    const isCurrent = id === currentId
    if (isCurrent && staleToken && getters.getToken && getters.getToken !== staleToken) return getters.getToken

    const answer = await callCore('api.refreshAuthTokens', { serverConnectionConfigId: id }, 150000)
    if (answer?.result === 'success' && answer.accessToken) {
      await dispatch('tokenRefreshed', { accessToken: answer.accessToken })
      return answer.accessToken
    }
    if (answer?.result === 'rejected') {
      // The core has cleared the session and sent onTokenRefreshFailure (plugins/db.js does the same); this makes it certain here too
      if (isCurrent) await dispatch('sessionEnded', { serverConnectionConfigId: id })
      return null
    }
    throw new Error('Could not refresh the login - try again')
  },
  /**
   * A new access token from the core (the answer of refreshToken, or the onTokenRefresh event of a refresh the core made for a call of
   * its own). Updates the store and re-authenticates the socket. Does nothing when the store already has this token.
   */
  tokenRefreshed({ state, commit }, { accessToken } = {}) {
    if (!accessToken || state.accessToken === accessToken) return
    commit('setAccessToken', accessToken)
    if (state.serverConnectionConfig) commit('setServerConnectionConfig', { ...state.serverConnectionConfig, token: accessToken })
    if (this.$socket?.connected && !this.$socket.isAuthenticated) {
      this.$socket.sendAuthenticate()
    } else if (!this.$socket) {
      console.warn('[user] Socket not available, cannot re-authenticate')
    }
  },
  /**
   * The session of a server is over: the core refused its refresh token and forgot it. Signs out and sends the UI to /connect, once.
   * Ignored when that server is not the one the store is signed in to (already signed out).
   */
  sessionEnded({ state, dispatch }, { serverConnectionConfigId } = {}) {
    const current = state.serverConnectionConfig
    if (!current || (serverConnectionConfigId && current.id !== serverConnectionConfigId)) return
    if (!endingSession) {
      endingSession = (async () => {
        try {
          console.log('[user] Session ended by the core - logging out')
          await dispatch('logout')
          if (window.location.pathname !== '/connect') {
            window.location.href = '/connect?error=refreshTokenFailed&serverConnectionConfigId=' + current.id
          }
        } catch (error) {
          console.error('[user] Failed to end the session:', error)
        }
      })()
      // Only while it runs: once the sign-out is done the store has no server, so later calls return above
      endingSession.finally(() => (endingSession = null))
    }
    return endingSession
  }
}

export const mutations = {
  logout(state) {
    state.user = null
    state.accessToken = null
    state.serverConnectionConfig = null
  },
  setUser(state, user) {
    state.user = user
  },
  setAccessToken(state, accessToken) {
    state.accessToken = accessToken
  },
  removeMediaProgress(state, id) {
    if (!state.user) return
    state.user.mediaProgress = state.user.mediaProgress.filter((mp) => mp.id != id)
  },
  updateUserMediaProgress(state, data) {
    if (!data || !state.user) return
    const mediaProgressIndex = state.user.mediaProgress.findIndex((mp) => mp.id === data.id)
    if (mediaProgressIndex >= 0) {
      state.user.mediaProgress.splice(mediaProgressIndex, 1, data)
    } else {
      state.user.mediaProgress.push(data)
    }
  },
  setServerConnectionConfig(state, serverConnectionConfig) {
    state.serverConnectionConfig = serverConnectionConfig
  },
  setSettings(state, settings) {
    if (!settings) return
    state.settings = settings
  },
  updateBookmark(state, bookmark) {
    if (!state.user?.bookmarks) return
    state.user.bookmarks = state.user.bookmarks.map((bm) => {
      if (bm.libraryItemId === bookmark.libraryItemId && bm.time === bookmark.time) {
        return bookmark
      }
      return bm
    })
  },
  deleteBookmark(state, { libraryItemId, time }) {
    if (!state.user?.bookmarks) return
    state.user.bookmarks = state.user.bookmarks.filter((bm) => {
      if (bm.libraryItemId === libraryItemId && bm.time === time) return false
      return true
    })
  }
}
