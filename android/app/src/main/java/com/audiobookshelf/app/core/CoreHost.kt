package com.audiobookshelf.app.core

import com.audiobookshelf.app.managers.DbManager
import com.audiobookshelf.app.tts.TtsService
import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * The hidden web view that runs the JS core (assets/core, built from utils/core by `npm run build:core`). The player service,
 * the UI activity and the other services start it and it lives as long as the process. Native only moves JSON:
 *  - calls down from JS go to a registered [Connector] ([register]);
 *  - events up ([emit]) are stamped with the time they happened and delivered in order;
 *  - calls up ([callUp]) ask JS and wait, with a timeout, for the answer (Android Auto browse, UI commands).
 * While the page starts or restarts (renderer crash) events and calls up are queued and replayed in order when the core says it
 * is ready. Playback never waits for this: ExoPlayer keeps playing on its own.
 */
object CoreHost {
  private const val TAG = "CoreHost"
  private val main = Handler(Looper.getMainLooper())
  private var webView: WebView? = null
  private var app: Context? = null
  @Volatile private var ready = false
  private var startedAt = 0L
  private val queue = ArrayDeque<() -> Unit>()
  private val connectors = ConcurrentHashMap<String, Connector>()
  private val nextUpId = AtomicInteger(1)
  private val waitingUp = ConcurrentHashMap<Int, (Boolean, String) -> Unit>()
  // Health (CoreHealth): the saver's acknowledgement and the time of READY, both for the current page only
  @Volatile private var saverAcked = false
  @Volatile private var readyAt = 0L
  private var healthOn = false
  private var episode = CoreHealth.Episode() // main thread only: the restarts since the last acknowledgement

  val isReady get() = ready

  /** The core's saver says it is active (`system.saverActive`), for the current page. Ends the failure episode. */
  fun saverActive() {
    main.post {
      saverAcked = true
      episode = CoreHealth.onAcked()
    }
  }

  /** Runs every [CoreHealth.CHECK_MS] once started; the chain stays for the life of the process */
  private val healthCheck = object : Runnable {
    override fun run() {
      checkHealth()
      main.postDelayed(this, CoreHealth.CHECK_MS)
    }
  }

  private fun checkHealth() {
    if (webView == null) return
    val now = SystemClock.elapsedRealtime()
    val problem = CoreHealth.decide(
      saverSwitchOn = CoreSwitch.coreSaver,
      active = playbackOrReadAloudActive(),
      ready = ready,
      saverAcked = saverAcked,
      sinceStartMs = now - startedAt,
      sinceReadyMs = now - readyAt,
      failures = episode.failures
    )
    if (problem == CoreHealth.Problem.NONE) return
    val alert = CoreHealth.shouldAlert(episode)
    episode = CoreHealth.onRestart(episode)
    Log.e(TAG, "progress is not being saved: core $problem, restarting the core page (restart ${episode.failures}, next wait ${CoreHealth.waitMs(episode.failures) / 1000} s)")
    restartPage()
    // The same alert as a failed sync (the player shows it), once per failure episode
    if (alert) runCatching { PlayerConnector.service?.alertSyncFailing() }
  }

  private fun playbackOrReadAloudActive(): Boolean =
    runCatching { PlayerConnector.service?.currentPlayer?.isPlaying == true }.getOrDefault(false) ||
      runCatching { TtsService.instance?.isSpeaking() == true }.getOrDefault(false)

  /** The application context the core was started with (null before the first start) */
  fun appContext(): Context? = app

  fun register(name: String, connector: Connector) {
    connectors[name] = connector
  }

  /** Starts the page (once, safe to call again). The page is loaded as http://localhost/core/index.html, the UI's origin. */
  fun start(context: Context) {
    // The saver switch is read once per process, before any playback can start (Kotlin and the core must agree)
    CoreSwitch.load(context)
    main.post {
      if (!healthOn) {
        healthOn = true
        main.postDelayed(healthCheck, CoreHealth.CHECK_MS)
      }
      if (webView != null) return@post
      app = context.applicationContext
      // The core reads the device data from the store, so every process that starts the core opens the database the way the
      // app does (idempotent). Without this a process started from a service, not the UI, had no store.
      DbManager.initialize(app!!)
      registerDefaults(app!!)
      create()
    }
  }

  private fun registerDefaults(context: Context) {
    register("http", HttpConnector())
    register("wake", WakeConnector(context))
    register("timer", TimerConnector())
    register("system", SystemConnector(context))
    register("player", PlayerConnector)
    register("tts", TtsConnector())
    register("readAloud", ReadAloudConnector(context))
    register("pebble", PebbleConnector(context))
    SystemConnector.watchNetwork(context)
    register("ui", UiConnector())
    register("store", StoreConnector())
    register("secure", SecureConnector(context))
    register("files", FilesConnector(context))
    register("book", BookConnector(context))
    register("device", DeviceConnector())
    register("sensor", SensorConnector)
    register("feedback", FeedbackConnector(context))
  }

