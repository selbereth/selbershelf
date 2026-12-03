package com.audiobookshelf.app.core

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.audiobookshelf.app.data.Book
import com.audiobookshelf.app.data.AudioTrack
import com.audiobookshelf.app.data.BookChapter
import com.audiobookshelf.app.data.BookMetadata
import com.audiobookshelf.app.data.EBookFile
import com.audiobookshelf.app.data.FileMetadata
import com.audiobookshelf.app.data.LocalFile
import com.audiobookshelf.app.data.LocalLibraryItem
import com.audiobookshelf.app.managers.DbManager
import com.audiobookshelf.app.device.DeviceManager
import org.json.JSONObject
import java.io.File

/**
 * Debug builds only (Phase 0 spike):
 *   adb shell am broadcast -n com.selbereth.audiobookshelf.debug/com.audiobookshelf.app.core.CoreDebugReceiver --es action start [--es mode asset|file]
 * actions: start, stop, timers (--ei sleepMs --ei durationMs), ticks (--ei seconds), cors (--es url http://server), crash is done with adb kill.
 */
class CoreDebugReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val app = context.applicationContext
    when (intent.getStringExtra("action")) {
      "start" -> CoreHost.start(app)
      // Phase 4b-3 switch: which path saves progress. Applies at the next start of the app (force-stop, then start it)
      "coreSaver" -> {
        CoreSwitch.write(app, intent.getBooleanExtra("on", false))
        Log.i("CoreDebug", "coreSaver written on=${intent.getBooleanExtra("on", false)}: restart the app process for it to apply")
      }
      // Phase 5 switch: the core's sleep timer. Applies at the next start of the app, like coreSaver
      "coreSleep" -> {
        CoreSwitch.writeSleep(app, intent.getBooleanExtra("on", false))
        Log.i("CoreDebug", "coreSleep written on=${intent.getBooleanExtra("on", false)}: restart the app process for it to apply")
      }
      // Phase 6 switch: the UI mirrors the device data from the core. Applies at the next start of the app, like the others
      "coreUi" -> {
        CoreSwitch.writeUi(app, intent.getBooleanExtra("on", false))
        Log.i("CoreDebug", "coreUi written on=${intent.getBooleanExtra("on", false)}: restart the app process for it to apply")
      }
      // Phase 7 switch: the Pebble watch logic runs in the core. Applies at the next start of the app, like the others
      "corePebble" -> {
        CoreSwitch.writePebble(app, intent.getBooleanExtra("on", false))
        Log.i("CoreDebug", "corePebble written on=${intent.getBooleanExtra("on", false)}: restart the app process for it to apply")
      }
      // Phase 8 switch: the core decides download steps, retry counts and free space. Applies at the next start of the app
      "coreDownload" -> {
        CoreSwitch.writeDownload(app, intent.getBooleanExtra("on", false))
        Log.i("CoreDebug", "coreDownload written on=${intent.getBooleanExtra("on", false)}: restart the app process for it to apply")
      }
      // Phase 10 (slice C1) switch: the core decides the Cast player switch and the Cast volume. Applies at the next start of the app
      "coreCast" -> {
        CoreSwitch.writeCast(app, intent.getBooleanExtra("on", false))
        Log.i("CoreDebug", "coreCast written on=${intent.getBooleanExtra("on", false)}: restart the app process for it to apply")
      }
      // Phase 10 switch: the core decides the read-aloud's sleep timer. Applies at the next start of the app, like the others
      "coreTts" -> {
        CoreSwitch.writeTts(app, intent.getBooleanExtra("on", false))
        Log.i("CoreDebug", "coreTts written on=${intent.getBooleanExtra("on", false)}: restart the app process for it to apply")
      }
      // Read-aloud switch: the core owns the speech queue (readAloud connector). Applies at the next start of the app, like the others
      "coreRead" -> {
        CoreSwitch.writeRead(app, intent.getBooleanExtra("on", false))
        Log.i("CoreDebug", "coreRead written on=${intent.getBooleanExtra("on", false)}: restart the app process for it to apply")
      }
      // Phase 9 switch: the core decides the auto-rewind after a pause. Applies at the next start of the app, like the others
      "corePlayer" -> {
        CoreSwitch.writePlayer(app, intent.getBooleanExtra("on", false))
        Log.i("CoreDebug", "corePlayer written on=${intent.getBooleanExtra("on", false)}: restart the app process for it to apply")
      }
      // Phase 8 calls to the downloads connector: --es method partStep|retryOutcome|hasSpace, --es args '<json>'
      "downloads" -> {
        val method = intent.getStringExtra("method") ?: ""
        try {
          CoreHost.callUp("downloads", method, JSONObject(intent.getStringExtra("args") ?: "{}"), 5000) { ok, json -> Log.i("CoreDebug", "downloads.$method ok=$ok $json") }
        } catch (e: Exception) {
          Log.e("CoreDebug", "downloads.$method rejected, bad args: ${e.message}")
          return
        }
      }
      // Sleep timer calls to the core: --es method set|increase|decrease|cancel|resend, --el ms, --ez chapter
      "sleep" -> {
        val args = JSONObject().put("ms", intent.getLongExtra("ms", 0L)).put("isChapterTime", intent.getBooleanExtra("chapter", false)).put("sessionId", "debug")
        // Phase 10: --es target tts sends the call to the read-aloud's timer (utils/core/modules/tts.js)
        intent.getStringExtra("target")?.let { args.put("target", it) }
        val method = intent.getStringExtra("method") ?: ""
        CoreSleep.call(method, args) { ok, json -> Log.i("CoreDebug", "sleep.$method ok=$ok $json") }
      }
      "threads" -> Thread.getAllStackTraces().forEach { (t, st) ->
        if (t.name.startsWith("Thread-") || t.name == "main") Log.i("ThreadDump", "${t.name} ${t.state}\n" + st.take(14).joinToString("\n") { "    at $it" })
      }
      "call" -> {
        val method = intent.getStringExtra("method") ?: ""
        val started = System.currentTimeMillis()
        try {
          CoreHost.callUp("core", method, JSONObject(intent.getStringExtra("args") ?: "{}"), 60000) { ok, json ->
            Log.i("CoreDebug", "call $method ok=$ok ${System.currentTimeMillis() - started} ms ${json.take(intent.getIntExtra("max", 300))}")
          }
        } catch (e: Exception) {
          // Bad --es args (not JSON) must not crash the app process: log and drop the call
          Log.e("CoreDebug", "call $method rejected, bad args '${intent.getStringExtra("args")}': ${e.message}")
          return
        }
      }
      "kotlinView" -> Thread {
        val t0 = System.currentTimeMillis()
        com.audiobookshelf.app.managers.DbManager.initialize(app)
        val dm = com.audiobookshelf.app.device.DeviceManager
        Log.i("CoreDebug", "kotlinView settings.jumpForwardTime=${dm.deviceData.deviceSettings?.jumpForwardTime} configs=${dm.deviceData.serverConnectionConfigs.size} current=${dm.serverConnectionConfig?.id?.take(8)} items=${dm.dbManager.getLocalLibraryItems().size} progress=${dm.dbManager.getAllLocalMediaProgress().size} (${System.currentTimeMillis() - t0} ms)")
      }.start()
      // Debug logs: the directory, each file and the total, to logcat (tag DebugLog). Never throws: a bad call must not crash the app
      "logs" -> try {
        com.audiobookshelf.app.debug.DebugLog.describe(app)
      } catch (e: Exception) {
        Log.e("DebugLog", "logs failed: ${e.message}")
      }
      // Read-aloud e2e (debug only, no server): registers an EPUB the app can read as a downloaded local book with no server connection.
      //   --es path <file, default /data/local/tmp/read-e2e-long.epub> --es id <item id, default debug-epub-book> --es title <title>
      // The file is copied into the app's files dir and the item is saved through DbManager (the store the core's db reads)
      // Watch e2e (debug only, no server): a local audiobook, one audio file with chapters, saved as a downloaded book.
      //   --es path <audio file> --es id <local-id> --es title <title> --ef duration <seconds>
      //   --es chapters "Title|start|end;Title|start|end" (seconds)
      "importAudio" -> try {
        importAudio(app, intent.getStringExtra("path") ?: "", intent.getStringExtra("id") ?: "local-debug-audio-book", intent.getStringExtra("title") ?: "Debug Audio", intent.getFloatExtra("duration", 0f).toDouble(), intent.getStringExtra("chapters") ?: "")
      } catch (e: Throwable) {
        Log.e("CoreDebug", "importAudio failed: ${e.message}", e)
      }
      "importBook" -> try {
        importBook(app, intent.getStringExtra("path") ?: DEBUG_EPUB, intent.getStringExtra("id") ?: DEBUG_BOOK_ID, intent.getStringExtra("title") ?: "Debug EPUB")
      } catch (e: Throwable) {
        Log.e("CoreDebug", "importBook failed: ${e.message}", e)
      }
      // Read-back for the e2e: the local progress of the book, the read-aloud session record (last sentence id and cfi), the speed
      // and the book's history, to logcat (tag CoreDebug). --es id <item id>
      // Debug only: the core logs each spoken sentence (readAloud: spoke id=..) while this is on. --ez on true|false (default off)
      "traceSpeech" -> {
        Store.init(app)
        Store.put("debug", "traceSpeech", if (intent.getBooleanExtra("on", false)) "true" else "false")
        Log.i("CoreDebug", "traceSpeech written on=${intent.getBooleanExtra("on", false)}")
      }
      "readBack" -> try {
        readBack(app, intent.getStringExtra("id") ?: DEBUG_BOOK_ID)
      } catch (e: Throwable) {
        Log.e("CoreDebug", "readBack failed: ${e.message}", e)
      }
      "stop" -> CoreHost.stop()
      "crash" -> CoreHost.crashForTest()
      "timers" -> CoreHost.callUp("core", "timerTest", JSONObject().put("sleepMs", intent.getIntExtra("sleepMs", 60000)).put("durationMs", intent.getIntExtra("durationMs", 300000)), 5000) { _, _ -> }
      "cors" -> CoreHost.callUp("core", "httpTest", JSONObject().put("url", intent.getStringExtra("url") ?: ""), 20000) { _, _ -> }
      // Native event into the core, as the app would send it: --es connector player --es event mediaKey --es data '{...}'
      "emit" -> CoreHost.emit(intent.getStringExtra("connector") ?: "", intent.getStringExtra("event") ?: "", JSONObject(intent.getStringExtra("data") ?: "{}"))
      // Playback test hook (debug only): loads the server session JSON in /data/local/tmp/abs-session.json through the same
      // native entry the core uses (PlayerConnector.loadSession). --ef rate (default 1.0) sets the speed.
      "loadSessionFile" -> {
        val text = java.io.File("/data/local/tmp/abs-session.json").readText()
        val args = JSONObject().put("session", JSONObject(text)).put("playbackRate", intent.getFloatExtra("rate", 1f).toDouble())
        com.audiobookshelf.app.core.PlayerConnector.call("loadSession", args) { ok, json -> Log.i("CoreDebug", "loadSession ok=$ok $json") }
      }
      // Native player command for the test: --es method pause|play|pauseService|playService|playPause, --ei ms (seekBackward)
      "playerCall" -> {
        val m = intent.getStringExtra("method") ?: ""
        val args = JSONObject().put("ms", intent.getIntExtra("ms", 0).toLong())
        com.audiobookshelf.app.core.PlayerConnector.call(m, args) { ok, json -> Log.i("CoreDebug", "player.$m ok=$ok $json") }
      }
      // Phase 9 item 5 check: a cache miss first, then the native inputs go to the core, then the MediaItems the cache builds
      "browseCheck" -> {
        val miss = com.audiobookshelf.app.core.PlayerConnector.browseChildren("/", app)
        Log.i("CoreDebug", "browse / before the core tree: ${miss?.map { it.description.title } ?: "null (miss)"}")
        val libs = com.audiobookshelf.app.core.PlayerConnector.service?.mediaManager?.serverLibraries ?: emptyList()
        com.audiobookshelf.app.core.PlayerConnector.emitBrowseInputs(intent.getIntExtra("inProgress", 0), libs, intent.getBooleanExtra("recents", false))
        android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
          Log.i("CoreDebug", "browse / from the core tree: ${com.audiobookshelf.app.core.PlayerConnector.browseChildren("/", app)?.map { "${it.description.title}#${it.mediaId}" } }")
          Log.i("CoreDebug", "browse __LIBRARIES__: ${com.audiobookshelf.app.core.PlayerConnector.browseChildren("__LIBRARIES__", app)?.map { it.description.title } ?: "null (miss)"}")
          Log.i("CoreDebug", "browse lib-x (not in the tree): ${com.audiobookshelf.app.core.PlayerConnector.browseChildren("lib-x", app) ?: "null (miss)"}")
        }, 1500)
      }
      // Reads the switches as the core sees them (the native answer to system.flags)
      "flags" -> com.audiobookshelf.app.core.SystemConnector(app).call("flags", JSONObject()) { ok, json -> Log.i("CoreDebug", "flags ok=$ok $json") }
      "ping" -> {
        val sent = System.currentTimeMillis()
        CoreHost.callUp("core", "ping", JSONObject(), 5000) { ok, json -> Log.i("CoreDebug", "ping ok=$ok $json roundTripMs=${System.currentTimeMillis() - sent}") }
      }
      "unknown" -> CoreHost.callUp("core", "nope", JSONObject(), 5000) { ok, json -> Log.i("CoreDebug", "unknown ok=$ok $json") }
      "timeout" -> CoreHost.callUp("core", "ping", JSONObject(), 1) { ok, json -> Log.i("CoreDebug", "timeout ok=$ok $json") }
      "ticks" -> {
        // Stand-in for the player's position ticks (the real ones come in Phase 4): one a second from a native Handler
        val seconds = intent.getIntExtra("seconds", 300)
        val h = Handler(Looper.getMainLooper())
        var n = 0
        h.post(object : Runnable {
          override fun run() {
            CoreHost.emit("player", "position", JSONObject().put("ms", n * 1000))
            if (++n < seconds) h.postDelayed(this, 1000)
          }
        })
      }
    }
    Log.i("CoreDebug", "handled ${intent.getStringExtra("action")}")
  }
}

