package com.audiobookshelf.app.tts

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Records what the queue asks of the engine, and lets a test say what the engine reports back */
private class FakeSpeech : SpeechEngine {
  override var callbacks: SpeechCallbacks? = null
  val spoken = ArrayList<Pair<String, String>>() // utterance id, text
  var stops = 0
  var missingLanguage = false
  val configured = ArrayList<Float>()

  override fun speak(utteranceId: String, text: String, sessionId: Int?) {
    spoken.add(utteranceId to text)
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
}
