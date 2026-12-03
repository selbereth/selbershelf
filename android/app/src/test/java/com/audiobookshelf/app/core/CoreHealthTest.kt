package com.audiobookshelf.app.core

import com.audiobookshelf.app.core.CoreHealth.Episode
import com.audiobookshelf.app.core.CoreHealth.Problem
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The core health rule (CoreHealth): saver switch and playback gates, first-start grace, back-off, episodes */
class CoreHealthTest {
  private val grace = CoreHealth.FIRST_START_GRACE_MS
  private val t = CoreHealth.TIMEOUT_MS

  private fun notReady(sinceStart: Long, failures: Int = 0) =
    CoreHealth.decide(saverSwitchOn = true, active = true, ready = false, saverAcked = false, sinceStartMs = sinceStart, sinceReadyMs = 0, failures = failures)

  private fun readyNoAck(sinceReady: Long, failures: Int = 0) =
    CoreHealth.decide(saverSwitchOn = true, active = true, ready = true, saverAcked = false, sinceStartMs = sinceReady + 1000, sinceReadyMs = sinceReady, failures = failures)

  @Test fun waitDoublesPerFailureAndIsCapped() {
    assertEquals(20_000L, CoreHealth.waitMs(0))
    assertEquals(40_000L, CoreHealth.waitMs(1))
    assertEquals(80_000L, CoreHealth.waitMs(2))
    assertEquals(320_000L, CoreHealth.waitMs(4))
    assertEquals(600_000L, CoreHealth.waitMs(5)) // 640 s capped at 10 min
    assertEquals(600_000L, CoreHealth.waitMs(50))
    assertEquals(600_000L, CoreHealth.waitMs(Int.MAX_VALUE))
  }

  @Test fun nothingIsReportedWhileTheSaverSwitchIsOff() {
    assertEquals(Problem.NONE, CoreHealth.decide(false, true, false, false, grace * 10, grace * 10, 0))
    assertEquals(Problem.NONE, CoreHealth.decide(false, true, true, false, grace * 10, grace * 10, 0))
  }

  @Test fun nothingIsReportedWhenNothingPlays() {
    assertEquals(Problem.NONE, CoreHealth.decide(true, false, false, false, grace * 10, grace * 10, 0))
    assertEquals(Problem.NONE, CoreHealth.decide(true, false, true, false, grace * 10, grace * 10, 0))
  }

  @Test fun aPageIsNeverRestartedInItsFirstStartGrace() {
    assertEquals(Problem.NONE, notReady(grace - 1))
    assertEquals(Problem.NOT_READY, notReady(grace))
  }

  @Test fun aSlowStartOfSixtySecondsIsNotKilled() {
    // a 45 s migration, then READY and the ack: no problem at any point
    assertEquals(Problem.NONE, notReady(45_000))
    assertEquals(Problem.NONE, CoreHealth.decide(true, true, true, true, 50_000, 5_000, 0))
  }

  @Test fun backOffAlsoAppliesToANotReadyPageAfterFailures() {
    // after 2 restarts the wait is 80 s, longer than the grace
    assertEquals(Problem.NONE, notReady(grace, failures = 2))
    assertEquals(Problem.NONE, notReady(80_000 - 1, failures = 2))
    assertEquals(Problem.NOT_READY, notReady(80_000, failures = 2))
  }

  @Test fun noAcknowledgementAfterReadyWaitsTwentySecondsThenDoubles() {
    assertEquals(Problem.NONE, readyNoAck(t - 1))
    assertEquals(Problem.SAVER_NOT_ACTIVE, readyNoAck(t))
    assertEquals(Problem.NONE, readyNoAck(2 * t - 1, failures = 1))
    assertEquals(Problem.SAVER_NOT_ACTIVE, readyNoAck(2 * t, failures = 1))
    assertEquals(Problem.NONE, readyNoAck(600_000 - 1, failures = 5))
    assertEquals(Problem.SAVER_NOT_ACTIVE, readyNoAck(600_000, failures = 5))
  }

  @Test fun aHealthyCoreIsNotReported() {
    assertEquals(Problem.NONE, CoreHealth.decide(true, true, true, true, t * 100, t * 100, 3))
  }

  @Test fun oneAlertPerFailureEpisode() {
    var e = Episode()
    assertTrue(CoreHealth.shouldAlert(e))
    e = CoreHealth.onRestart(e) // the first restart: alert
    assertFalse(CoreHealth.shouldAlert(e))
    e = CoreHealth.onRestart(e) // a restart in the same episode: no new alert, but the back-off grows
    assertFalse(CoreHealth.shouldAlert(e))
    assertEquals(2, e.failures)
    e = CoreHealth.onAcked() // the saver acknowledged: the episode is over
    assertEquals(Episode(), e)
    assertTrue(CoreHealth.shouldAlert(e)) // the next episode alerts again
  }
}