private const val DEBUG_EPUB = "/data/local/tmp/read-e2e-long.epub"
// The "local" prefix matters: the core's UI-open cleanup (dbRules.staleLocalMediaProgressIds) drops the progress of any
// media progress whose id does not start with "local". The script's book ids start with "local" too.
private const val DEBUG_BOOK_ID = "local-debug-epub-book"
/**
 * The debug book is kept by the core's UI-open cleanup (dbRules.cleanLocalLibraryItem removes a local item whose
 * serverConnectionConfigId is null). No server config has this id, so nothing is ever sent to a server for it.
 */
private const val DEBUG_LOCAL_CONFIG = "debug-local-only"

/**
 * Debug only: copies [source] into the app's files dir and saves it as a downloaded book with no server connection, through
 * DbManager.saveLocalLibraryItem (the store the core's db reads, the same write a download makes). The shape is the one
 * BookConnector.copyLocal and the hub's local.books read: mediaType book, one EPUB in localFiles (mimeType application/epub+zip)
 * with a contentUrl the app can open, serverConnectionConfigId null.
 */
private fun importBook(app: android.content.Context, path: String, id: String, title: String) {
  DbManager.initialize(app)
  val dir = File(app.filesDir, "debug-books").apply { mkdirs() }
  val target = File(dir, "$id.epub")
  File(path).copyTo(target, overwrite = true)
  val uri = Uri.fromFile(target).toString()
  val size = target.length()
  val fileId = "$id-epub"
  val fileMeta = FileMetadata(target.name, "epub", target.absolutePath, "debug-books/${target.name}", size)
  val metadata = BookMetadata(title, null, mutableListOf(), null, mutableListOf(), null, null, null, null, null, null, "en", false, null, null, null, null, null)
  val ebook = EBookFile("", fileMeta, "epub", true, fileId, uri)
  val book = Book(metadata, null, listOf(), null, null, mutableListOf(), ebook, size, 0.0, 0)
  val file = LocalFile(fileId, target.name, uri, dir.absolutePath, target.absolutePath, "application/epub+zip", size)
  val item = LocalLibraryItem(id, "", dir.absolutePath, target.absolutePath, uri, false, "book", book, mutableListOf(file), null, null, true, DEBUG_LOCAL_CONFIG, null, null, null)
  DeviceManager.dbManager.saveLocalLibraryItem(item)
  Log.i("CoreDebug", "importBook saved id=$id title=$title bytes=$size file=${target.absolutePath}")
}

