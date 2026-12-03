package com.audiobookshelf.app.core

/**
 * The health rule of the core (CoreHost checks it every [CHECK_MS]). With the saver switch on, the core owns the progress
 * saves: while playback or read-aloud runs, a core that is not ready, or whose saver never said it is active, saves nothing.
 * Facts in, one decision out; CoreHost only restarts the page and says so. Pure, so it is unit tested.
 *
 * Timing:
 *  - a page that is not ready gets [FIRST_START_GRACE_MS] from its start before any restart (a database migration can take that long);
 *  - a page that is ready but whose saver has not acknowledged waits [TIMEOUT_MS] from READY, doubled for each restart since the
 *    last acknowledgement ([waitMs]: 20 s, 40 s, 80 s ... capped at [MAX_WAIT_MS]);
 *  - one alert per failure episode: an episode starts at the first restart and ends with the next acknowledgement ([Episode]).
 */
object CoreHealth {
  const val CHECK_MS = 5_000L
  const val FIRST_START_GRACE_MS = 60_000L
  const val TIMEOUT_MS = 20_000L
  const val MAX_WAIT_MS = 600_000L

  enum class Problem { NONE, NOT_READY, SAVER_NOT_ACTIVE }

  /** The restarts since the last acknowledgement, and whether the alert for this episode was shown */
  data class Episode(val failures: Int = 0, val alerted: Boolean = false)

  /** The wait for a page without acknowledgement after [failures] restarts: TIMEOUT_MS doubled per failure, capped */
  fun waitMs(failures: Int): Long = minOf(TIMEOUT_MS * (1L shl failures.coerceIn(0, 10)), MAX_WAIT_MS)

  /**
   * [sinceStartMs]: time since the page started. [sinceReadyMs]: time since it became ready (used only when ready).
   * A page that is not ready is never restarted before [FIRST_START_GRACE_MS], and not before the back-off wait either.
   */
  fun decide(
    saverSwitchOn: Boolean,
    active: Boolean,
    ready: Boolean,
    saverAcked: Boolean,
    sinceStartMs: Long,
    sinceReadyMs: Long,
    failures: Int
  ): Problem = when {
    !saverSwitchOn || !active -> Problem.NONE
    !ready -> if (sinceStartMs >= maxOf(FIRST_START_GRACE_MS, waitMs(failures))) Problem.NOT_READY else Problem.NONE
    !saverAcked -> if (sinceReadyMs >= waitMs(failures)) Problem.SAVER_NOT_ACTIVE else Problem.NONE
    else -> Problem.NONE
  }

  /** The episode after a restart: one more failure, and the alert is due unless it was shown already */
  fun onRestart(e: Episode): Episode = e.copy(failures = e.failures + 1, alerted = true)

  /** True when this restart starts an episode that has no alert yet */
  fun shouldAlert(e: Episode): Boolean = !e.alerted

  /** The saver acknowledged: the episode is over */
  fun onAcked(): Episode = Episode()
}
