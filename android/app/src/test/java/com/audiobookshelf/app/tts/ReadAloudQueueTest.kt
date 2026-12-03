package com.audiobookshelf.app.tts

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Records what the queue asks of the engine, and lets a test say what the engine reports back */
private class FakeSpeech : SpeechEngine {
  override var callbacks: SpeechCallbacks? = null
  val spoken = ArrayList<Pair<String, String>>() // utterance id, text
  val sessions = ArrayList<Int?>() // the audio session each sentence was given (the volume boost)
  var stops = 0
  var missingLanguage = false
  val configured = ArrayList<Float>()

  override fun speak(utteranceId: String, text: String, sessionId: Int?) {
    spoken.add(utteranceId to text)
    sessions.add(sessionId)
  }

  override fun stop() {
    stops++
  }

  override fun configure(rate: Float, pitch: Float, voiceId: String?, lang: String?): Boolean {
    configured.add(rate)
    return missingLanguage
  }

  override fun shutdown() {}
}

private class Recorder : ReadAloudQueue.Listener {
  val events = ArrayList<String>()
  override fun onSentenceStart(id: Int, queued: Int) { events.add("start $id $queued") }
  override fun onSentenceDone(id: Int, queued: Int) { events.add("done $id $queued") }
  override fun onState(playing: Boolean, reason: String?) { events.add("state $playing ${reason ?: "-"}") }
  override fun onError(message: String) { events.add("error") }
  override fun onEnded() { events.add("ended") }
  override fun onWord(id: Int, start: Int, end: Int) { events.add("word $id $start $end") }
}

class ReadAloudQueueTest {
  private val speech = FakeSpeech()
  private val recorder = Recorder()
  private val queue = ReadAloudQueue(speech, { null }, recorder).also {
    speech.callbacks = it
    it.engineReady()
  }

  private fun s(vararg ids: Int) = ids.map { ReadAloudSentence(it, "text $it") }

  /** The engine's id for the sentence [id] of the current generation: the test takes the last one the engine got for it */
  private fun utteranceOf(id: Int): String = speech.spoken.last { it.second == "text $id" }.first

  @Test fun restartSpeaksFromTheStartSentenceAndPlays() {
    queue.restart(1f, null, null, s(1, 2, 3), 2, false)
    assertEquals(listOf("text 2", "text 3"), speech.spoken.map { it.second })
    assertTrue(queue.playing)
    assertEquals(listOf("state true -"), recorder.events)
  }

  @Test fun sentenceStartAndDoneCarryTheQueuedCount() {
    queue.restart(1f, null, null, s(1, 2), null, false)
    speech.callbacks?.onStart(utteranceOf(1))
    speech.callbacks?.onDone(utteranceOf(1))
    speech.callbacks?.onStart(utteranceOf(2))
    speech.callbacks?.onDone(utteranceOf(2))
    assertEquals(
      listOf("state true -", "start 1 2", "done 1 1", "start 2 1", "done 2 0"),
      recorder.events
    )
  }

  @Test fun endedOnlyAfterTheLastSentenceOfAFinishedStream() {
    queue.restart(1f, null, null, s(1), null, false)
    speech.callbacks?.onDone(utteranceOf(1))
    assertFalse(recorder.events.contains("ended"))
    assertTrue(queue.playing)

    queue.speak(s(2), true)
    speech.callbacks?.onDone(utteranceOf(2))
    assertEquals("ended", recorder.events.last())
    assertFalse(queue.playing)
  }

  @Test fun sentencesSentWhilePausedWaitForPlay() {
    queue.restart(1f, null, null, s(1), null, false)
    queue.pause(null)
    val before = speech.spoken.size
    queue.speak(s(2), false)
    assertEquals(before, speech.spoken.size)
    queue.play(1.5f)
    // The sentence cut off is spoken again from its start, then the one that waited
    assertEquals(listOf("text 1", "text 2"), speech.spoken.takeLast(2).map { it.second })
    assertEquals(1.5f, speech.configured.last(), 0f)
  }

  @Test fun pauseDropsTheLateCallbacksOfTheCutOffSpeech() {
    queue.restart(1f, null, null, s(1, 2), null, false)
    val old = utteranceOf(1)
    queue.pause("focus")
    speech.callbacks?.onDone(old)
    assertEquals(2, queuedAfterPause())
    assertEquals("state false focus", recorder.events.last())
  }

  private fun queuedAfterPause() = queue.queuedCount

  @Test fun restartIgnoresTheOldQueue() {
    queue.restart(1f, null, null, s(1, 2), null, false)
    val old = utteranceOf(1)
    queue.restart(1f, null, null, s(5), null, true)
    speech.callbacks?.onDone(old) // stale: from before the restart
    assertEquals(1, queue.queuedCount)
    assertFalse(recorder.events.any { it == "done 1 1" || it == "done 1 0" })
  }

  @Test fun errorDropsTheSentenceAndPauses() {
    queue.restart(1f, null, null, s(1, 2), null, false)
    speech.callbacks?.onError(utteranceOf(1))
    assertFalse(queue.playing)
    assertEquals(1, queue.queuedCount)
    assertTrue(recorder.events.contains("error"))
    assertEquals("state false -", recorder.events[recorder.events.size - 2])
  }

