package com.audiobookshelf.app.tts

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The `tts/sentenceDone` event the core saves progress from: it names the finished sentence's cfi (TtsController.onDone) */
class TtsControllerDoneTest {
  @Test fun doneEventCarriesTheCfiOfTheFinishedSentence() {
    val fields = TtsController.sentenceDoneFields(7, "epubcfi(/6/8!/4/2)", 3)
    assertEquals(7, fields["id"])
    assertEquals("epubcfi(/6/8!/4/2)", fields["cfi"])
    assertEquals(3, fields["nextSpine"])
  }

  @Test fun noNextSentenceAndNoCfiAreNull() {
    val fields = TtsController.sentenceDoneFields(0, null, null)
    assertNull(fields["cfi"])
    assertNull(fields["nextSpine"])
  }
}
