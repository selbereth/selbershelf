//
//  ReadAloudQueueTests.swift
//  AudiobookshelfUnitTests
//
//  The speech queue of the core-owned read-aloud (ReadAloudQueue.swift), against a fake engine. It mirrors the rules of
//  android/.../tts/ReadAloudQueueTests (the contract is the header of utils/core/modules/readAloud.js): what is queued, what the
//  events report, the pause before a sentence, stale callbacks after a restart, words only when wanted, the missing voice.
//

import XCTest
@testable import Audiobookshelf

private final class FakeReadAloudEngine: ReadAloudSpeechEngine {
    var spoken: [(id: String, text: String)] = []
    var stops = 0
    var missingVoice = false
    var lastRate: Float?

    func configure(rate: Float, voiceId: String?, lang: String?) -> Bool {
        lastRate = rate
        return missingVoice
    }

    func speak(_ utteranceId: String, _ text: String) {
        spoken.append((utteranceId, text))
    }

    func stop() {
        stops += 1
    }
}

private final class RecordingListener: ReadAloudQueueListener {
    enum Event: Equatable {
        case start(Int, Int)
        case done(Int, Int)
        case state(Bool, String?)
        case error(String)
        case ended
        case word(Int, Int, Int)
    }

    var events: [Event] = []

    func onSentenceStart(id: Int, queued: Int) { events.append(.start(id, queued)) }
    func onSentenceDone(id: Int, queued: Int) { events.append(.done(id, queued)) }
    func onState(playing: Bool, reason: String?) { events.append(.state(playing, reason)) }
    func onError(message: String) { events.append(.error(message)) }
    func onEnded() { events.append(.ended) }
    func onWord(id: Int, start: Int, end: Int) { events.append(.word(id, start, end)) }
}

final class ReadAloudQueueTests: XCTestCase {
    private var engine: FakeReadAloudEngine!
    private var listener: RecordingListener!
    private var queue: ReadAloudQueue!

    override func setUp() {
        super.setUp()
        engine = FakeReadAloudEngine()
        listener = RecordingListener()
        queue = ReadAloudQueue(engine: engine, listener: listener)
        queue.engineDidBecomeReady()
    }

    private func sentences(_ ids: [Int]) -> [ReadAloudSentence] {
        ids.map { ReadAloudSentence(id: $0, text: "s\($0)") }
    }

    private func restart(_ ids: [Int], startId: Int? = nil, done: Bool = false, lang: String? = nil, words: Bool = false) {
        queue.restart(rate: 1, voiceId: nil, lang: lang, sentences: sentences(ids), startId: startId, done: done, words: words)
    }

    /// The engine's utterance id of the n-th sentence handed over (the queue's "generation:seq")
    private func utterance(_ n: Int) -> String {
        engine.spoken[n].id
    }

    func testRestartSpeaksFromTheStartSentenceAndKeepsTheHistoryOutOfTheQueue() {
        restart([1, 2, 3, 4, 5], startId: 3)

        XCTAssertEqual(queue.historyCount, 2)
        XCTAssertEqual(queue.queuedCount, 3)
        XCTAssertEqual(engine.spoken.map { $0.text }, ["s3", "s4", "s5"])
        XCTAssertTrue(queue.playing)
        XCTAssertEqual(listener.events, [.state(true, nil)])
    }

    func testRestartWithoutAKnownStartSpeaksFromTheFirstSentence() {
        restart([1, 2], startId: 99)

        XCTAssertEqual(queue.historyCount, 0)
        XCTAssertEqual(engine.spoken.map { $0.text }, ["s1", "s2"])
    }

    func testStartAndDoneReportTheSentencesStillQueued() {
        restart([1, 2, 3])

        queue.engineDidStart(utterance(0))
        queue.engineDidFinish(utterance(0))
        queue.engineDidStart(utterance(1))
        queue.engineDidFinish(utterance(1))

        XCTAssertEqual(listener.events, [
            .state(true, nil),
            .start(1, 3),
            .done(1, 2),
            .start(2, 2),
            .done(2, 1)
        ])
        XCTAssertEqual(queue.queuedCount, 1)
    }

    func testEndedIsSentOnceWhenTheStreamWasDoneAndTheQueueRunsOut() {
        restart([1, 2], done: true)

        queue.engineDidFinish(utterance(0))
        queue.engineDidFinish(utterance(1))
        queue.engineDidFinish(utterance(1))

        XCTAssertEqual(listener.events.filter { $0 == .ended }.count, 1)
        XCTAssertFalse(queue.playing)
    }

