package com.audiobookshelf.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SafeAreaInsetScriptTest {
  private val js = SafeAreaInsetScript.build(left = 1, top = 2, right = 3, bottom = 4)

  @Test fun setsAllFourVariablesWithTheGivenInsets() {
    assertTrue(js.contains("root.style.setProperty('--safe-area-inset-top', '2px');"))
    assertTrue(js.contains("root.style.setProperty('--safe-area-inset-bottom', '4px');"))
    assertTrue(js.contains("root.style.setProperty('--safe-area-inset-left', '1px');"))
    assertTrue(js.contains("root.style.setProperty('--safe-area-inset-right', '3px');"))
  }

  @Test fun guardsAgainstMissingDocumentElement() {
    assertTrue(js.contains("if (!root)"))
    assertTrue(js.contains("DOMContentLoaded"))
    // The unguarded form must not be used: every style access goes through the checked root.
    assertFalse(js.contains("document.documentElement.style"))
  }

  @Test fun zeroInsetsProduceZeroPixels() {
    val zero = SafeAreaInsetScript.build(0, 0, 0, 0)
    assertEquals(4, Regex("'0px'").findAll(zero).count())
  }
}
