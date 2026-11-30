/**
 * Auto-delete sweep spacing (plugins/autoDelete.js isDue, the caller of AUTO_DELETE_SWEEP_INTERVAL). Runs in `npm run test:js`.
 * The real plugin is loaded: its '@/utils/autoDelete' import is resolved by utils/run-js-tests.mjs, and Date.now is faked here.
 */
import assert from 'node:assert'
import autoDeletePlugin from '../plugins/autoDelete'
import { AUTO_DELETE_SWEEP_INTERVAL } from './autoDelete'

const HOUR = 60 * 60 * 1000
let now = 1_000_000_000_000
Date.now = () => now

function make(delayDays) {
  let saved = delayDays === undefined ? undefined : { delayDays }
  let injected = null
  const app = {
    $localStore: {
      getAutoDeleteSettings: async () => saved,
      setAutoDeleteSettings: async (s) => { saved = s }
    }
  }
  autoDeletePlugin({ app, store: { getters: {}, state: {} } }, (name, value) => { injected = { name, value } })
  assert.strictEqual(injected.name, 'autoDelete')
  return injected.value
}

async function run(name, fn) {
  await fn()
  console.log('ok    ' + name)
}

await run('the sweep interval is half a day', async () => {
  assert.strictEqual(AUTO_DELETE_SWEEP_INTERVAL, 12 * HOUR)
})

await run('with auto-delete off (the default) no sweep is due, even at app start', async () => {
  const ad = make(undefined)
  assert.strictEqual(await ad.isDue(), false)
  const off = make(0)
  assert.strictEqual(await off.isDue(), false)
})

await run('with auto-delete on, the first sweep of an app start is due at once', async () => {
  const ad = make(7)
  assert.strictEqual(ad.lastSweepAt, 0)
  assert.strictEqual(await ad.isDue(), true)
})

await run('while the app stays open a sweep is spaced out: due again only after the interval', async () => {
  const ad = make(7)
  ad.lastSweepAt = now
  assert.strictEqual(await ad.isDue(), false, 'just swept')
  now += AUTO_DELETE_SWEEP_INTERVAL - 1
  assert.strictEqual(await ad.isDue(), false, 'one millisecond short of the interval')
  now += 1
  assert.strictEqual(await ad.isDue(), true, 'due exactly at the interval')
})

await run('saving the settings resets the sweep timer, so a changed delay is applied on the next sweep', async () => {
  const ad = make(7)
  ad.lastSweepAt = now
  assert.strictEqual(await ad.isDue(), false)
  await ad.saveSettings({ delayDays: 3, includePodcasts: false })
  assert.strictEqual(ad.lastSweepAt, 0)
  assert.strictEqual(await ad.isDue(), true)
})

console.log('auto-delete sweep: 6 ok')
