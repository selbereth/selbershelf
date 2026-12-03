package com.audiobookshelf.app.core

import android.content.Context

/**
 * The switches that say which path does a job (Phases 4b-3, 5, 6, 7, 8, 9, 10). On: the core does it, and the Kotlin path is silent
 * (no double writes or messages). Off: the Kotlin path does it, as before.
 *
 * Defaults (2026-11-26, android-core-default): every switch is ON except coreCast (see [DEFAULTS]). Each one stays an override:
 * `--ez on false` from the debug receiver writes false and the Kotlin path comes back at the next start. Values written before
 * this build (defaults version 0, the default-off era) were test settings from the debug receiver; they are dropped once, so
 * every device starts from the new defaults, and the marker [DEFAULTS_VERSION_KEY] keeps any later choice.
 * They are read ONCE per app process, on the
 * first load, so Kotlin and the core always agree; a change written by the debug receiver applies at the next start of the app
 * (force-stop, then start it). Set from a debug build: adb shell am broadcast ... --es action coreSaver --ez on true
 */
object CoreSwitch {
  private const val PREFS = "core"
  const val KEY = "coreSaver"
  const val SLEEP_KEY = "coreSleep"
  const val UI_KEY = "coreUi"
  const val PEBBLE_KEY = "corePebble"
  const val DOWNLOAD_KEY = "coreDownload"
  const val PLAYER_KEY = "corePlayer"
  const val TTS_KEY = "coreTts"
  const val CAST_KEY = "coreCast"
  const val DEFAULTS_VERSION_KEY = "defaultsVersion"
  const val DEFAULTS_VERSION = 1

  /**
   * Read-aloud (EPUB) on Android is the core's, always: there is no switch, and a stored `coreRead` value is ignored (it is not a key of
   * [DEFAULTS]). The screen's own speech is for iOS and the browser only (utils/tts/readAloudSession.js). Reported to the JS side as the
   * `coreRead` flag, which is how utils/core/modules/readAloud.js knows the core owns the read-aloud.
   */
  const val READ_ALOUD_IN_CORE = true

  /** The debug override that used to choose the read-aloud path. Read only to tell an upgrade (see [readAloudWasOn]) */
  private const val LEGACY_READ_KEY = "coreRead"

  /**
   * The value of each switch when nothing was chosen. coreCast stays off: its player switch is answered asynchronously, but
   * preparePlayer (PlayerNotificationService "Cannot cast local media item") needs the switch to be done before it goes on,
   * and Cast cannot be tried on the emulator.
   */
  val DEFAULTS: Map<String, Boolean> = linkedMapOf(
    KEY to true, SLEEP_KEY to true, UI_KEY to true, PEBBLE_KEY to true, DOWNLOAD_KEY to true, PLAYER_KEY to true, TTS_KEY to true,
    CAST_KEY to false
  )

  /** The switch keys a stored preference file must lose before the defaults apply (values from an older defaults version) */
  fun staleKeys(stored: Map<String, *>): Set<String> {
    val version = (stored[DEFAULTS_VERSION_KEY] as? Int) ?: 0
    if (version >= DEFAULTS_VERSION) return emptySet()
    return DEFAULTS.keys.filter { stored.containsKey(it) }.toSet()
  }

  /** The switches from what is stored: a stale value is ignored, a missing one takes its default */
  fun resolve(stored: Map<String, *>): Map<String, Boolean> {
    val stale = staleKeys(stored)
    return DEFAULTS.mapValues { (k, def) -> if (k in stale) def else (stored[k] as? Boolean) ?: def }
  }

  @Volatile
  var coreSaver = false
    private set

  /** Phase 5: the core's sleep timer. Kotlin's SleepTimerManager is silent while on. */
  @Volatile
  var coreSleep = false
    private set

  /** Phase 6: the UI mirrors the device data the core saves (the `deviceChanged` event). */
  @Volatile
  var coreUi = false
    private set

  /** Phase 7: the Pebble watch logic runs in the core (utils/core/modules/pebble.js). Off: PebbleHost runs utils/pebble/hub.js as before. */
  @Volatile
  var corePebble = false
    private set

  /** Phase 8 (slice 1): the core decides the download part step, the retry counts and the free-space check. Off: DownloadItemManager's own rules */
  @Volatile
  var coreDownload = false
    private set

  /** Phase 9 (slice 1): the core decides the auto-rewind after a pause (utils/core/modules/player.js). Off: PlayerListener's own rule */
  @Volatile
  var corePlayer = false
    private set

  /** Phase 10 (slice B): the core decides the read-aloud's sleep timer (utils/core/modules/tts.js). Off: TtsService's own timer */
  @Volatile
  var coreTts = false
    private set

  /** Phase 10 (slice C1): the core decides the Cast player switch and the Cast device volume (utils/core/modules/cast.js). Off: Kotlin */
  @Volatile
  var coreCast = false
    private set

  /**
   * Upgrade only: the device had read-aloud on the core before the switch went (the debug override `coreRead` was on). Its core data is
   * then the newest, so the old native and screen values are not imported (utils/core/modules/readAloud.js start). Read once, at load.
   */
  @Volatile
  var readAloudWasOn = false
    private set

  private var loaded = false

  /** Reads the switches the first time only: a later call (CoreHost.start runs often) does not change them mid-process. */
  @Synchronized
  fun load(context: Context) {
    if (loaded) return
    loaded = true
    val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val stored = prefs.all
    val v = resolve(stored)
    val stale = staleKeys(stored)
    if ((stored[DEFAULTS_VERSION_KEY] as? Int ?: 0) < DEFAULTS_VERSION) {
      val edit = prefs.edit()
      stale.forEach { edit.remove(it) }
      edit.putInt(DEFAULTS_VERSION_KEY, DEFAULTS_VERSION).commit()
    }
    coreSaver = v.getValue(KEY)
    coreSleep = v.getValue(SLEEP_KEY)
    coreUi = v.getValue(UI_KEY)
    corePebble = v.getValue(PEBBLE_KEY)
    coreDownload = v.getValue(DOWNLOAD_KEY)
    corePlayer = v.getValue(PLAYER_KEY)
    coreTts = v.getValue(TTS_KEY)
    coreCast = v.getValue(CAST_KEY)
    readAloudWasOn = prefs.getBoolean(LEGACY_READ_KEY, false)
    android.util.Log.i("CoreSwitch", "switches (defaults v$DEFAULTS_VERSION, dropped ${stale.sorted()}): $v")
  }

  fun writeTts(context: Context, on: Boolean) = put(context, TTS_KEY, on)

  fun writeCast(context: Context, on: Boolean) = put(context, CAST_KEY, on)

  fun writeUi(context: Context, on: Boolean) = put(context, UI_KEY, on)

  fun writeSleep(context: Context, on: Boolean) = put(context, SLEEP_KEY, on)

  fun write(context: Context, on: Boolean) = put(context, KEY, on)

  fun writePebble(context: Context, on: Boolean) = put(context, PEBBLE_KEY, on)

  fun writeDownload(context: Context, on: Boolean) = put(context, DOWNLOAD_KEY, on)

  fun writePlayer(context: Context, on: Boolean) = put(context, PLAYER_KEY, on)

  /** A choice made now is a choice under the current defaults: the marker goes with it, so the next load keeps it */
  private fun put(context: Context, key: String, on: Boolean) {
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(key, on).putInt(DEFAULTS_VERSION_KEY, DEFAULTS_VERSION).commit()
  }
}
