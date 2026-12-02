package com.audiobookshelf.app.core

import com.audiobookshelf.app.core.CoreHealth.Problem
import org.junit.Assert.assertEquals
import org.junit.Test

/** The core health rule (CoreHealth.decide): only with the saver on and playback or read-aloud active, after the timeout */
class CoreHealthTest {
  private val t = CoreHealth.TIMEOUT_MS

  @Test fun nothingIsReportedWhileTheSaverSwitchIsOff() {
    assertEquals(Problem.NONE, CoreHealth.decide(saverSwitchOn = false, active = true, ready = false, saverAcked = false, sinceMs = t * 10))
  }

  @Test fun nothingIsReportedWhenNothingPlays() {
    assertEquals(Problem.NONE, CoreHealth.decide(saverSwitchOn = true, active = false, ready = false, saverAcked = false, sinceMs = t * 10))
  }

  @Test fun notReadyAfterTheTimeoutIsAProblem() {
    assertEquals(Problem.NONE, CoreHealth.decide(true, true, ready = false, saverAcked = false, sinceMs = t - 1))
    assertEquals(Problem.NOT_READY, CoreHealth.decide(true, true, ready = false, saverAcked = false, sinceMs = t))
  }

  @Test fun noSaverAcknowledgementAfterReadyIsAProblem() {
    assertEquals(Problem.NONE, CoreHealth.decide(true, true, ready = true, saverAcked = false, sinceMs = t - 1))
    assertEquals(Problem.SAVER_NOT_ACTIVE, CoreHealth.decide(true, true, ready = true, saverAcked = false, sinceMs = t))
  }

  @Test fun aHealthyCoreIsNotReported() {
    assertEquals(Problem.NONE, CoreHealth.decide(true, true, ready = true, saverAcked = true, sinceMs = t * 100))
  }
}
