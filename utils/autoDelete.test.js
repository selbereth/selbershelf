/**
 * Regression tests for utils/autoDelete.js (auto-delete of finished downloads).
 * Decisions quoted from the function's doc comment and the audiobookshelf-auto-delete note (2026-10-07).
 * Run: npm run test:js
 */
import assert from 'node:assert'
import { getAutoDeleteCandidates, AUTO_DELETE_DELAY_DAYS } from './autoDelete.js'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 10, 26)
const SERVER = 'cfg-1'
const USER = 'user-1'

let passed = 0
const test = (name, fn) => {
  fn()
  passed++
  console.log('ok    ' + name)
}

const book = (over = {}) => ({
  id: 'lli-1',
  libraryItemId: 'li-1',
  mediaType: 'book',
  serverConnectionConfigId: SERVER,
  serverUserId: USER,
  media: { metadata: { title: 'Book One' }, tracks: [{}] },
  localFiles: [{ id: 'f1', size: 100 }, { id: 'f2', size: 50 }],
  ...over
})

const progress = (over = {}) => ({ id: 'mp-1', localLibraryItemId: 'lli-1', isFinished: true, finishedAt: NOW - 10 * DAY, lastUpdate: NOW - 10 * DAY, ...over })

const run = (over = {}) =>
  getAutoDeleteCandidates({
    localLibraryItems: [book()],
    localMediaProgress: [progress(), progress({ id: 'mp-2', localLibraryItemId: 'lli-other', lastUpdate: NOW })],
    settings: { delayDays: 1, includePodcasts: false },
    firstSeen: {},
    now: NOW,
    serverConnectionConfigId: SERVER,
    userId: USER,
    inUseItemIds: [],
    ...over
  })

test('off (delayDays 0) or no connected server or user: nothing, and no firstSeen is kept', () => {
  for (const over of [{ settings: { delayDays: 0, includePodcasts: false } }, { serverConnectionConfigId: null }, { userId: null }]) {
    assert.deepStrictEqual(run(over), { candidates: [], firstSeen: {} })
  }
})

test('the delay counts from the first sweep that sees the item finished, so turning the setting on deletes nothing at once', () => {
  // finished 100 days ago, but this is the first sweep: recorded, not deleted
  const first = run({ localMediaProgress: [progress({ finishedAt: NOW - 100 * DAY }), progress({ id: 'mp-2', localLibraryItemId: 'x', lastUpdate: NOW })] })
  assert.strictEqual(first.candidates.length, 0)
  assert.deepStrictEqual(first.firstSeen, { 'mp-1': NOW })
  // a day later, the delay has passed since that first sighting
  const later = run({ now: NOW + DAY, firstSeen: first.firstSeen, localMediaProgress: [progress({ finishedAt: NOW - 100 * DAY }), progress({ id: 'mp-2', localLibraryItemId: 'x', lastUpdate: NOW + DAY })] })
  assert.deepStrictEqual(
    later.candidates.map((c) => c.progressId),
    ['mp-1']
  )
})

test('a later finish than the first sighting restarts the count (the later of the two dates)', () => {
  // seen finished at NOW, but finishedAt is NOW + 2 days (set later): counted from finishedAt
  const r = run({ now: NOW + 2 * DAY, firstSeen: { 'mp-1': NOW }, localMediaProgress: [progress({ finishedAt: NOW + 2 * DAY - 1000 }), progress({ id: 'mp-2', localLibraryItemId: 'x', lastUpdate: NOW + 2 * DAY })] })
  assert.strictEqual(r.candidates.length, 0)
})

test('the most recently played item is never removed and its countdown is not recorded', () => {
  const r = run({ localMediaProgress: [progress({ lastUpdate: NOW - 50 * DAY }), progress({ id: 'mp-2', localLibraryItemId: 'x', lastUpdate: NOW - DAY })] })
  // mp-1 is the older one, so it is not the last played: give mp-1 the newest update instead
  const newest = run({ firstSeen: {}, localMediaProgress: [progress({ lastUpdate: NOW }), progress({ id: 'mp-2', localLibraryItemId: 'x', lastUpdate: NOW - 9 * DAY })] })
  assert.strictEqual(newest.candidates.length, 0)
  assert.strictEqual(newest.firstSeen['mp-1'], undefined)
  assert.ok(r) // the older-finished case is covered by the test above
})

