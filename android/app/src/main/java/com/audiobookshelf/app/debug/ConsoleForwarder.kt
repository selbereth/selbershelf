package com.audiobookshelf.app.debug

import android.util.Log
import android.webkit.ConsoleMessage
import com.getcapacitor.LogRedactor
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/**
 * The console of the UI web view, off the main thread. Capacitor's own console handler writes each message to logcat on the thread
 * that draws the screen (redaction included), so a burst of console lines (read-aloud events) blocked the input dispatch (an ANR).
 * Here the message is copied and handed to one background thread, which redacts it, bounds it and writes it. The queue is bounded:
 * when it is full the newest messages are dropped, the caller never waits.
 */
object ConsoleForwarder {
  private const val TAG = "Capacitor/Console"

  private val executor = ThreadPoolExecutor(
    1, 1, 0L, TimeUnit.MILLISECONDS,
    ArrayBlockingQueue<Runnable>(ConsoleLogRules.QUEUE_CAPACITY),
    { r -> Thread(r, "ConsoleLog").apply { isDaemon = true } },
    ThreadPoolExecutor.DiscardPolicy()
  )

  /** Called on the main thread by the web view. Returns at once. */
  fun forward(m: ConsoleMessage) {
    val message = m.message() ?: return
    if (!ConsoleLogRules.isLogged(message)) return
    val source = m.sourceId() ?: ""
    val line = m.lineNumber()
    val level = m.messageLevel()
    executor.execute {
      val out = ConsoleLogRules.forLogcat(ConsoleLogRules.text(message, source, line)) { LogRedactor.redact(it) }
      when (level) {
        ConsoleMessage.MessageLevel.ERROR -> Log.e(TAG, out)
        ConsoleMessage.MessageLevel.WARNING -> Log.w(TAG, out)
        ConsoleMessage.MessageLevel.TIP -> Log.d(TAG, out)
        else -> Log.i(TAG, out)
      }
      DebugLog.console(message, source, line)
    }
  }
}
