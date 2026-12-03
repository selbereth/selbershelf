package com.audiobookshelf.app.tts

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.SystemClock
import androidx.core.content.FileProvider
import com.audiobookshelf.app.BuildConfig
import com.audiobookshelf.app.core.CoreSwitch
import com.audiobookshelf.app.core.ReadAloudEvents
import com.audiobookshelf.app.device.DeviceManager
import com.audiobookshelf.app.player.resolveUriAsBitmap
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.core.app.NotificationCompat
import androidx.media.session.MediaButtonReceiver
import com.audiobookshelf.app.MainActivity
import com.audiobookshelf.app.R

/**
 * Foreground service hosting the TTS media session, notification, audio focus and wake lock.
 * It runs one of two speech paths, fixed for the process by CoreSwitch.coreRead:
 *  - off: [controller] (TtsController), the Kotlin sentence store fed by the web part, as before;
 *  - on: [readAloud] (ReadAloudQueue), a thin queue the core drives; this service only speaks, reports facts up and forwards keys.
 * The path that is not running is null, so the two never both speak or write.
 */
class TtsService : Service() {
  companion object {
    const val CHANNEL_ID = "abs_tts_channel"
    const val NOTIFICATION_ID = 7421
    const val ACTION_START = "com.audiobookshelf.app.tts.START"
    const val ACTION_STOP = "com.audiobookshelf.app.tts.STOP"
    /** A button in the notification: the key code to act on is in [EXTRA_KEY_CODE] */
    const val ACTION_KEY = "com.audiobookshelf.app.tts.KEY"
    const val EXTRA_KEY_CODE = "keyCode"
    const val EXTRA_TITLE = "title"
    const val EXTRA_AUTHOR = "author"
    const val EXTRA_COVER_URI = "coverUri"
    /** The card Android draws for the media session shows these where the audiobook player shows its jump back and forward */
    const val CUSTOM_REWIND = "tts_rewind"
    const val CUSTOM_FORWARD = "tts_forward"

    @Volatile var instance: TtsService? = null

    /**
     * Stops the service. `instance` is cleared at once so nothing (a new session, the audiobook hand-off)
     * can pick up a service that is shutting down, and the JS side is told here rather than from onDestroy.
     */
    fun requestStop(reason: String = "stopped") {
      val service = instance ?: return
      instance = null
      if (CoreSwitch.coreRead) ReadAloudEvents.state(false, reason) else eventListener?.onState(false, reason)
      service.stopSelf()
    }

    /** The core asked for the stop (readAloud.stop): no event, the core already dropped its session */
    fun stopForCore() {
      val service = instance ?: return
      instance = null
      service.stopSelf()
    }

    /** Set by the plugin so events reach JS; reapplied when the service is created */
    @Volatile var eventListener: TtsController.Listener? = null

    /**
     * The speed changed on native's side (AbsTts.setRate, the Pebble hub's setRate) with coreRead on. The queue takes it for the
     * following sentences, and the core is told (readAloud.rate): the core keeps the rate, native keeps none. Works without a
     * running service too, so the core still gets the change.
     */
    fun nativeRateChanged(rate: Float) {
      instance?.readAloud?.setRate(rate)
      ReadAloudEvents.rate(rate)
    }

    /**
     * The device settings were saved (the core's volume boost, from the watch or the settings screen): the running speech takes the
     * new boost at once (ReadAloudQueue.boostChanged). Nothing to do without a running service: the next speech reads the setting.
     */
    fun deviceSettingsChanged() {
      val queue = instance?.readAloud ?: return
      Handler(Looper.getMainLooper()).post { queue.boostChanged() }
    }
  }

  /** The Kotlin path's sentence store and engine (coreRead off); null while coreRead is on */
  var controller: TtsController? = null
    private set

  /** The core-owned path's speech queue (coreRead on); null while coreRead is off */
  var readAloud: ReadAloudQueue? = null
    private set
  private var readAloudSpeech: AndroidSpeech? = null
  private val readAloudBoost by lazy { SpeechBoost(this) }