  @Test fun stopClearsTheQueueWithoutAnEvent() {
    queue.restart(1f, null, null, s(1, 2), null, false)
    val before = recorder.events.size
    queue.stop()
    assertEquals(0, queue.queuedCount)
    assertEquals(before, recorder.events.size)
    assertFalse(queue.playing)
  }

  @Test fun aMissingVoiceIsAnErrorAndNothingIsSpoken() {
    speech.missingLanguage = true
    queue.restart(1f, null, "xx", s(1), null, false)
    assertFalse(queue.playing)
    assertTrue(speech.spoken.isEmpty())
    assertTrue(recorder.events.contains("error"))
  }

  @Test fun sentencesBeforeTheEngineIsReadyWaitForIt() {
    val late = FakeSpeech()
    val rec = Recorder()
    val q = ReadAloudQueue(late, { null }, rec).also { late.callbacks = it }
    q.restart(1f, null, null, s(1), null, false)
    assertTrue(late.spoken.isEmpty())
    q.engineReady()
    assertEquals(listOf("text 1"), late.spoken.map { it.second })
  }

  @Test fun restartKeepsTheSentencesBeforeTheStartAsHistoryAndDoesNotSpeakThem() {
    queue.restart(1f, null, null, s(1, 2, 3, 4), 3, false)
    assertEquals(listOf("text 3", "text 4"), speech.spoken.map { it.second })
    assertEquals(2, queue.historyCount)
    assertEquals(2, queue.queuedCount)
  }

  @Test fun pauseBeforeStopsBeforeTheSentenceAndReportsTheSleep() {
    queue.restart(1f, null, null, s(1, 2, 3, 4), null, false)
    queue.pauseBefore(3)
    // Sentences 1 and 2 are spoken again from the cut, 3 is not handed over
    assertEquals(listOf("text 1", "text 2", "text 3", "text 4", "text 1", "text 2"), speech.spoken.map { it.second })
    speech.callbacks?.onDone(utteranceOf(1))
    assertTrue(queue.playing)
    speech.callbacks?.onDone(utteranceOf(2))
    assertFalse(queue.playing)
    assertEquals("state false sleep", recorder.events.last())
    assertEquals(2, queue.queuedCount)
  }

  @Test fun pauseBeforeTheFirstSentencePausesAtOnce() {
    queue.restart(1f, null, null, s(1, 2), null, false)
    queue.pauseBefore(1)
    assertFalse(queue.playing)
    assertEquals("state false sleep", recorder.events.last())
    assertEquals(2, queue.queuedCount)
  }

  @Test fun playAfterThePauseBeforeSpeaksTheSentenceAndTheRest() {
    queue.restart(1f, null, null, s(1, 2), null, false)
    queue.pauseBefore(2)
    speech.callbacks?.onDone(utteranceOf(1))
    assertFalse(queue.playing)
    val before = speech.spoken.size
    queue.play(1f)
    // The pause was taken once: the sentence it waited for is spoken now
    assertEquals(listOf("text 2"), speech.spoken.drop(before).map { it.second })
    assertTrue(queue.playing)
  }

  @Test fun pauseBeforeNullCancelsIt() {
    queue.restart(1f, null, null, s(1, 2), null, false)
    queue.pauseBefore(2)
    queue.pauseBefore(null)
    speech.callbacks?.onDone(utteranceOf(1))
    assertTrue(queue.playing)
    assertEquals("text 2", speech.spoken.last().second)
    assertFalse(recorder.events.contains("state false sleep"))
  }

  @Test fun restartClearsAPauseBefore() {
    queue.restart(1f, null, null, s(1, 2), null, false)
    queue.pauseBefore(2)
    queue.restart(1f, null, null, s(1, 2), null, false)
    speech.callbacks?.onDone(utteranceOf(1))
    assertTrue(queue.playing)
    assertFalse(recorder.events.contains("state false sleep"))
  }

  @Test fun aNativeRateChangeReachesTheFollowingSentencesWithoutACutOrAnEvent() {
    queue.restart(1f, null, null, s(1, 2, 3), null, false)
    val before = recorder.events.size
    val spokenBefore = speech.spoken.size
    queue.setRate(2f)
    // Nothing is cut off or spoken again, and no event goes up
    assertEquals(spokenBefore, speech.spoken.size)
    assertEquals(before, recorder.events.size)
    assertEquals(2f, queue.currentRate, 0f)
    assertEquals(2f, speech.configured.last(), 0f)
    assertTrue(queue.playing)
    // A sentence queued later is spoken at the new speed (the engine is configured with it)
    queue.speak(s(4), false)
    assertEquals("text 4", speech.spoken.last().second)
  }

  @Test fun aNativeRateChangeWhilePausedIsKeptForThePlay() {
    queue.restart(1f, null, null, s(1, 2), null, false)
    queue.pause(null)
    queue.setRate(1.25f)
    assertEquals(1.25f, queue.currentRate, 0f)
    queue.play(queue.currentRate)
    assertEquals(1.25f, speech.configured.last(), 0f)
  }