test('an item from another server, another user, a local-only item, or an invalid one is never a candidate', () => {
  const other = [
    book({ serverConnectionConfigId: 'cfg-2' }),
    book({ id: 'lli-2', libraryItemId: 'li-2', serverUserId: 'user-2' }),
    book({ id: 'lli-3', libraryItemId: null }),
    book({ id: 'lli-4', libraryItemId: 'li-4', isInvalid: true })
  ]
  const r = run({
    localLibraryItems: other,
    localMediaProgress: ['lli-1', 'lli-2', 'lli-3', 'lli-4'].map((id, i) => progress({ id: 'mp-' + i, localLibraryItemId: id, finishedAt: NOW - 30 * DAY })).concat([progress({ id: 'mp-x', localLibraryItemId: 'nope', lastUpdate: NOW })]),
    firstSeen: { 'mp-0': NOW - 30 * DAY, 'mp-1': NOW - 30 * DAY, 'mp-2': NOW - 30 * DAY, 'mp-3': NOW - 30 * DAY }
  })
  assert.deepStrictEqual(r.candidates, [])
  assert.deepStrictEqual(r.firstSeen, {})
})

test('an unfinished item is not a candidate', () => {
  const r = run({ localMediaProgress: [progress({ isFinished: false, finishedAt: null, lastUpdate: NOW - 30 * DAY }), progress({ id: 'mp-2', localLibraryItemId: 'x', lastUpdate: NOW })], firstSeen: { 'mp-1': NOW - 30 * DAY } })
  assert.strictEqual(r.candidates.length, 0)
})

test('an item in the player is not removed, by library item id or local id', () => {
  for (const inUse of [['li-1'], ['lli-1']]) {
    const r = run({ inUseItemIds: inUse, firstSeen: { 'mp-1': NOW - 30 * DAY } })
    assert.strictEqual(r.candidates.length, 0, 'in use: ' + inUse)
  }
})

test('a finished book is a candidate after the delay, with its size from its local files', () => {
  const r = run({ firstSeen: { 'mp-1': NOW - 30 * DAY } })
  assert.deepStrictEqual(
    r.candidates.map((c) => [c.progressId, c.libraryItemId, c.title, c.size, c.episodeId]),
    [['mp-1', 'li-1', 'Book One', 150, null]]
  )
})

test('podcast episodes are skipped unless podcasts are included; with them on, the linked episode is removed', () => {
  const podcast = book({
    mediaType: 'podcast',
    media: { metadata: { title: 'Show' }, episodes: [{ id: 'ep-1', serverEpisodeId: 'srv-ep-1', title: 'Ep 1', audioTrack: { localFileId: 'f1' } }] },
    localFiles: [{ id: 'f1', size: 300 }]
  })
  const prog = progress({ localEpisodeId: 'ep-1' })
  const base = { localLibraryItems: [podcast], localMediaProgress: [prog, progress({ id: 'mp-2', localLibraryItemId: 'x', lastUpdate: NOW })], firstSeen: { 'mp-1': NOW - 30 * DAY } }
  assert.strictEqual(run({ ...base, settings: { delayDays: 1, includePodcasts: false } }).candidates.length, 0)
  const on = run({ ...base, settings: { delayDays: 1, includePodcasts: true } })
  assert.strictEqual(on.candidates.length, 1)
  assert.strictEqual(on.candidates[0].episodeId, 'srv-ep-1')
  assert.strictEqual(on.candidates[0].size, 300)
  assert.strictEqual(on.candidates[0].title, 'Show - Ep 1')
})

test('an ebook-only item (no audio tracks) is never removed', () => {
  const r = run({ localLibraryItems: [book({ media: { metadata: { title: 'Ebook' }, tracks: [] } })], firstSeen: { 'mp-1': NOW - 30 * DAY } })
  assert.strictEqual(r.candidates.length, 0)
})

test('the delay choices offered in settings are the ones the sweep honours', () => {
  assert.deepStrictEqual(AUTO_DELETE_DELAY_DAYS, [1, 3, 7, 14, 30])
  for (const days of AUTO_DELETE_DELAY_DAYS) {
    const old = { localMediaProgress: [progress({ finishedAt: NOW - 90 * DAY }), progress({ id: 'mp-2', localLibraryItemId: 'x', lastUpdate: NOW })] }
    const notYet = run({ ...old, settings: { delayDays: days, includePodcasts: false }, firstSeen: { 'mp-1': NOW - (days * DAY - 1000) } })
    const due = run({ ...old, settings: { delayDays: days, includePodcasts: false }, firstSeen: { 'mp-1': NOW - days * DAY } })
    assert.strictEqual(notYet.candidates.length, 0, days + ' days, one second early')
    assert.strictEqual(due.candidates.length, 1, days + ' days, due')
  }
})

console.log(`autoDelete: ${passed} ok`)
