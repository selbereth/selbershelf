// Test stub for '@capacitor/core' (CapacitorHttp, Capacitor) and '@capacitor/browser' (Browser). The tests queue the HTTP answers.
export const httpCalls = []
export const httpResponses = [] // each request takes the next one: { status, data }
const http = async (options) => {
  httpCalls.push(options)
  return httpResponses.shift()
}
export const CapacitorHttp = { request: http, post: http }
export const Capacitor = { getPlatform: () => 'android' }
export const Browser = { open: async () => {} }
