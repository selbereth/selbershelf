package com.audiobookshelf.app.debug

import com.getcapacitor.LogRedactor
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The UI web view's console on the way to logcat (ConsoleForwarder). Tokens must never reach logcat, whatever the size of the message. */
class ConsoleLogRulesTest {
  private fun logcat(message: String) = ConsoleLogRules.forLogcat(ConsoleLogRules.text(message, "http://localhost/x.js", 1)) { LogRedactor.redact(it) }

  @Test fun filtersTheMessagesCapacitorSkips() {
    assertFalse(ConsoleLogRules.isLogged("%cresult %c"))
    assertFalse(ConsoleLogRules.isLogged("%cnative %c ok"))
    assertFalse(ConsoleLogRules.isLogged("[object Object]"))
    assertFalse(ConsoleLogRules.isLogged("console.groupEnd"))
    assertTrue(ConsoleLogRules.isLogged("[core] event readAloudWord"))
  }

  @Test fun textIsTheCapacitorFormat() {
    assertEquals("File: http://localhost/a.js - Line 3 - Msg: hi", ConsoleLogRules.text("hi", "http://localhost/a.js", 3))
  }

  @Test fun aSmallMessageIsUnchanged() {
    assertEquals("File: http://localhost/x.js - Line 1 - Msg: [core] event readAloudWord", logcat("[core] event readAloudWord"))
  }

  @Test fun aTokenInALongDeviceRecordNeverReachesLogcat() {
    val padding = "x".repeat(40_000)
    val message = "[core] event deviceChanged {\"serverConnectionConfigs\":[{\"id\":\"c1\",\"token\":\"eyJhbGciOiJIUzI1NiJ9.payload-secret\"}],\"pad\":\"$padding\"}"
    val out = logcat(message)
    assertFalse(out.contains("payload-secret"))
    assertFalse(out.contains("eyJ"))
    assertTrue(out.contains("<redacted>"))
  }

  @Test fun aLongQuotedSecretValueDoesNotOverflowTheStackAndIsRedacted() {
    val out = logcat("{\"accessToken\":\"" + "s".repeat(50_000) + "\"}")
    assertFalse(out.contains("sss"))
    assertTrue(out.contains("\"accessToken\":\"<redacted>\""))
  }

  @Test fun aLongJwtChainDoesNotOverflowTheStackAndIsRedacted() {
    val out = logcat("bearer-less jwt eyJ" + "a.".repeat(100_000))
    assertFalse(out.contains("eyJ"))
  }

  @Test fun aHugeMessageIsCutToTheLineBound() {
    val out = logcat("word ".repeat(20_000))
    assertTrue(out.length <= ConsoleLogRules.MAX_LINE_CHARS + 64)
    assertTrue(out.contains("more chars"))
  }
}