    func testSpeakAppendsToTheStreamAndItsDoneEndsIt() {
        restart([1], done: false)
        queue.engineDidFinish(utterance(0))
        XCTAssertFalse(listener.events.contains(.ended))

        queue.speak(sentences([2]), done: true)
        XCTAssertEqual(engine.spoken.map { $0.text }, ["s1", "s2"])

        queue.engineDidFinish(utterance(1))
        XCTAssertEqual(listener.events.last, .ended)
    }

    func testCallbacksOfTheDroppedSpeechAreIgnoredAfterARestart() {
        restart([1, 2])
        let stale = utterance(0)

        restart([5])
        queue.engineDidFinish(stale)
        queue.engineDidStart(stale)

        XCTAssertFalse(listener.events.contains(.done(1, 1)))
        XCTAssertFalse(listener.events.contains(.start(1, 2)))
        XCTAssertEqual(queue.queuedCount, 1)
    }

    func testPauseBeforeStopsAtThatSentenceAndPausesWithReasonSleep() {
        restart([1, 2, 3])
        queue.pauseBefore(2)

        // The sentence before the pause is spoken again in the new generation, then the pause holds
        XCTAssertEqual(engine.spoken.last?.text, "s1")
        queue.engineDidFinish(utterance(3))

        XCTAssertEqual(listener.events, [
            .state(true, nil),
            .done(1, 2),
            .state(false, "sleep")
        ])
        XCTAssertFalse(queue.playing)
        XCTAssertEqual(queue.queuedCount, 2)
    }

    func testPauseBeforeNullCancelsThePause() {
        restart([1, 2, 3])
        queue.pauseBefore(2)
        queue.pauseBefore(nil)

        queue.engineDidFinish(utterance(3))

        XCTAssertTrue(queue.playing)
        XCTAssertFalse(listener.events.contains(.state(false, "sleep")))
    }

    func testRestartDropsAPauseBeforeASentence() {
        restart([1, 2, 3])
        queue.pauseBefore(2)
        restart([1, 2, 3])

        // The first sentence of the new restart finishes: no pause before the second one
        queue.engineDidFinish(utterance(engine.spoken.count - 3))
        XCTAssertTrue(queue.playing)
        XCTAssertFalse(listener.events.contains(.state(false, "sleep")))
    }

    func testPauseKeepsTheQueueAndPlayRespeaksTheSentenceCutOff() {
        restart([1, 2])
        queue.engineDidStart(utterance(0))

        queue.pause(reason: "focus")
        XCTAssertFalse(queue.playing)
        XCTAssertEqual(queue.queuedCount, 2)
        XCTAssertEqual(engine.stops, 2) // restart and pause each end the speech in the engine

        queue.play(rate: 1.5)
        XCTAssertEqual(engine.lastRate, 1.5)
        // Both sentences of the queue are handed over again; the one cut off comes first
        XCTAssertEqual(engine.spoken.suffix(2).map { $0.text }, ["s1", "s2"])
        XCTAssertEqual(listener.events, [
            .state(true, nil),
            .start(1, 2),
            .state(false, "focus"),
            .state(true, nil)
        ])
    }

    func testStopClearsTheQueueWithoutAnEvent() {
        restart([1, 2])
        let before = listener.events.count
        let old = utterance(0)

        queue.stop()
        queue.engineDidFinish(old)

        XCTAssertEqual(queue.queuedCount, 0)
        XCTAssertFalse(queue.playing)
        XCTAssertEqual(listener.events.count, before)
    }

    func testWordsAreReportedOnlyWhileWanted() {
        restart([1], words: false)
        queue.engineWillSpeakRange(utterance(0), start: 0, end: 2)
        XCTAssertFalse(listener.events.contains { if case .word = $0 { return true } else { return false } })

        queue.setWords(true)
        queue.engineWillSpeakRange(utterance(0), start: 3, end: 7)
        XCTAssertEqual(listener.events.last, .word(1, 3, 7))
    }

    func testAMissingVoiceReportsAnErrorAndPausesWithoutSpeaking() {
        engine.missingVoice = true

        restart([1], lang: "xx")

        XCTAssertTrue(engine.spoken.isEmpty)
        XCTAssertEqual(listener.events, [
            .error("No voice available for language xx"),
            .state(false, nil)
        ])
        XCTAssertFalse(queue.playing)
    }

    func testSpeakWhilePausedWaitsForPlay() {
        restart([1])
        queue.pause(reason: nil)

        queue.speak(sentences([2]), done: false)
        XCTAssertEqual(engine.spoken.map { $0.text }, ["s1"])

        queue.play(rate: 1)
        XCTAssertEqual(engine.spoken.map { $0.text }, ["s1", "s1", "s2"])
    }
}