/** Debug only: copies the audio file into the app's files dir and saves it as a downloaded audiobook with chapters, no server. Same shape as FolderScanner's local tracks. */
private fun importAudio(app: android.content.Context, path: String, id: String, title: String, duration: Double, chapters: String) {
  DbManager.initialize(app)
  val dir = File(app.filesDir, "debug-books").apply { mkdirs() }
  val source = File(path)
  val target = File(dir, "$id.${source.extension.ifEmpty { "m4a" }}")
  source.copyTo(target, overwrite = true)
  val uri = Uri.fromFile(target).toString()
  val size = target.length()
  val mime = if (target.extension == "mp3") "audio/mpeg" else "audio/mp4"
  val fileId = "$id-audio"
  val fileMeta = FileMetadata(target.name, target.extension, target.absolutePath, "debug-books/${target.name}", size)
  val track = AudioTrack(0, 0.0, duration, target.name, uri, mime, fileMeta, true, fileId, 0)
  val list = chapters.split(";").filter { it.isNotBlank() }.mapIndexed { i, c ->
    val parts = c.split("|")
    BookChapter(i, parts[1].toDouble(), parts[2].toDouble(), parts[0])
  }
  val metadata = BookMetadata(title, null, mutableListOf(), null, mutableListOf(), null, null, null, null, null, null, "en", false, null, null, null, null, null)
  val book = Book(metadata, null, listOf(), null, list, mutableListOf(track), null, size, duration, 1)
  val file = LocalFile(fileId, target.name, uri, dir.absolutePath, target.absolutePath, mime, size)
  val item = LocalLibraryItem(id, "", dir.absolutePath, target.absolutePath, uri, false, "book", book, mutableListOf(file), null, null, true, DEBUG_LOCAL_CONFIG, null, null, null)
  DeviceManager.dbManager.saveLocalLibraryItem(item)
  Log.i("CoreDebug", "importAudio saved id=$id title=$title chapters=${list.size} duration=$duration bytes=$size")
}

