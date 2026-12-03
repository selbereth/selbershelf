import Foundation

/// The speech queue of the core-owned read-aloud on iOS: a port of android/.../tts/ReadAloudQueue.kt. The contract is the header of
/// utils/core/modules/readAloud.js. The queue keeps only what the engine is saying: the sentences not finished yet, in order. No
/// cursor, position, chapter, sleep or saving: the core decides those from the events this reports.
///
/// Speech callbacks carry "generation:seq". Pause, stop and a restart start a new generation, so what the engine reports for the
/// dropped speech is ignored and never reaches the core after a restart. All calls and callbacks run on the main thread.

/// A sentence the core sent: its id and its text. Native looks at nothing else.
struct ReadAloudSentence: Equatable {
    let id: Int
    let text: String
}

/// The state reason of a temporary audio-focus loss (the contract's `focus`).
let readAloudFocusReason = "focus"

/// The speech engine as the queue uses it (AVSpeechSynthesizer in ReadAloudEngine.swift; a fake in the tests).
protocol ReadAloudSpeechEngine: AnyObject {
    /// Sets the speed and the voice for the sentences handed over from now on. True when the language has no voice.
    func configure(rate: Float, voiceId: String?, lang: String?) -> Bool
    /// Speaks one sentence; its callbacks come back with `utteranceId`.
    func speak(_ utteranceId: String, _ text: String)
    /// Ends the speech in the engine. Late callbacks for it may still arrive and are ignored by the queue.
    func stop()
}

/// The engine's callbacks into the queue. `utteranceId` is nil for speech the queue no longer knows.
protocol ReadAloudEngineCallbacks: AnyObject {
    func engineDidStart(_ utteranceId: String?)
    func engineWillSpeakRange(_ utteranceId: String?, start: Int, end: Int)
    func engineDidFinish(_ utteranceId: String?)
}

/// The facts the queue reports up. The connector sends them as events.
protocol ReadAloudQueueListener: AnyObject {
    func onSentenceStart(id: Int, queued: Int)
    func onSentenceDone(id: Int, queued: Int)
    func onState(playing: Bool, reason: String?)
    func onError(message: String)
    func onEnded()
    /// The engine reached a word of the sentence `id`: [start, end) in UTF-16 characters of its text. Only while words are wanted.
    func onWord(id: Int, start: Int, end: Int)
}

final class ReadAloudQueue: ReadAloudEngineCallbacks {
    private struct Pending {
        let seq: Int
        let sentence: ReadAloudSentence
    }

    private let engine: ReadAloudSpeechEngine
    private let listener: ReadAloudQueueListener
    private var generation = 0
    private var seq = 0
    /// Sentences not finished yet, in order: the first one is speaking or next.
    private var pending: [Pending] = []
    /// The sentences before the restart's start sentence: kept as text for rewinding, never spoken, not counted in `queuedCount`.
    private var history: [ReadAloudSentence] = []
    /// pending[0 ..< handed] went to the engine in the current generation.
    private var handed = 0
    /// The sentence to pause before (readAloud.pauseBefore), nil for none. Taken once: the pause clears it.
    private var pauseBeforeId: Int?
    private var streamDone = false
    /// The core asked for the words of the sentence being spoken. Off: the engine's range callbacks are ignored.
    private var wordsWanted = false
    private var wantPlaying = false
    private var engineReady = false
    private var rate: Float = 1
    private var voiceId: String?
    private var lang: String?

    private(set) var playing = false

    /// Sentences not finished yet (what the events call `queued`). The history of a restart is not in it.
    var queuedCount: Int { pending.count }
    /// Sentences kept before the start of the last restart (for rewinding), not spoken.
    var historyCount: Int { history.count }

    init(engine: ReadAloudSpeechEngine, listener: ReadAloudQueueListener) {
        self.engine = engine
        self.listener = listener
    }

    /// The engine can speak: hands over what is waiting. Called once, after the engine exists.
    func engineDidBecomeReady() {
        engineReady = true
        feed()
    }

    /// Drops what was queued, keeps the sentences before `startId` as history, speaks from `startId` (the first sentence when nil or
    /// not in the list) and plays. Drops a pause before a sentence too.
    func restart(rate: Float, voiceId: String?, lang: String?, sentences: [ReadAloudSentence], startId: Int?, done: Bool, words: Bool) {
        wordsWanted = words
        dropSpeech()
        pending.removeAll()
        pauseBeforeId = nil
        self.rate = rate
        self.voiceId = voiceId
        self.lang = lang
        var from = 0
        if let id = startId, let idx = sentences.firstIndex(where: { $0.id == id }) { from = idx }
        history = Array(sentences[0..<from])
        appendLocked(Array(sentences[from...]))
        streamDone = done
        if !applyConfig() {
            pauseLocked(reason: nil)
            return
        }
        wantPlaying = true
        playing = true
        listener.onState(playing: true, reason: nil) // before feed(): a pause before a sentence reports after this
        feed()
    }