  @Test fun aTransientFocusPauseKeepsTheFocusRequestAndAPermanentOneDoesNot() {
    assertTrue(readAloudKeepsFocus(playing = false, reason = READ_ALOUD_FOCUS_REASON))
    assertFalse(readAloudKeepsFocus(playing = false, reason = "focusLost"))
    assertFalse(readAloudKeepsFocus(playing = false, reason = null))
    assertFalse(readAloudKeepsFocus(playing = true, reason = READ_ALOUD_FOCUS_REASON))
  }

  /** A queue whose volume boost (the session its sentences are given, read by sessionFor) the test changes by hand */
  private inner class BoostedQueue(initial: Int?) {
    var session: Int? = initial
    val engine = FakeSpeech()
    val queue = ReadAloudQueue(engine, { session }, Recorder()).also {
      engine.callbacks = it
      it.engineReady()
    }
  }

  @Test fun aBoostTurnedOnWhileSpeakingSpeaksTheSentenceAgainInTheBoostSession() {
    val b = BoostedQueue(null)
    b.queue.restart(1f, null, null, s(1, 2), null, false)
    assertEquals(listOf(null, null), b.engine.sessions)
    b.session = 7
    b.queue.boostChanged()
    assertEquals(listOf("text 1", "text 2"), b.engine.spoken.takeLast(2).map { it.second })
    assertEquals(listOf(7, 7), b.engine.sessions.takeLast(2))
  }

  @Test fun aBoostTurnedOffSpeaksAgainInTheEnginesDefaultSession() {
    val b = BoostedQueue(7)
    b.queue.restart(1f, null, null, s(1), null, false)
    b.session = null
    b.queue.boostChanged()
    assertEquals(listOf(7, null), b.engine.sessions)
    assertEquals("text 1", b.engine.spoken.last().second)
  }

  @Test fun aBoostChangeInTheSameSessionKeepsTheSpeechAsItIs() {
    val b = BoostedQueue(7)
    b.queue.restart(1f, null, null, s(1, 2), null, false)
    val before = b.engine.spoken.size
    val stopsBefore = b.engine.stops
    b.session = 7 // a new gain in the same session: applied to the speech in it, nothing spoken again
    b.queue.boostChanged()
    assertEquals(before, b.engine.spoken.size)
    assertEquals(stopsBefore, b.engine.stops)
  }

  @Test fun aPausedQueueSpeaksNothingWhenTheBoostChanges() {
    val b = BoostedQueue(null)
    b.queue.restart(1f, null, null, s(1), null, false)
    b.queue.pause(null)
    val before = b.engine.spoken.size
    b.session = 7
    b.queue.boostChanged()
    assertEquals(before, b.engine.spoken.size)
  }

  @Test fun aWordOfTheSentenceSpokenIsReportedOnlyWhileWordsAreWanted() {
    queue.restart(1f, null, null, s(1, 2), null, false)
    speech.callbacks?.onStart(utteranceOf(1))
    speech.callbacks?.onRangeStart(utteranceOf(1), 5, 9)
    assertEquals(listOf("start 1 2"), recorder.events.filter { it.startsWith("start") || it.startsWith("word") })
    queue.setWords(true)
    speech.callbacks?.onRangeStart(utteranceOf(1), 5, 9)
    assertEquals("word 1 5 9", recorder.events.last())
  }

  @Test fun aRestartSetsWhetherWordsAreReported() {
    queue.restart(1f, null, null, s(1, 2), null, false, words = true)
    speech.callbacks?.onRangeStart(utteranceOf(1), 0, 4)
    assertEquals("word 1 0 4", recorder.events.last())
    queue.restart(1f, null, null, s(3, 4), null, false, words = false)
    val before = recorder.events.size
    speech.callbacks?.onRangeStart(utteranceOf(3), 0, 4)
    assertEquals(before, recorder.events.size)
  }

  @Test fun aWordOfADroppedUtteranceOrAnUnknownOneIsNotReported() {
    queue.setWords(true)
    queue.restart(1f, null, null, s(1, 2), null, false)
    val old = utteranceOf(1)
    queue.restart(1f, null, null, s(3, 4), null, false)
    val before = recorder.events.size
    speech.callbacks?.onRangeStart(old, 0, 4)
    speech.callbacks?.onRangeStart("9:9", 0, 4)
    speech.callbacks?.onRangeStart(null, 0, 4)
    assertEquals(before, recorder.events.size)
  }

  @Test fun aWordDoesNotChangeTheQueue() {
    queue.setWords(true)
    queue.restart(1f, null, null, s(1, 2, 3), null, false)
    val queued = queue.queuedCount
    val spoken = speech.spoken.size
    speech.callbacks?.onRangeStart(utteranceOf(1), 0, 4)
    assertEquals(queued, queue.queuedCount)
    assertEquals(spoken, speech.spoken.size)
    assertTrue(queue.playing)
  }
}
