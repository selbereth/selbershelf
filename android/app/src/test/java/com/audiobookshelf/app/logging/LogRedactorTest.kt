package com.audiobookshelf.app.logging

import com.getcapacitor.LogRedactor
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Tests the redactor that is patched into @capacitor/android (patches/@capacitor+android+7.2.0.patch). */
class LogRedactorTest {
  private val jwt = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ4In0.c2lnbmF0dXJl"

  @Test fun redactsAuthorizationHeaderInPluginPayload() {
    val line = """methodData: {"method":"GET","headers":{"Authorization":"Bearer $jwt"},"url":"https:\/\/x\/api"}"""
    assertEquals(
      """methodData: {"method":"GET","headers":{"Authorization":"<redacted>"},"url":"https:\/\/x\/api"}""",
      LogRedactor.redact(line)
    )
  }

  @Test fun redactsTokenFieldInConnectionConfig() {
    val line = """methodData: {"method":"db.setCurrentServerConnectionConfig","args":{"id":"aHR0cHM6","username":"u","token":"$jwt"}}"""
    assertEquals(
      """methodData: {"method":"db.setCurrentServerConnectionConfig","args":{"id":"aHR0cHM6","username":"u","token":"<redacted>"}}""",
      LogRedactor.redact(line)
    )
  }

  @Test fun redactsRefreshAndAccessTokenFields() {
    assertEquals("""{"accessToken":"<redacted>","user":"x"}""", LogRedactor.redact("""{"accessToken":"abc123","user":"x"}"""))
    assertEquals("""{"refreshToken": "<redacted>"}""", LogRedactor.redact("""{"refreshToken": "r-1"}"""))
    assertEquals("""{"refresh_token":"<redacted>"}""", LogRedactor.redact("""{"refresh_token":"r-2"}"""))
    assertEquals("""{"password":"<redacted>"}""", LogRedactor.redact("""{"password":"hunter2"}"""))
    assertEquals("""{"api_key": "<redacted>"}""", LogRedactor.redact("""{"api_key": "k1"}"""))
  }

  @Test fun redactsBareJwtUnderAnyKey() {
    assertEquals("got <redacted> ok", LogRedactor.redact("got $jwt ok"))
    assertEquals("""{"jwt":"<redacted>"}""", LogRedactor.redact("""{"jwt":"$jwt"}"""))
  }

  @Test fun redactsBearerInPlainText() {
    assertEquals("request Bearer <redacted> ok", LogRedactor.redact("request Bearer abc.def ok"))
    assertEquals("Authorization: <redacted>", LogRedactor.redact("Authorization: Bearer eyJhbGci.abc-DEF_1"))
  }

  @Test fun redactsQueryStringsAndCookies() {
    assertEquals("GET /api/items?token=<redacted>&limit=2", LogRedactor.redact("GET /api/items?token=abc.def&limit=2"))
    assertEquals("login password=<redacted> ok", LogRedactor.redact("login password=hunter2 ok"))
    assertEquals("Cookie: <redacted>", LogRedactor.redact("Cookie: session=abc; other=1"))
    assertEquals("Set-Cookie: <redacted>", LogRedactor.redact("Set-Cookie: sid=9; Path=/"))
  }

  @Test fun leavesOrdinaryPluginLinesAlone() {
    val line = """callback: 1, pluginId: AbsCore, methodName: call, methodData: {"method":"db.getAll","args":{"id":"aHR0cHM6Ly9hYnM","timeoutMs":5000}}"""
    assertEquals(line, LogRedactor.redact(line))
    val console = "File: http://localhost/_nuxt/abc.js - Line 1 - Msg: [core] ping ok (book The Hobbit)"
    assertEquals(console, LogRedactor.redact(console))
  }

  @Test fun nullAndEmptyPassThrough() {
    assertNull(LogRedactor.redact(null))
    assertEquals("", LogRedactor.redact(""))
  }
}
