package com.audiobookshelf.app.tts

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Read aloud plays in its own audio session only while the volume boost is on (ReadAloudPrefs.usesBoostSession, SpeechBoost) */
class TtsSpeechSessionTest {
  @Test fun noBoostKeepsTheEnginesDefaultSession() {
    assertFalse(ReadAloudPrefs.usesBoostSession(0))
    assertFalse(ReadAloudPrefs.usesBoostSession(-3))
  }

  @Test fun anyBoostUsesTheSpeechSession() {
    assertTrue(ReadAloudPrefs.usesBoostSession(1))
    assertTrue(ReadAloudPrefs.usesBoostSession(40))
  }
}
