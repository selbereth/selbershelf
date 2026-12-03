package com.audiobookshelf.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The switch defaults and the one-time drop of values stored before the defaults changed (CoreSwitch.resolve / staleKeys) */
class CoreSwitchTest {
  private val on = listOf("coreSaver", "coreSleep", "coreUi", "corePebble", "coreDownload", "corePlayer", "coreTts")

  @Test fun freshInstallTakesTheDefaults() {
    val v = CoreSwitch.resolve(emptyMap<String, Any>())
    on.forEach { assertTrue("$it is on by default", v.getValue(it)) }
    assertFalse("coreCast stays off by default", v.getValue("coreCast"))
    assertFalse("coreRead stays off by default", v.getValue("coreRead"))
    assertEquals(9, v.size)
  }

  @Test fun valuesFromTheDefaultOffEraAreDropped() {
    // The Pixel after the 2026-11 tests: some switches left on, some written off, no marker
    val stored = mapOf("coreSaver" to true, "corePebble" to false, "coreDownload" to false, "coreCast" to true)
    assertEquals(setOf("coreSaver", "corePebble", "coreDownload", "coreCast"), CoreSwitch.staleKeys(stored))
    val v = CoreSwitch.resolve(stored)
    assertTrue(v.getValue("corePebble"))
    assertTrue(v.getValue("coreDownload"))
    assertFalse("a test-era coreCast on does not survive", v.getValue("coreCast"))
  }

  @Test fun aChoiceMadeUnderTheNewDefaultsIsKept() {
    val stored = mapOf(CoreSwitch.DEFAULTS_VERSION_KEY to CoreSwitch.DEFAULTS_VERSION, "corePlayer" to false, "coreCast" to true)
    assertTrue(CoreSwitch.staleKeys(stored).isEmpty())
    val v = CoreSwitch.resolve(stored)
    assertFalse("the off override is kept", v.getValue("corePlayer"))
    assertTrue("an explicit on is kept", v.getValue("coreCast"))
    assertTrue(v.getValue("coreSaver"))
  }

  @Test fun aNonBooleanValueFallsBackToTheDefault() {
    val v = CoreSwitch.resolve(mapOf(CoreSwitch.DEFAULTS_VERSION_KEY to 1, "coreSleep" to "yes"))
    assertTrue(v.getValue("coreSleep"))
  }
}
