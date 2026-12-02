export default function ({ $axios, store }) {
  $axios.onRequest((config) => {
    console.log('[Axios] Making request to ' + config.url)
    if (config.url.startsWith('http:') || config.url.startsWith('https:') || config.url.startsWith('capacitor:')) {
      return
    }

    const bearerToken = store.getters['user/getToken']
    if (bearerToken) {
      config.headers.common['Authorization'] = `Bearer ${bearerToken}`
    } else {
      console.warn('[Axios] No Bearer Token for request')
    }

    const serverUrl = store.getters['user/getServerAddress']
    if (serverUrl) {
      config.url = `${serverUrl}${config.url}`
    }
    console.log('[Axios] Request out', config.url)
  })

  $axios.onError(async (error) => {
    const originalRequest = error.config
    const code = parseInt(error.response && error.response.status)
    const message = error.response ? error.response.data || 'Unknown Error' : 'Unknown Error'

    console.error('Axios error', code, message)

    // Handle 401 Unauthorized (token expired)
    if (code === 401 && !originalRequest._retry) {
      // The auth endpoints themselves never get a refresh: a refused login ends the session, a refused refresh is left to the caller
      if (originalRequest.url.endsWith('/auth/refresh')) return Promise.reject(error)
      if (originalRequest.url.endsWith('/login')) {
        await store.dispatch('user/sessionEnded', { serverConnectionConfigId: store.getters['user/getServerConnectionConfigId'] })
        return Promise.reject(error)
      }

      originalRequest._retry = true
      const sentHeaders = originalRequest.headers || {}
      const sentToken = String(sentHeaders.Authorization || (sentHeaders.common && sentHeaders.common.Authorization) || '').replace(/^Bearer /, '')

      // The JS core refreshes the login (once for all the requests that failed together) and the store takes the new token
      let newAccessToken = null
      try {
        newAccessToken = await store.dispatch('user/refreshToken', { staleToken: sentToken })
      } catch (refreshError) {
        // The login is still good (no network, server error, no core): fail this request and try again next time
        console.error('Token refresh could not be completed, staying logged in:', refreshError?.message)
        return Promise.reject(error)
      }
      // null: the core refused the refresh token and the store has signed out already
      if (!newAccessToken) return Promise.reject(error)

      originalRequest.headers = { ...sentHeaders, Authorization: `Bearer ${newAccessToken}` }
      // If it fails the token is still valid, so this never logs out
      return $axios(originalRequest)
    }

    return Promise.reject(error)
  })
}