  private lateinit var session: MediaSessionCompat
  private lateinit var audioManager: AudioManager
  private var focusRequest: AudioFocusRequest? = null
  private var wakeLock: PowerManager.WakeLock? = null
  /** Keeps this app 'playing audio' while the speech engine (another app) speaks, so the media buttons come to this session */
  private val silentAudio = SilentAudio()
  private var title = ""
  private var author = ""
  /** The cover, as in the audiobook notification: it is what gives the notification its colours */
  private var cover: Bitmap? = null
  private var coverUri: String? = null
  private var coverJob: Job? = null
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
  private var noisyRegistered = false

  private val noisyReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
      pauseSpeech("noisy")
    }
  }

  /** Paused by a temporary focus loss (a call, a navigation prompt): resume when it is given back (Kotlin path only) */
  private var resumeOnFocusGain = false

  /** The core-owned read-aloud was playing when a temporary focus loss paused it: the focus coming back is reported (once) */
  private var readAloudPausedByFocus = false

  private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
    when (change) {
      AudioManager.AUDIOFOCUS_LOSS -> {
        resumeOnFocusGain = false
        val waitingForFocus = readAloudPausedByFocus
        readAloudPausedByFocus = false
        if (CoreSwitch.coreRead) {
          // Permanent: the core is told why (focusLost), and no focusGained follows. A queue already paused by a transient loss
          // is told too, so the core does not keep the transient reason
          if (readAloud?.playing == true || waitingForFocus) readAloud?.pause("focusLost")
        } else if (isSpeaking()) {
          pauseSpeech("focus")
        }
      }
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
        if (isSpeaking()) {
          resumeOnFocusGain = true
          readAloudPausedByFocus = readAloud?.playing == true
          pauseSpeech("focus")
        }
      }
      AudioManager.AUDIOFOCUS_GAIN -> {
        // Kotlin path: resumes what the transient loss paused (as before). Core-owned path: no resume here; the focus coming back
        // is reported to the core as readAloud.focusGained, and the core decides whether to play again.
        if (resumeOnFocusGain) {
          resumeOnFocusGain = false
          controller?.play()
        }
        if (readAloudPausedByFocus) {
          readAloudPausedByFocus = false
          ReadAloudEvents.focusGained()
        }
        // Gained without a pause of ours: nothing to tell the core. The request stays until the core pauses or stops
      }
    }
  }

  private val forwardingListener = object : TtsController.Listener {
    override fun onSentence(s: TtsSentence) {
      // The notification does not show the sentence: rebuilding it for every one would be wasted work
      eventListener?.onSentence(s)
    }
    override fun onState(playing: Boolean, reason: String?) {
      mainHandler.post {
        // Paused because something else took the audio focus for a moment (a notification, a call): keep the focus request,
        // or Android never tells us the focus is back and the speech stays paused. Any other pause ends that wait.
        val waitingForFocus = !playing && reason == "focus" && resumeOnFocusGain
        if (!playing && !waitingForFocus) resumeOnFocusGain = false
        if (playing) acquireResources() else releaseResources(keepFocus = waitingForFocus)
        updateSession()
      }
      eventListener?.onState(playing, reason)
    }
    override fun onNeedMore(streamId: Int, lastSeq: Int) { eventListener?.onNeedMore(streamId, lastSeq) }
    override fun onSleepTimer(remainingMs: Long, running: Boolean, atChapterEnd: Boolean) {
      eventListener?.onSleepTimer(remainingMs, running, atChapterEnd)
    }
    override fun onWord(id: Int, start: Int, end: Int) { eventListener?.onWord(id, start, end) }
    override fun onSkipChapter(direction: Int) { eventListener?.onSkipChapter(direction) }
    override fun onEnded() {
      mainHandler.post {
        releaseResources()
        updateSession()
      }
      // Nothing is listening when the app was closed: do not leave a finished read aloud notification behind
      if (eventListener == null) mainHandler.post { requestStop() }
      eventListener?.onEnded()
    }
    override fun onError(code: String, message: String) { eventListener?.onError(code, message) }
  }

  /** The core-owned path's facts: resources and notification follow them here, and they go up to the core */
  private val readAloudForwarder = object : ReadAloudQueue.Listener {
    override fun onSentenceStart(id: Int, queued: Int) = ReadAloudEvents.sentenceStart(id, queued)
    override fun onSentenceDone(id: Int, queued: Int) = ReadAloudEvents.sentenceDone(id, queued)
    override fun onWord(id: Int, start: Int, end: Int) = ReadAloudEvents.word(id, start, end)
    override fun onState(playing: Boolean, reason: String?) {
      mainHandler.post {
        // A transient focus loss keeps the request, so AUDIOFOCUS_GAIN still arrives (see focusListener)
        if (playing) acquireResources() else releaseResources(keepFocus = readAloudKeepsFocus(playing, reason))
        updateSession()
      }
      ReadAloudEvents.state(playing, reason)
    }
    override fun onError(message: String) = ReadAloudEvents.error(message)
    override fun onEnded() {
      // The queue is finished: the notification goes with it (the core learns it from the event)
      mainHandler.post {
        releaseResources()
        stopForCore()
      }
      ReadAloudEvents.ended()
    }
  }

  override fun onCreate() {
    super.onCreate()
    instance = this
    CoreSwitch.load(applicationContext)
    audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager
    if (CoreSwitch.coreRead) {
      createReadAloud()
    } else {
      controller = TtsController(this).also {
        it.listener = forwardingListener
        it.init()
      }
    }
    createChannel()
    session = MediaSessionCompat(this, "AbsTts").apply {
      setCallback(object : MediaSessionCompat.Callback() {
        // The transport buttons of the session are the same keys as the notification's: one place decides what they do
        override fun onPlay() { handleMediaKey(android.view.KeyEvent.KEYCODE_MEDIA_PLAY) }
        override fun onPause() { handleMediaKey(android.view.KeyEvent.KEYCODE_MEDIA_PAUSE) }
        override fun onSkipToNext() { handleMediaKey(android.view.KeyEvent.KEYCODE_MEDIA_NEXT) }
        override fun onSkipToPrevious() { handleMediaKey(android.view.KeyEvent.KEYCODE_MEDIA_PREVIOUS) }
        // Like the audiobook player the transport buttons are rewind and fast-forward: here a sentence back and forward
        override fun onFastForward() { handleMediaKey(android.view.KeyEvent.KEYCODE_MEDIA_FAST_FORWARD) }
        override fun onRewind() { handleMediaKey(android.view.KeyEvent.KEYCODE_MEDIA_REWIND) }
        override fun onStop() { handleMediaKey(android.view.KeyEvent.KEYCODE_MEDIA_STOP) }
        override fun onCustomAction(action: String?, extras: Bundle?) {
          when (action) {
            CUSTOM_REWIND -> handleMediaKey(android.view.KeyEvent.KEYCODE_MEDIA_REWIND)
            CUSTOM_FORWARD -> handleMediaKey(android.view.KeyEvent.KEYCODE_MEDIA_FAST_FORWARD)
          }
        }
      })
      isActive = true
    }
  }

  /** coreRead on: the thin queue and its engine. The engine starts now and the queue waits for it */
  private fun createReadAloud() {
    val speech = AndroidSpeech(this)
    val queue = ReadAloudQueue(
      speech,
      { if (speech.isFake) null else readAloudSession() },
      readAloudForwarder
    )
    readAloudSpeech = speech
    readAloud = queue
    speech.callbacks = queue
    speech.init(
      onReady = { queue.engineReady() },
      onFailed = { ReadAloudEvents.error("Text-to-speech engine failed to initialize") }
    )
  }

  /** The volume boost's session for the core's speech (same setting as the Kotlin path) */
  private fun readAloudSession(): Int? {
    val boostDb = if (DeviceManager.isDeviceDataLoaded) DeviceManager.deviceData.deviceSettings?.volumeBoost ?: 0 else 0
    return readAloudBoost.sessionFor(boostDb)
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> {
        requestStop()
        return START_NOT_STICKY
      }
      ACTION_START -> {
        title = intent.getStringExtra(EXTRA_TITLE) ?: ""
        author = intent.getStringExtra(EXTRA_AUTHOR) ?: ""
        loadCover(intent.getStringExtra(EXTRA_COVER_URI))
      }
      ACTION_KEY -> handleMediaKey(intent.getIntExtra(EXTRA_KEY_CODE, 0))
      else -> MediaButtonReceiver.handleIntent(session, intent)
    }
    updateSession()
    return START_NOT_STICKY
  }

  /** True while either path is speaking */
  fun isSpeaking(): Boolean = controller?.playing == true || readAloud?.playing == true

  /** Pauses whichever path is running (the reason goes to the Kotlin path's listener or to the core) */
  fun pauseSpeech(reason: String? = null) {
    controller?.pause(reason)
    readAloud?.pause(reason)
  }

  // --- coreRead: the calls of the readAloud connector (ReadAloudConnector.kt) ---

  /** The core said restart: drops what the queue had, speaks from the sentence and plays (with audio focus) */
  fun readAloudRestart(rate: Float, voiceId: String?, lang: String?, sentences: List<ReadAloudSentence>, startId: Int?, done: Boolean, words: Boolean) {
    val queue = readAloud ?: return
    readAloudPausedByFocus = false
    if (!requestFocus()) {
      ReadAloudEvents.error("Could not get audio focus")
      queue.pause(null)
      return
    }
    queue.restart(rate, voiceId, lang, sentences, startId, done, words)
  }

  /** The core asked for (or stopped) the word events (readAloud.words); the queue reports the engine's ranges only while they are wanted */
  fun readAloudWords(on: Boolean) {
    readAloud?.setWords(on)
  }

  fun readAloudSpeak(sentences: List<ReadAloudSentence>, done: Boolean) {
    readAloud?.speak(sentences, done)
  }

  fun readAloudPlay(rate: Float) {
    val queue = readAloud ?: return
    readAloudPausedByFocus = false
    if (!requestFocus()) {
      ReadAloudEvents.error("Could not get audio focus")
      queue.pause(null)
      return
    }
    queue.play(rate)
  }

  fun readAloudPause() {
    readAloudPausedByFocus = false
    readAloud?.pause(null)
  }

  /** The core's chapter sleep: pause before sentence [id] (null cancels). See ReadAloudQueue.pauseBefore */
  fun readAloudPauseBefore(id: Int?) {
    readAloud?.pauseBefore(id)
  }

  fun readAloudStop() {
    readAloudPausedByFocus = false
    readAloud?.stop()
    stopForCore()
  }

  // --- Sleep timer: lives in the service so it still fires with the screen off (Kotlin path only: the core owns its own) ---
  private val mainHandler = Handler(Looper.getMainLooper())
  private val sleepHandler = mainHandler
  private var sleepEndsAt = 0L // SystemClock.elapsedRealtime, 0 = no timer
  private val sleepRunnable = Runnable {
    sleepEndsAt = 0
    pauseSpeech("sleep")
    eventListener?.onSleepTimer(0, false, false)
  }

  fun setSleepTimer(ms: Long) {
    cancelSleepTimer(notify = false)
    sleepEndsAt = SystemClock.elapsedRealtime() + ms
    sleepHandler.postDelayed(sleepRunnable, ms)
    eventListener?.onSleepTimer(ms, true, false)
  }

  /** Pause when reading reaches the section with index [untilSpine] (where the next chapter starts); the next section when not given */
  fun setSleepAtChapterEnd(untilSpine: Int?) {
    cancelSleepTimer(notify = false)
    val c = controller ?: return
    c.sleepUntilSpine = untilSpine ?: c.currentSentence?.spine?.plus(1)
    eventListener?.onSleepTimer(0, c.sleepUntilSpine != null, true)
  }

  fun adjustSleepTimer(deltaMs: Long) {
    if (sleepEndsAt == 0L) return
    val remaining = (sleepEndsAt - SystemClock.elapsedRealtime() + deltaMs).coerceAtLeast(1000)
    setSleepTimer(remaining)
  }

  fun cancelSleepTimer(notify: Boolean = true) {
    sleepHandler.removeCallbacks(sleepRunnable)
    sleepEndsAt = 0
    controller?.sleepUntilSpine = null
    if (notify) eventListener?.onSleepTimer(0, false, false)
  }

  /**
   * Media button routed here from the audiobook session callback while TTS owns playback. coreRead on: the key is only reported
   * (ReadAloudEvents.mediaKey) and the core decides what it does; the Kotlin path acts on it as before.
   */
  fun handleMediaKey(keyCode: Int) {
    if (CoreSwitch.coreRead) {
      ReadAloudEvents.mediaKey(keyCode)
      return
    }
    val c = controller ?: return
    when (keyCode) {
      android.view.KeyEvent.KEYCODE_MEDIA_PLAY -> startPlayback()
      android.view.KeyEvent.KEYCODE_MEDIA_PAUSE -> c.pause()
      android.view.KeyEvent.KEYCODE_HEADSETHOOK, android.view.KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> if (c.playing) c.pause() else startPlayback()
      android.view.KeyEvent.KEYCODE_MEDIA_NEXT -> c.skip("sentence", 1)
      android.view.KeyEvent.KEYCODE_MEDIA_PREVIOUS -> c.skip("sentence", -1)
      android.view.KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> c.skip("sentence", 1)
      android.view.KeyEvent.KEYCODE_MEDIA_REWIND -> c.skip("sentence", -1)
      android.view.KeyEvent.KEYCODE_MEDIA_STOP -> requestStop()
    }
  }

  /** Request audio focus then play (Kotlin path). coreRead on: the core is asked, through the key */
  fun startPlayback() {
    if (CoreSwitch.coreRead) {
      ReadAloudEvents.mediaKey(android.view.KeyEvent.KEYCODE_MEDIA_PLAY)
      return
    }
    val c = controller ?: return
    if (!requestFocus()) {
      eventListener?.onError("audio_focus", "Could not get audio focus")
      return
    }
    c.play()
  }

  private fun requestFocus(): Boolean {
    // A request kept for a transient loss is replaced here: it must not stay registered next to the new one (coreRead only)
    if (CoreSwitch.coreRead) focusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
    val attrs = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_MEDIA)
      .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
      .build()
    val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
      .setAudioAttributes(attrs)
      .setOnAudioFocusChangeListener(focusListener)
      .build()
    focusRequest = req
    return audioManager.requestAudioFocus(req) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
  }

  private fun acquireResources() {
    if (wakeLock == null) {
      val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
      wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "abs:tts").apply { setReferenceCounted(false) }
    }
    if (wakeLock?.isHeld == false) wakeLock?.acquire(12 * 60 * 60 * 1000L)
    if (!noisyRegistered) {
      registerReceiver(noisyReceiver, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY))
      noisyRegistered = true
    }
  }

  private fun releaseResources(keepFocus: Boolean = false) {
    if (wakeLock?.isHeld == true) wakeLock?.release()
    if (noisyRegistered) {
      unregisterReceiver(noisyReceiver)
      noisyRegistered = false
    }
    if (!keepFocus) focusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
  }

  private fun createChannel() {
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (nm.getNotificationChannel(CHANNEL_ID) == null) {
      val channel = NotificationChannel(CHANNEL_ID, getString(R.string.tts_channel_name), NotificationManager.IMPORTANCE_LOW)
      channel.lightColor = android.graphics.Color.DKGRAY
      channel.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
      nm.createNotificationChannel(channel)
    }
  }

  /** Same sources as the audiobook player: a downloaded item's local cover, otherwise the server's cover image */
  private fun loadCover(uriString: String?) {
    // Every restart sends the cover: the same one is kept, another (or none) replaces the last book's, so it never shows on the next book
    if (uriString == coverUri && (cover != null || coverJob?.isActive == true)) return
    coverUri = uriString
    coverJob?.cancel()
    cover = null
    if (uriString.isNullOrBlank()) {
      updateSession()
      return
    }
    coverJob = scope.launch {
      var uri = Uri.parse(uriString)
      if (uri.scheme == "file") {
        uri = FileProvider.getUriForFile(this@TtsService, "${BuildConfig.APPLICATION_ID}.fileprovider", java.io.File(uri.path ?: return@launch))
      }
      val bitmap = resolveUriAsBitmap(this@TtsService, uri)
      if (bitmap != null) {
        cover = bitmap
        updateSession()
      }
    }
  }

  private fun updateSession() {
    val playing = isSpeaking()
    val state = PlaybackStateCompat.Builder()
      .setActions(
        PlaybackStateCompat.ACTION_PLAY or PlaybackStateCompat.ACTION_PAUSE or PlaybackStateCompat.ACTION_PLAY_PAUSE or
          PlaybackStateCompat.ACTION_FAST_FORWARD or PlaybackStateCompat.ACTION_REWIND or PlaybackStateCompat.ACTION_STOP
      )
      .addCustomAction(CUSTOM_REWIND, getString(R.string.tts_action_previous), com.google.android.exoplayer2.ui.R.drawable.exo_notification_rewind)
      .addCustomAction(CUSTOM_FORWARD, getString(R.string.tts_action_next), com.google.android.exoplayer2.ui.R.drawable.exo_notification_fastforward)
      .setState(if (playing) PlaybackStateCompat.STATE_PLAYING else PlaybackStateCompat.STATE_PAUSED, PlaybackStateCompat.PLAYBACK_POSITION_UNKNOWN, 1f)
      .build()
    session.setPlaybackState(state)
    if (playing) silentAudio.start() else silentAudio.stop()
    session.setMetadata(
      MediaMetadataCompat.Builder()
        .putString(MediaMetadataCompat.METADATA_KEY_TITLE, title)
        .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, author)
        .putBitmap(MediaMetadataCompat.METADATA_KEY_ART, cover)
        .putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, cover)
        .build()
    )

    val notification = buildNotification(playing)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
    } else {
      startForeground(NOTIFICATION_ID, notification)
    }
  }

  private fun buildNotification(playing: Boolean): Notification {
    val openIntent = PendingIntent.getActivity(
      this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )
    fun action(icon: Int, label: String, keyCode: Int): NotificationCompat.Action {
      val intent = Intent(this, TtsService::class.java).setAction(ACTION_KEY).putExtra(EXTRA_KEY_CODE, keyCode)
      val pending = PendingIntent.getForegroundService(this, keyCode, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
      return NotificationCompat.Action(icon, label, pending)
    }

    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      // The same small icon, large icon, priority and badge as the audiobook notification
      .setSmallIcon(R.drawable.icon_monochrome)
      .setLargeIcon(cover)
      .setBadgeIconType(NotificationCompat.BADGE_ICON_LARGE)
      .setPriority(NotificationCompat.PRIORITY_MAX)
      .setContentTitle(title)
      .setContentText(author)
      .setContentIntent(openIntent)
      .setOnlyAlertOnce(true)
      .setOngoing(playing)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .addAction(action(com.google.android.exoplayer2.ui.R.drawable.exo_notification_rewind, getString(R.string.tts_action_previous), android.view.KeyEvent.KEYCODE_MEDIA_REWIND))
      .addAction(
        if (playing) action(com.google.android.exoplayer2.ui.R.drawable.exo_notification_pause, getString(R.string.tts_action_pause), android.view.KeyEvent.KEYCODE_MEDIA_PAUSE)
        else action(com.google.android.exoplayer2.ui.R.drawable.exo_notification_play, getString(R.string.tts_action_play), android.view.KeyEvent.KEYCODE_MEDIA_PLAY)
      )
      .addAction(action(com.google.android.exoplayer2.ui.R.drawable.exo_notification_fastforward, getString(R.string.tts_action_next), android.view.KeyEvent.KEYCODE_MEDIA_FAST_FORWARD))
      .setStyle(androidx.media.app.NotificationCompat.MediaStyle().setMediaSession(session.sessionToken).setShowActionsInCompactView(0, 1, 2))
    return builder.build()
  }

  /** The app was swiped away: the JS side that feeds and displays this session is gone, so stop with it */
  override fun onTaskRemoved(rootIntent: Intent?) {
    // The home screen shortcut's own short-lived task (QuickPlayActivity), not the user swiping the app away
    if (com.audiobookshelf.app.QuickPlayActivity.isQuickPlayTask(rootIntent)) return super.onTaskRemoved(rootIntent)
    pauseSpeech()
    // "removed" lets the JS side keep the session so it can be offered again when the app is reopened
    requestStop("removed")
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    // requestStop() already told the JS side. Only the system destroying the service gets here with instance still set. With coreRead
    // the session is kept by the core ("destroyed", like the swipe): "stopped" means another player took over and forgets it
    if (instance === this) {
      if (CoreSwitch.coreRead) ReadAloudEvents.state(false, "destroyed") else eventListener?.onState(false, "stopped")
    }
    sleepHandler.removeCallbacks(sleepRunnable)
    scope.cancel()
    releaseResources()
    silentAudio.stop()
    controller?.release()
    readAloud?.stop()
    readAloudSpeech?.shutdown()
    session.isActive = false
    session.release()
    if (instance === this) instance = null
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null
}
