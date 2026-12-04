/**
 * The EPUB read-aloud session as the screen sees it while the core owns it (system.flags coreRead on). It has the same interface as
 * ttsSession.js (the screen's old owner), so the components only change their import (readAloudSession.js picks one of the two,
 * once, by the switch). The core decides everything: the session, the sentences, the cursor, the position, the chapters, the seeks,
 * the history and what is saved. This adapter only sends the screen's commands (callCore 'readAloud.<name>') and shows what the core
 * reports (ui events readAloudState, readAloudSentence, readAloudPreview, ttsSleepTimer).
 *
 * Rules:
 *  - it never saves or syncs progress, and never calls a method with progress, save or sync in its name (coreSession.test.js);
 *  - the reader is told the sentence being read once per event, but a burst of sentence events after the app comes back to the
 *    foreground is held until it is quiet for QUIET_MS and only the newest one is shown (the page is turned once);
 *  - the core's history (readAloud.history, readAloud.historyMark) replaces the screen's localStorage copy.
 *
 * The owner check of a restored session is the core's (readAloud.js restore and sign-out), so checkRestoredOwner is a no-op here.
 * The word highlight: the reader's text view asks for the words (wantWords) while it is on screen; the core sends readAloudWord
 * {id, start, end} for the word being spoken, or {id: null} to clear it. The screen only puts it in the store (tts.setWord).
 *
 *   createCoreSession({ callCore, onCore, log, timers, visibility })
 *     callCore(method, args): plugins/capacitor/AbsCore.js; onCore(handler): handler(event, data)
 */
export const QUIET_MS = 700 // a burst of sentence events is shown once it has been quiet this long (ttsSession.js RESUME_BURST_QUIET_MS)
export const SLEEP_TICK_MS = 1000
export const WORDS_RENEW_MS = 2000 // while the text view is mounted, the screen asks for the words this often (the core's lease is 4 s)

/** The browser's timers and the page's visibility (the Node tests pass their own) */
export const browserTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h),
  every: (fn, ms) => setInterval(fn, ms),
  stopEvery: (h) => clearInterval(h)
}
export const browserVisibility = () => ({
  isHidden: () => !!globalThis.document?.hidden,
  subscribe: (fn) => globalThis.document?.addEventListener?.('visibilitychange', fn)
})

/** A library item as the store keeps it, when the screen has only the id (the core's state gives ids, title and author) */
const itemStub = (id, title, author, coverPath = null) => (id ? { id, media: { ...(coverPath ? { coverPath } : {}), metadata: { title: title || '', authorName: author || '' } } } : null)

