// Test stub for '@/plugins/capacitor' (the native plugins). Only the calls the tests reach are here; they record what happens.
export const calls = []
const record = (name, value) => async (...args) => {
  calls.push([name, ...args])
  return typeof value === 'function' ? value(...args) : value
}

export const AbsTts = {
  getRate: record('AbsTts.getRate', { rate: 1 }),
  getState: record('AbsTts.getState', { active: false, playing: false }),
  setRate: record('AbsTts.setRate', {})
}

export const AbsAudioPlayer = {
  getState: record('AbsAudioPlayer.getState', { playing: false })
}

export const AbsLogger = {
  info: record('AbsLogger.info'),
  error: record('AbsLogger.error')
}

export const AbsFileSystem = {
  deleteTrackFromItem: record('AbsFileSystem.deleteTrackFromItem', {}),
  deleteItem: record('AbsFileSystem.deleteItem', {})
}

// The JS core (plugins/capacitor/AbsCore.js). Tests set coreAnswers[method] to a value or a function(args) that answers the call
export const coreAnswers = {}
export async function callCore(method, args = {}) {
  calls.push(['callCore', method, args])
  if (!(method in coreAnswers)) throw new Error('no core answer in the test for ' + method)
  const answer = coreAnswers[method]
  return typeof answer === 'function' ? answer(args) : answer
}