    /// Whether the engine's word ranges are reported (readAloud.words). Nothing else changes.
    func setWords(_ on: Bool) {
        wordsWanted = on
    }

    /// Adds sentences after the queue. `done` = no sentence follows in this stream.
    func speak(_ sentences: [ReadAloudSentence], done: Bool) {
        appendLocked(sentences)
        if done { streamDone = true }
        feed()
    }

    /// Resumes the queue at `rate`: the sentence that was cut off is spoken again from its start.
    func play(rate: Float) {
        self.rate = rate
        if !applyConfig() {
            pauseLocked(reason: nil)
            return
        }
        dropSpeech()
        wantPlaying = true
        playing = true
        listener.onState(playing: true, reason: nil)
        feed()
    }

    /// Pauses just before speaking sentence `id` of the current stream, then stays paused (the chapter sleep). nil cancels it.
    /// A sentence the engine already has is taken back: the speech stops, and the sentences before `id` are handed over again.
    func pauseBefore(_ id: Int?) {
        pauseBeforeId = id
        guard let id = id, wantPlaying else { return }
        if let idx = pending.firstIndex(where: { $0.sentence.id == id }), idx < handed {
            dropSpeech()
        }
        feed()
    }

    /// Stops the speech and keeps the queue. The sentence cut off is spoken again on `play`.
    func pause(reason: String?) {
        pauseLocked(reason: reason)
    }

    /// Stops the speech and clears the queue. No event: the core asked for it.
    func stop() {
        dropSpeech()
        pending.removeAll()
        streamDone = false
        wantPlaying = false
        playing = false
    }

    // MARK: - Engine callbacks

    func engineDidStart(_ utteranceId: String?) {
        guard let idx = lookup(utteranceId) else { return }
        listener.onSentenceStart(id: pending[idx].sentence.id, queued: pending.count)
    }

    func engineWillSpeakRange(_ utteranceId: String?, start: Int, end: Int) {
        // Off unless a screen wants the words: the engine's callback then costs nothing more than this check
        guard wordsWanted, let idx = lookup(utteranceId) else { return }
        listener.onWord(id: pending[idx].sentence.id, start: start, end: end)
    }

    func engineDidFinish(_ utteranceId: String?) {
        guard let idx = lookup(utteranceId) else { return }
        let finished = removeAt(idx)
        listener.onSentenceDone(id: finished.sentence.id, queued: pending.count)
        if pending.isEmpty && streamDone && wantPlaying {
            wantPlaying = false
            playing = false
            listener.onEnded()
        }
        // The engine may be idle now: the pause before the next sentence is decided here
        feed()
    }

    // MARK: - Internals

    /// Pause: no more speech in this generation, the queue is kept.
    private func pauseLocked(reason: String?) {
        wantPlaying = false
        playing = false
        dropSpeech()
        listener.onState(playing: false, reason: reason)
    }

    /// Ends the speech in the engine and makes its late callbacks stale.
    private func dropSpeech() {
        generation += 1
        engine.stop()
        handed = 0
    }

    private func appendLocked(_ list: [ReadAloudSentence]) {
        for sentence in list {
            seq += 1
            pending.append(Pending(seq: seq, sentence: sentence))
        }
    }

    /// Removes the entry at `idx` and keeps `handed` in step.
    private func removeAt(_ idx: Int) -> Pending {
        let removed = pending.remove(at: idx)
        if idx < handed { handed -= 1 }
        return removed
    }

    /// The pending index of a callback of the current generation, or nil (stale or unknown).
    private func lookup(_ utteranceId: String?) -> Int? {
        guard let parts = utteranceId?.split(separator: ":", omittingEmptySubsequences: false), parts.count == 2,
              Int(parts[0]) == generation, let s = Int(parts[1]) else { return nil }
        return pending.firstIndex { $0.seq == s }
    }

    /// False when the engine has no voice for the language.
    private func applyConfig() -> Bool {
        let missing = engine.configure(rate: rate, voiceId: voiceId, lang: lang)
        if missing { listener.onError(message: "No voice available for language \(lang ?? "null")") }
        return !missing
    }

    /// Hands the sentences not yet with the engine to it, while playing and the engine is ready. It stops before the sentence of
    /// `pauseBeforeId`; when the engine is idle and that sentence is next, it pauses instead.
    private func feed() {
        guard wantPlaying, engineReady else { return }
        if pauseHere() { return }
        while handed < pending.count && pending[handed].sentence.id != pauseBeforeId {
            let p = pending[handed]
            handed += 1
            engine.speak("\(generation):\(p.seq)", p.sentence.text)
        }
    }

    /// True when the pause before the next sentence applies now (it is taken, and the queue is paused).
    private func pauseHere() -> Bool {
        guard let target = pauseBeforeId else { return false }
        if handed != 0 || pending.isEmpty || pending[0].sentence.id != target { return false }
        pauseBeforeId = nil
        pauseLocked(reason: "sleep")
        return true
    }
}
