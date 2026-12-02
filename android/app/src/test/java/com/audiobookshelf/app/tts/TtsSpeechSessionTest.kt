package com.audiobookshelf.app.tts

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Read aloud plays in its own audio session only while the volume boost is on (TtsController.speechSessionId) */
class TtsSpeechSessionTest {
  @Test fun noBoostKeepsTheEnginesDefaultSession() {
    assertFalse(TtsController.usesBoostSession(0))
    assertFalse(TtsController.usesBoostSession(-3))
  }

  @Test fun anyBoostUsesTheSpeechSession() {
    assertTrue(TtsController.usesBoostSession(1))
    assertTrue(TtsController.usesBoostSession(40))
  }
}
