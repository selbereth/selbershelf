/** State of the EPUB read-aloud session. The session logic lives in `utils/tts/ttsSession.js` */
export const state = () => ({
  active: false,
  playing: false,
  /** Shown again after the app was reopened: paused, nothing is sent to the speech engine until play is pressed */
  restored: false,
  /** While restored, the book is opened to show where it is: 'idle', 'loading' (skeleton lines), 'ready' or 'failed' (the cover is shown) */
  preview: 'idle',
  /** The sentences around the cursor ({id, text, paragraph}) read from the book while restored */
  previewItems: null,
  rate: 1,
  libraryItemId: null,
  /** The same book can be open as the downloaded copy or the server's: either id identifies this session */
  serverLibraryItemId: null,
  localLibraryItemId: null,
  libraryItem: null,
  localLibraryItem: null,
  title: '',
  author: '',
  progress: 0, // 0-100, whole book
  /** Where the current chapter starts and ends in the book, 0-100 (both 0 when unknown) */
  chapterStart: 0,
  chapterEnd: 0,
  /** The sentence being spoken, and how far the voice has got in it (characters). The text view scrolls by this. */
  currentSentenceId: null,
  wordStart: 0,
  wordEnd: 0,
  wordAt: 0, // when the voice reached the word (ms)
  /** Table of contents entries that map to a spine item: {id, title, spine, href} */
  chapters: [],
  currentChapterIndex: -1,
  sleepRunning: false,
  sleepAtChapterEnd: false,
  sleepRemaining: 0 // seconds
})

export const getters = {
  currentChapter: (state) => state.chapters[state.currentChapterIndex] || null,
  nextChapter: (state) => state.chapters[state.currentChapterIndex + 1] || null
}

export const mutations = {
  setSession(state, session) {
    // Play was pressed on a restored session: its chapter and text stay on screen until the first sentence replaces them
    const previous = state.restored ? state.chapters[state.currentChapterIndex] : null
    state.active = true
    state.playing = false
    state.restored = false
    state.preview = 'idle'
    state.previewItems = null
    if (previous) state.currentSentenceId = null
    state.libraryItemId = session.libraryItemId
    state.serverLibraryItemId = session.serverLibraryItemId || null
    state.localLibraryItemId = session.localLibraryItemId || null
    state.libraryItem = session.libraryItem
    state.localLibraryItem = session.localLibraryItem
    state.title = session.title
    state.author = session.author
    state.progress = session.progress || 0
    state.chapters = session.chapters || []
    state.currentChapterIndex = previous ? state.chapters.findIndex((c) => c.id === previous.id) : -1
    if (!previous) {
      state.chapterStart = 0
      state.chapterEnd = 0
    }
    state.sleepRunning = false
    state.sleepAtChapterEnd = false
    state.sleepRemaining = 0
  },
  /** The last session, remembered across an app restart */
  setRestoredSession(state, session) {
    state.active = true
    state.playing = false
    state.restored = true
    state.libraryItemId = session.libraryItemId
    state.serverLibraryItemId = session.serverLibraryItemId || null
    state.localLibraryItemId = session.localLibraryItemId || null
    state.libraryItem = session.libraryItem
    state.localLibraryItem = session.localLibraryItem
    state.title = session.title
    state.author = session.author
    state.progress = session.progress || 0
    state.chapters = []
    state.currentChapterIndex = -1
    state.chapterStart = 0
    state.chapterEnd = 0
    state.currentSentenceId = null
    state.wordEnd = 0
    state.preview = 'idle'
    state.previewItems = null
  },
  /** The book of a restored session was opened (or is being): see `preview` in the state */
  setPreview(state, { state: status, chapters, chapterIndex, items, currentId }) {
    state.preview = status
    if (status !== 'ready') return
    state.chapters = chapters
    state.currentChapterIndex = chapterIndex
    state.previewItems = items
    state.currentSentenceId = currentId
    state.wordStart = 0
    state.wordEnd = 0
  },
  clear(state) {
    state.active = false
    state.restored = false
    state.preview = 'idle'
    state.previewItems = null
    state.playing = false
    state.libraryItemId = null
    state.serverLibraryItemId = null
    state.localLibraryItemId = null
    state.libraryItem = null
    state.localLibraryItem = null
    state.chapters = []
    state.currentChapterIndex = -1
    state.currentSentenceId = null
    state.wordEnd = 0
    state.sleepRunning = false
    state.sleepAtChapterEnd = false
    state.sleepRemaining = 0
  },
  setPlaying(state, val) {
    state.playing = !!val
  },
  setRate(state, val) {
    state.rate = val
  },
  setProgress(state, val) {
    state.progress = val
  },
  setCurrentChapterIndex(state, val) {
    state.currentChapterIndex = val
  },
  setCurrentSentence(state, id) {
    state.currentSentenceId = id
    state.wordStart = 0
    state.wordEnd = 0
    state.wordAt = Date.now()
  },
  setWord(state, { id, start, end }) {
    if (id !== state.currentSentenceId) return
    state.wordStart = start
    state.wordEnd = end
    state.wordAt = Date.now()
  },
  /** No word is highlighted (the core's readAloudWord with no id: a pause, a skip, a stop) */
  clearWord(state) {
    state.wordStart = 0
    state.wordEnd = 0
  },
  /** The core's chapter list (readAloudState), kept as it is when the core does not send it again */
  setChapters(state, chapters) {
    state.chapters = chapters || []
  },
  setChapterRange(state, { start, end }) {
    state.chapterStart = start
    state.chapterEnd = end
  },
  setSleep(state, { running, atChapterEnd, remaining }) {
    state.sleepRunning = !!running
    state.sleepAtChapterEnd = !!atChapterEnd
    state.sleepRemaining = remaining || 0
  }
}
