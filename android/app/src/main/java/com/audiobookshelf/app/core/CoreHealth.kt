package com.audiobookshelf.app.core

/**
 * The health rule of the core (CoreHost checks it every [CHECK_MS]). With the saver switch on, the core owns the progress
 * saves: while playback or read-aloud runs, a core that is not ready, or whose saver never said it is active, saves nothing.
 * Facts in, one decision out; CoreHost only restarts the page and says so. Pure, so it is unit tested.
 */
object CoreHealth {
  const val CHECK_MS = 5_000L
  const val TIMEOUT_MS = 20_000L

  enum class Problem { NONE, NOT_READY, SAVER_NOT_ACTIVE }

  /**
   * [sinceMs] is the time since the page started (while not ready) or since it became ready (while ready and the saver has not
   * said it is active). A problem is only reported after [TIMEOUT_MS].
   */
  fun decide(saverSwitchOn: Boolean, active: Boolean, ready: Boolean, saverAcked: Boolean, sinceMs: Long): Problem = when {
    !saverSwitchOn || !active -> Problem.NONE
    !ready -> if (sinceMs >= TIMEOUT_MS) Problem.NOT_READY else Problem.NONE
    !saverAcked -> if (sinceMs >= TIMEOUT_MS) Problem.SAVER_NOT_ACTIVE else Problem.NONE
    else -> Problem.NONE
  }
}
