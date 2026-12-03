package com.audiobookshelf.app.pebble

import com.audiobookshelf.app.core.CoreSwitch
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Which side runs the watch's logic and which primitives are refused while read-aloud is the core's (coreRead on) */
class PebbleRoutingTest {
  @Test fun theWatchLogicRunsInTheCoreWithEitherSwitch() {
    assertTrue(CoreSwitch.pebbleRunsInCore(corePebble = true, coreRead = false))
    assertTrue("coreRead alone moves the watch to the core, so no hidden page answers the read-aloud", CoreSwitch.pebbleRunsInCore(corePebble = false, coreRead = true))
    assertFalse(CoreSwitch.pebbleRunsInCore(corePebble = false, coreRead = false))
  }

  @Test fun theReadAloudPrimitivesAreRefusedOnlyWithCoreRead() {
    assertTrue(PebblePrimitives.refusedWhileCoreRead("tts.state", coreRead = true))
    assertTrue(PebblePrimitives.refusedWhileCoreRead("tts.startNew", coreRead = true))
    assertFalse(PebblePrimitives.refusedWhileCoreRead("tts.state", coreRead = false))
    assertFalse(PebblePrimitives.refusedWhileCoreRead("audio.playPause", coreRead = true))
    assertFalse(PebblePrimitives.refusedWhileCoreRead("local.ebookProgress", coreRead = true))
  }
}