export function createCoreSession({ callCore, onCore, log = () => {}, timers = browserTimers, visibility = browserVisibility() } = {}) {
  const ask = (name, args = {}) => callCore('readAloud.' + name, args)
  let store = null
  let toast = null
  let strings = {}
  let listening = false
  /** The readers (the EPUB reader while it is open) and the sentence cfi the core last reported */
  const readers = new Set()
  let currentCfi = null
  let spine = null
  /** Full library items the screen has (from start), by id: the store keeps them for the cover and the ids */
  const known = new Map()
  let catchingUp = false
  let pending = null
  let quietTimer = null
  let sleepInterval = null
  let sleepEndsAt = 0
  let wordsRenew = null // the interval that renews the screen's ask for words (null: the view is not mounted)

  const str = (key) => strings[key] || key

  /** The store's session record from a core state (readAloudState) */
  function sessionOf(s) {
    // The cover of a restored session the screen did not open itself: the core's state carries the item's cover path (readAloud.js coverPath)
    const liveItem = known.get(s.serverLibraryItemId) || known.get(s.localLibraryItemId) || itemStub(s.serverLibraryItemId || s.localLibraryItemId, s.title, s.author, s.coverPath)
    return {
      libraryItemId: s.libraryItemId || s.serverLibraryItemId || s.localLibraryItemId || null,
      serverLibraryItemId: s.serverLibraryItemId || null,
      localLibraryItemId: s.localLibraryItemId || null,
      libraryItem: liveItem,
      localLibraryItem: s.localLibraryItemId ? known.get(s.localLibraryItemId) || { id: s.localLibraryItemId, coverContentUrl: s.coverUri || '' } : null,
      title: s.title || '',
      author: s.author || '',
      progress: typeof s.percent === 'number' ? s.percent : 0
    }
  }

  /** What a start sends: the ids, the title and author, the cover, the book's language and where to start */
  function requestOf(meta = {}, book = null, startCfi = null) {
    const li = meta.libraryItem || null
    const metadata = book?.packaging?.metadata || {}
    const serverId = meta.serverLibraryItemId || null
    if (li) known.set(serverId || li.id, li)
    if (meta.localLibraryItem) known.set(meta.localLibraryItemId || meta.localLibraryItem.id, meta.localLibraryItem)
    return {
      localLibraryItemId: meta.localLibraryItemId || null,
      libraryItemId: serverId,
      serverConnectionConfigId: serverId ? store?.getters?.['user/getServerConnectionConfigId'] || null : null,
      title: li?.media?.metadata?.title || metadata.title || '',
      author: li?.media?.metadata?.authorName || metadata.creator || '',
      coverUri: coverUriOf(meta),
      coverPath: li?.media?.coverPath || null,
      voiceId: null,
      lang: metadata.language || null,
      cfi: startCfi || null,
      // A place the reader chose (its page, a tapped sentence) is kept even on a finished book; no place is a start from the top
      chosenPlace: !!startCfi,
      keepProgress: meta.keepProgress !== false,
      // The screen does not ask the server for the place it starts from: the core holds the place until the server answers (serverPlace.js)
      serverPlaceKnown: false
    }
  }

  /** The cover shown by the notification (ttsSession.js coverUriFor) */
  function coverUriOf(meta) {
    const local = meta.localLibraryItem?.coverContentUrl
    if (local) return local
    const id = meta.serverLibraryItemId || meta.libraryItem?.id
    const url = id ? store?.getters?.['globals/getLibraryItemCoverSrcById']?.(id, 'placeholder') : null
    return url && url.startsWith('http') ? url : ''
  }

  /** The core's state (readAloudState, or an answer to a command) in the store */
  function applyState(s) {
    if (!store || !s || s.off) return
    if (!s.active) {
      currentCfi = null
      spine = null
      clearSleep()
      if (store.state.tts.active) {
        store.commit('tts/clear')
        readers.forEach((h) => h.onStopped?.())
      }
      return
    }
    if (s.cfi) currentCfi = s.cfi
    if (typeof s.spine === 'number') spine = s.spine
    if (typeof s.rate === 'number' && s.rate > 0) store.commit('tts/setRate', s.rate)
    const tts = store.state.tts
    if (!tts.active || tts.restored !== !!s.restored) {
      const session = sessionOf(s)
      if (s.restored) store.commit('tts/setRestoredSession', session)
      else store.commit('tts/setSession', { ...session, chapters: s.chapters || tts.chapters })
    }
    if (s.chapters) store.commit('tts/setChapters', s.chapters)
    store.commit('tts/setPlaying', !!s.playing)
    if (typeof s.percent === 'number') store.commit('tts/setProgress', s.percent)
    if (typeof s.currentChapterIndex === 'number') store.commit('tts/setCurrentChapterIndex', s.currentChapterIndex)
    store.commit('tts/setChapterRange', { start: s.chapterStart || 0, end: s.chapterEnd || 0 })
  }

  /** The preview of a restored session (readAloudPreview, or the answer to readAloud.preview) */
  function applyPreview(p) {
    if (!store || !p) return
    if (p.state === 'ready') {
      store.commit('tts/setPreview', { state: 'ready', chapters: p.chapters || [], chapterIndex: p.chapterIndex ?? -1, items: p.items || [], currentId: p.currentId ?? null })
      if (p.chapterRange) store.commit('tts/setChapterRange', { start: p.chapterRange.start || 0, end: p.chapterRange.end || 0 })
      return
    }
    store.commit('tts/setPreview', { state: p.state === 'loading' || p.state === 'failed' ? p.state : 'idle' })
  }

  /** The word of the sentence being read (the core's meaning of the native range); {id: null} clears it */
  function applyWord(d) {
    if (!store || !d) return
    if (d.id === null || d.id === undefined) store.commit('tts/clearWord')
    else store.commit('tts/setWord', { id: d.id, start: d.start, end: d.end })
  }

  function show(d) {
    if (store) store.commit('tts/setCurrentSentence', d.id)
    if (typeof d.spine === 'number') spine = d.spine
    readers.forEach((h) => h.onSentence({ id: d.id, cfi: d.cfi, spine: d.spine }))
  }

  /** A sentence the core reports as being read. Held while the app is coming back to the foreground (see QUIET_MS) */
  function onSentence(d) {
    if (!d || !d.cfi) return
    currentCfi = d.cfi
    if (catchingUp) {
      pending = d
      armQuiet()
      return
    }
    show(d)
  }

  function armQuiet() {
    if (quietTimer !== null) timers.clear(quietTimer)
    quietTimer = timers.set(() => {
      quietTimer = null
      catchingUp = false
      const d = pending
      pending = null
      if (d) show(d)
    }, QUIET_MS)
  }

  function onVisibility() {
    if (visibility.isHidden()) return
    catchingUp = true
    armQuiet()
  }

  /** The sleep timer's countdown on the screen (tts.js emits the state; the second-by-second display is the screen's, as ttsSession.js) */
  function applySleep({ remainingMs = 0, running = false, atChapterEnd = false } = {}) {
    clearSleep()
    sleepEndsAt = running && !atChapterEnd ? Date.now() + remainingMs : 0
    const update = () => {
      const remaining = sleepEndsAt ? Math.max(0, Math.round((sleepEndsAt - Date.now()) / 1000)) : 0
      store?.commit('tts/setSleep', { running, atChapterEnd, remaining })
    }
    update()
    if (sleepEndsAt) sleepInterval = timers.every(update, SLEEP_TICK_MS)
  }

  function clearSleep() {
    if (sleepInterval !== null) timers.stopEvery(sleepInterval)
    sleepInterval = null
    sleepEndsAt = 0
  }

  function onEvent(event, data) {
    if (event === 'readAloudState') {
      // A session that stops running (the app swiped away) turns restored: its text is previewed, as at the start of the app
      const wasRestored = !!store && store.state.tts.active && store.state.tts.restored
      applyState(data)
      if (data && data.active && data.restored && !wasRestored) {
        ask('preview')
          .then(applyPreview)
          .catch((e) => log('readAloud (screen): preview failed: ' + (e && e.message)))
      }
    } else if (event === 'readAloudError') {
      // The speech failed: the core paused the session at its saved sentence (ttsSession.js shows the same toast)
      toast?.error((data && data.message) || str('MessageTtsError'))
    } else if (event === 'readAloudNotice') {
      toast?.info?.((data && data.message) || '')
    } else if (event === 'readAloudSentence') onSentence(data)
    else if (event === 'readAloudWord') applyWord(data)
    else if (event === 'readAloudPreview') applyPreview(data)
    else if (event === 'ttsSleepTimer') applySleep(data)
  }

  /** Runs a command and shows its answer; a failure is logged and the screen keeps what it shows */
  async function command(name, args) {
    try {
      const s = await ask(name, args)
      applyState(s)
      return s
    } catch (e) {
      log('readAloud (screen): ' + name + ' failed: ' + (e && e.message))
      throw e
    }
  }

  return {
    init(storeArg, toastArg, app) {
      store = storeArg
      toast = toastArg
      strings = app?.$strings || {}
      if (listening) return
      listening = true
      try {
        Promise.resolve(onCore(onEvent)).catch((e) => log('readAloud (screen): events not reachable: ' + (e && e.message)))
      } catch (e) {
        log('readAloud (screen): events not reachable: ' + (e && e.message))
      }
      visibility.subscribe(onVisibility)
    },

    /** The core restores the saved session itself; the screen shows it (paused) and asks for its preview */
    async restore() {
      try {
        const s = await ask('state')
        if (!s || s.off) return
        applyState(s)
        if (s.restored) applyPreview(await ask('preview'))
      } catch (e) {
        log('readAloud (screen): restore: ' + (e && e.message))
      }
    },

    /** Not ported: the core keeps a restored session without checking its owner (see the header) */
    checkRestoredOwner() {},

    /** A new session from `startCfi` (the reader's place). The core stops a running one itself */
    async start({ book = null, startCfi = null, meta = {} } = {}) {
      try {
        return await command('startFresh', requestOf(meta, book, startCfi))
      } catch (e) {
        toast?.error(str('MessageTtsFailedToOpenBook'))
      }
    },

    /** Play on a restored session: the core opens its book and carries on from the saved sentence */
    async resume() {
      if (!store?.state.tts.restored) return
      try {
        return await command('resume', {})
      } catch (e) {
        toast?.error(str('MessageTtsFailedToOpenBook'))
      }
    },

    async preview() {
      applyPreview(await ask('preview'))
    },

    async stop() {
      try {
        await ask('stop')
      } catch (e) {
        log('readAloud (screen): stop failed: ' + (e && e.message))
      }
      applyState({ active: false })
    },

    async playPause() {
      return command('playPause', {})
    },

    skip(count) {
      if (store?.state.tts.restored) return
      return command('skip', { by: 'sentence', count })
    },

    setRate(rate) {
      store?.commit('tts/setRate', rate)
      return command('setRate', { rate })
    },

    jumpToChapter(chapter) {
      const chapters = store?.state.tts.chapters || []
      const index = chapters.findIndex((c) => c.id === chapter?.id)
      if (index < 0) return
      return command('jumpToChapter', { index })
    },

    skipChapter(direction) {
      return command('skipChapter', { direction })
    },

    seekToPercent(percent) {
      return command('seekToPercent', { percent })
    },

    seekToPercentInChapter(percent) {
      return command('seekToPercentInChapter', { percent })
    },

    readFrom(cfi) {
      return command('readFrom', { cfi })
    },

    /** The sleep timer (tts.js in the core): a fixed time, or the end of the current chapter (the next chapter's first sentence) */
    async setSleepTimer({ ms, isChapterTime }) {
      if (store?.state.tts.restored) return toast?.info(str('MessageTtsPressPlayFirst'))
      const { chapters = [], currentChapterIndex = -1 } = store?.state.tts || {}
      const next = chapters[currentChapterIndex + 1]
      return ask('sleep', { op: 'set', ms, isChapterTime: !!isChapterTime, untilSpine: next ? next.spine : Number.MAX_SAFE_INTEGER, currentSpine: spine })
    },

    adjustSleepTimer(ms) {
      return ask('sleep', { op: ms < 0 ? 'decrease' : 'increase', ms: Math.abs(ms) })
    },

    cancelSleepTimer() {
      return ask('sleep', { op: 'cancel' })
    },

    attachReader(handler) {
      readers.add(handler)
    },

    detachReader(handler) {
      readers.delete(handler)
    },

    get readerAttached() {
      return readers.size > 0
    },

    get currentCfi() {
      return currentCfi
    },

    /** The sentence being read (or the cursor) for the reader when it opens or comes back: the core's answer, not a replay */
    async getState() {
      const s = await ask('state')
      applyState(s)
      return { active: !!s?.active, playing: !!s?.playing, restored: !!s?.restored, currentCfi: currentCfi || s?.cfi || null }
    },

    /** The sentences around the one being read, for the text view: {sentences: [{id, text, paragraph}]} */
    getWindow(args) {
      return ask('window', args)
    },

    /**
     * The text view asks for the words of the sentence being read (true) or no longer shows them (false). While it is mounted the ask
     * is renewed: when the view is gone without a destroy (WebView, swipe), nothing renews it and the core turns the words off.
     */
    wantWords(on) {
      const send = (value) => ask('wantWords', { on: value }).catch((e) => log('readAloud (screen): words failed: ' + (e && e.message)))
      if (!on) {
        if (wordsRenew !== null) timers.stopEvery(wordsRenew)
        wordsRenew = null
        return send(false)
      }
      if (wordsRenew === null) wordsRenew = timers.every(() => send(true), WORDS_RENEW_MS)
      return send(true)
    },

    /** The reading history of a book from the core store, oldest first */
    async loadHistory(itemId) {
      const events = await ask('history', { itemId })
      return Array.isArray(events) ? events : []
    },

    /** A mark in the history (the reader's jumps): the core keeps it, same rule as ebookHistory.js */
    markHistory(itemId, name, cfi, progress = null) {
      return ask('historyMark', { itemId, name, cfi, progress }).catch((e) => log('readAloud (screen): history mark failed: ' + (e && e.message)))
    }
  }
}