  @SuppressLint("SetJavaScriptEnabled")
  private fun create() {
    val context = app ?: return
    ready = false
    saverAcked = false
    startedAt = SystemClock.elapsedRealtime()
    val assets = WebViewAssetLoader.AssetsPathHandler(context)
    val loader = WebViewAssetLoader.Builder().setDomain("localhost").setHttpAllowed(true)
      .addPathHandler("/core/") { path -> assets.handle("core/$path") }.build()
    val view = WebView(context)
    webView = view
    view.settings.javaScriptEnabled = true
    view.webChromeClient = object : WebChromeClient() {
      override fun onConsoleMessage(m: ConsoleMessage): Boolean {
        Log.i(TAG, m.message())
        return true
      }
    }
    view.addJavascriptInterface(Bridge(), "NativeCore")
    view.webViewClient = object : WebViewClient() {
      override fun shouldInterceptRequest(v: WebView, request: WebResourceRequest): WebResourceResponse? =
        loader.shouldInterceptRequest(request.url)

      override fun onRenderProcessGone(v: WebView, detail: RenderProcessGoneDetail): Boolean {
        Log.w(TAG, "renderer gone crashed=${detail.didCrash()}: restarting, ${queue.size} queued")
        main.post { restartPage() }
        return true // handled: the app process stays alive
      }
    }
    view.loadUrl("http://localhost/core/index.html")
  }

  /**
   * A new page in place of the current one (renderer crash, or the health check). Events still queued are replayed to the new
   * page when it is ready; the calls up that wait for an answer fail now (nobody can answer them).
   */
  private fun restartPage() {
    webView?.let { runCatching { it.destroy() } }
    webView = null
    waitingUp.keys.toList().forEach { id -> waitingUp.remove(id)?.invoke(false, "core restarted") }
    create()
  }

  fun stop() = main.post {
    webView?.let { runCatching { it.removeJavascriptInterface("NativeCore"); it.destroy() } }
    webView = null
    ready = false
  }

  /** Native -> JS event. Safe from any thread. The time is taken now, not at delivery. */
  fun emit(connector: String, event: String, data: JSONObject = JSONObject()) {
    val t = System.currentTimeMillis()
    val json = data.toString()
    post {
      webView?.evaluateJavascript(
        "window.__core.event(${JSONObject.quote(connector)}, ${JSONObject.quote(event)}, ${JSONObject.quote(json)}, $t)", null
      )
    }
  }

  /**
   * Native asks JS and waits. [callback] gets the JSON answer, or ok=false with a message (no server, JS error, [timeoutMs] passed,
   * core restarted). The timeout counts from now, also while the core is still starting.
   */
  fun callUp(connector: String, method: String, args: JSONObject, timeoutMs: Long, callback: (ok: Boolean, json: String) -> Unit) {
    val id = nextUpId.getAndIncrement()
    val json = args.toString()
    main.post {
      waitingUp[id] = callback
      main.postDelayed({ waitingUp.remove(id)?.invoke(false, "timeout") }, timeoutMs)
      post {
        if (!waitingUp.containsKey(id)) return@post // timed out while queued
        webView?.evaluateJavascript(
          "window.__core.callUp($id, ${JSONObject.quote(connector)}, ${JSONObject.quote(method)}, ${JSONObject.quote(json)})", null
        )
      }
    }
  }

  /** Runs [work] now when the core is ready, else queues it (in order) for when it is. Main thread only. */
  private fun post(work: () -> Unit) {
    main.post { if (ready) work() else queue.addLast(work) }
  }

  /** Test hook (debug receiver): crashes the renderer the way Chromium documents for testing onRenderProcessGone */
  fun crashForTest() = main.post { webView?.loadUrl("chrome://crash") }

  private fun reply(id: Int, ok: Boolean, json: String = "") = main.post {
    webView?.evaluateJavascript("window.__core.reply($id, $ok, ${JSONObject.quote(json)})", null)
  }

  private class Bridge {
    @JavascriptInterface
    fun ready() {
      main.post {
        ready = true
        readyAt = SystemClock.elapsedRealtime()
        Log.i(TAG, "READY after ${SystemClock.elapsedRealtime() - startedAt} ms, replaying ${queue.size} queued")
        while (queue.isNotEmpty()) queue.removeFirst().invoke()
      }
    }

    @JavascriptInterface
    fun call(connector: String, method: String, args: String, id: Int) {
      val c = connectors[connector]
      if (c == null) {
        reply(id, false, "no connector $connector")
        return
      }
      try {
        c.call(method, JSONObject(args)) { ok, json -> reply(id, ok, json) }
      } catch (e: Exception) {
        Log.e(TAG, "$connector.$method failed", e)
        reply(id, false, e.message ?: "failed")
      }
    }

    @JavascriptInterface
    fun answerUp(id: Int, ok: Boolean, json: String) {
      main.post { waitingUp.remove(id)?.invoke(ok, json) }
    }
  }
}
