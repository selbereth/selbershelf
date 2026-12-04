package com.audiobookshelf.app.debug

/**
 * Pure rules for the UI web view's console lines on their way to logcat (ConsoleForwarder). No Android imports, so these run as
 * JVM unit tests (android/app/src/test).
 */
object ConsoleLogRules {
  /** The most of a console message that goes to logcat (after redaction). logcat itself keeps about 4 KB a line. */
  const val MAX_LINE_CHARS = DebugLogRules.MAX_LINE_CHARS

  /** Messages waiting for the background thread. A flood beyond this is dropped (the forwarder never blocks the caller). */
  const val QUEUE_CAPACITY = 256

  /** The messages Capacitor's console handler skips (BridgeWebChromeClient.isValidMsg), and null-like ones */
  fun isLogged(message: String): Boolean =
    !(message.contains("%cresult %c") ||
      message.contains("%cnative %c") ||
      message.equals("[object Object]", ignoreCase = true) ||
      message.equals("console.groupEnd", ignoreCase = true))

  /** The text of a console message as Capacitor writes it: "File: <source> - Line <n> - Msg: <message>" */
  fun text(message: String, source: String, line: Int): String = "File: $source - Line $line - Msg: $message"

  /**
   * The line for logcat: the whole text is redacted first (a token is recognised only whole), then cut to the bound.
   * [redact] is the Capacitor redactor (com.getcapacitor.LogRedactor.redact) in the app, a lambda in the tests.
   */
  fun forLogcat(text: String, redact: (String) -> String): String = DebugLogRules.bounded(redact(text))
}