/** Debug only: the saved state of a read-aloud book, to logcat (CoreDebug): progress row, session record, speed, history */
private fun readBack(app: android.content.Context, id: String) {
  DbManager.initialize(app)
  val p = DeviceManager.dbManager.getLocalMediaProgress(id)
  Log.i("CoreDebug", "readBack progress id=$id ebookLocation=${p?.ebookLocation} ebookProgress=${p?.ebookProgress} currentTime=${p?.currentTime} lastUpdate=${p?.lastUpdate} isFinished=${p?.isFinished}")
  val session = com.audiobookshelf.app.core.Store.get("readAloud", "session")
  if (session == null) {
    Log.i("CoreDebug", "readBack session none")
  } else {
    val o = JSONObject(session)
    Log.i("CoreDebug", "readBack session sentenceId=${o.opt("sentenceId")} cfi=${o.opt("cfi")} spine=${o.opt("spine")} percent=${o.opt("percent")} playing=${o.opt("playing")} savedAt=${o.opt("savedAt")} localLibraryItemId=${o.opt("localLibraryItemId")}")
  }
  Log.i("CoreDebug", "readBack rate=${com.audiobookshelf.app.core.Store.get("readAloud", "rate")}")
  Log.i("CoreDebug", "readBack history=${com.audiobookshelf.app.core.Store.get("ebookHistory", id)?.take(400)}")
}
