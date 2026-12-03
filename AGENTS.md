# Agent instructions: audiobookshelf-app (Selbershelf)

The app is Selbershelf, a fork of the Audiobookshelf app: Nuxt 2 / Vue 2 inside Capacitor, with native Android (Kotlin) and iOS (Swift).
Min iOS is 15.0 (`ios/App/Podfile:3`). Keep it as low as the dependencies allow; do not raise it.

## The architecture rule

There is one owner of all logic and state: the JS core in `utils/core/`. Android, iOS and the Vue screens only report facts and run commands.
Native code sends all of its information to the core.

- **Core (`utils/core/`)**: plain JS, no Vue, no Vuex. It decides everything: what is saved and synced (progress, sessions, listening time),
  the sleep timer, download decisions, the read-aloud session, the Pebble watch logic. `core.js` wires the modules (`createCore`), `bridge.js`
  is the protocol, `entry.js` is the Android page wiring (it also loads the EPUB bundle through `document`).
- **Native connectors** (Android `android/app/src/main/java/com/audiobookshelf/app/core/*Connector.kt`, iOS `ios/App/App/core/CoreConnectors.swift`
  and `PlayerConnector.swift`): call a platform API and return JSON or report an event. They never choose, retry, merge, schedule, count or
  compute times. Native logic is allowed only where JavaScript cannot do it (the platform API itself: playback, files, keychain).
- **Screens** (`pages/`, `components/`, `store/`, `plugins/`): show state and call the core. They do not save or sync progress or sessions.
- No new copy of a core decision in native code or in a screen.

The bridge (`utils/core/bridge.js`): `native.call(connector, method, args)` is a call down (a promise); `on(connector, event, handler)` takes events
up, each stamped with the time it happened natively; `serve(connector, method, fn)` answers calls up that native waits for, with a timeout.
Native queues events while the core page starts or restarts and replays them in order.

## Where things run

**Android**: `CoreHost.kt` loads `http://localhost/core/index.html` in a hidden WebView, assets from `android/app/src/main/assets/core/`
(`bundle.js` from `utils/core/entry.js`, `ebook-bundle.js` from `ebookEntry.js`). It starts with the process. `CoreHost.start` has no switch:
**there is no toggle that turns the Android core off**. Registered connectors (`CoreHost.registerDefaults`): `http`, `wake`, `timer`, `system`,
`player`, `tts`, `readAloud`, `pebble`, `ui`, `store`, `secure`, `files`, `book`, `device`, `sensor`, `feedback`.
Both web views handle a crashed renderer: `MainActivity.kt` (`onRenderProcessGone`) and `CoreHost.kt`. Keep both.

**iOS**: `ios/App/App/core/CoreHost.swift` runs the same bundle in JavaScriptCore (`public/core-ios/bundle.js`, built by `npm run build:core-ios`
into the ignored `dist/`). Registered connectors (`CoreConnectors.swift`, the list near the end): `http`, `store`, `secure`, `system`, `timer`,
`ui`, `files`, `device`, `wake` (a stub that answers "not on iOS yet"), `player`, `sensor`, `feedback`, `readAloud` (`ReadAloudConnector.swift`), `tts`
(`TtsConnector.swift`, only `pause`), `book` (`BookConnector`: an EPUB for read-aloud, downloaded or server). No `pebble` connector.
`system.saverActive` is acknowledged (iOS has no native health check). `tts.getSnapshot`, `tts.getRate` and `tts.updateSnapshot` answer
"not on iOS yet" (see the list below).

**Modules** (`utils/core/modules/`): `saver` (progress saving, listening time), `progress`, `sync`, `db` + `dbRules`, `api`, `server`, `tick`,
`sleep`, `tts`, `ttsChunks`, `ttsSentences`, `ttsProgress`, `readAloud` + `ebookSentences`, `downloads`, `player`, `cast`, `pebble`, `oldData`,
`diagnostics`, `book`.

**Screens call the core** through `plugins/capacitor/AbsCore.js`: `callCore(method, args)` and `onCore(handler)`. `readAloud.js` `serveUi()`
(line ~1048) registers the `readAloud.*` commands the screen uses. With `coreRead` off every one answers `{off: true}` and the screen keeps its own
read-aloud.

## Adding a feature

1. **Logic**: a module `utils/core/modules/<name>.js`, a factory that takes `(bridge, deps)`, wired in `createCore` (`utils/core/core.js`).
2. **Native facts**: if the module needs a platform API, add a method to an existing connector or a new `<Name>Connector.kt`, and register it in
   `CoreHost.registerDefaults`. On iOS add it in `CoreConnectors.swift`, or answer `not on iOS yet`.
3. **Native primitive**: one API call, JSON back. No decisions.
4. **Screen**: `callCore('<method>', args)` / `onCore(handler)` in `plugins/capacitor/AbsCore.js`. The screen shows the answer.
5. **Switch** (only when the core replaces a Kotlin path): a key in `CoreSwitch.kt` (`DEFAULTS`, `load`, a `write` function) and a
   `debug` case in `CoreDebugReceiver.kt`; on iOS a name in `CoreSwitch` (`CoreConnectors.swift`). The old path stays until its switch is removed.
6. **Tests**: `utils/core/<name>.test.js` (`npm run test:core` runs every `utils/core/*.test.js`). A Kotlin decision also gets a unit test in
   `android/app/src/test/`.
7. **Bundles**: `npm run build:core` (or `npm run sync`), then commit the rebuilt `android/app/src/main/assets/{core,pebble-hub,tts-headless}/`
   (tracked). `dist/` is generated and ignored.

**Example: auto-rewind after a pause** (Phase 9, slice 1). Logic: `utils/core/modules/player.js` (ported from `PlayerListener.kt`; the header
cites the source lines). It calls the `player` connector (`getState`, `seekBackward`, in `PlayerConnector.kt`) and gets `player/state` events.
Switch: `corePlayer` (`CoreSwitch.kt`; always on on iOS). Test: `utils/core/player.test.js`. Per the header of `player.js`, `PlayerListener`
does not seek back while the switch is on, so the seek is not done twice.

## Switches

**Android** (`CoreSwitch.kt`, `DEFAULTS`). Read once per process; a change written by the debug receiver applies at the next start of the app.

| Switch | Default | Core does | Kotlin path when off |
|---|---|---|---|
| `coreSaver` | on | progress saving and session sync (`saver.js`) | `MediaProgressSyncer.kt` |
| `coreSleep` | on | sleep timer (`sleep.js`) | `SleepTimerManager.kt` |
| `coreUi` | on | UI mirrors device data (`db.js` start) | the old UI load |
| `corePebble` | on | watch logic in `pebble.js` (runs `utils/pebble/hub.js`) | `PebbleHost` runs `hub.js` in a hidden page |
| `coreDownload` | on | download part step, retries, free-space check (`downloads.js`) | `DownloadItemManager.kt` |
| `corePlayer` | on | auto-rewind after a pause (`player.js`) | `PlayerListener.kt` |
| `coreTts` | on | read-aloud sleep timer (`tts.js`) | `TtsService.kt` |
| `coreCast` | **off** | Cast player switch and device volume (`cast.js`) | Kotlin. Off on purpose: `CoreSwitch.kt` says the switch must be done before `preparePlayer` goes on, and the player switch is answered asynchronously |
| `coreRead` | **off** | read-aloud session (`readAloud.js`) | `TtsController.kt` and `utils/tts/ttsSession.js` |

`coreRead` on also routes the watch's read-aloud to the core (`CoreSwitch.pebbleRunsInCore`).

**iOS** (`CoreConnectors.swift`, `CoreSwitch`): `core.<name>` in UserDefaults, default off, read once per process (`freeze()`). Switchable:
`coreSleep`, `coreUi`, `corePebble`, `coreDownload`, `coreCast`, `coreRead`. Always on, not switches: `coreSaver`, `corePlayer`. No `coreTts`.
`coreRead` on iOS also needs the screen's constant `IOS_USES_CORE_READ_ALOUD` (`utils/tts/readAloudSession.js`), which is **on**. The screen then asks
the core for `coreRead`; with the switch off (the default) the screen still keeps the old path, so a fresh install reads aloud the old way until
`core.coreRead` is set (`defaults write`, or `-core.coreRead YES` at launch).

## Not in the core yet (do not assume the migration is finished)

- **Read-aloud (EPUB) runs the old path while `coreRead` is off, which is the default**: `utils/tts/ttsSession.js` in the UI, `TtsController.kt`,
  `TtsService.kt`, and the hidden page `utils/tts/headless` (`TtsHeadless.kt`). `readAloud.js` is the new one.
- **Hidden pages**: `pebble-hub` (`PebbleHost.kt`, `utils/pebble/entry.js`) runs the watch logic while `corePebble` is off and `coreRead` is off.
  `tts-headless` runs the old read-aloud.
- **Progress writes outside the core**: `utils/ownership-allowlist.json` lists 21 groups (32 lines), each with a reason: the readers (`EpubReader`,
  `PdfReader`, `ComicReader`), `ItemMoreMenuModal`, the podcast episode rows and page, `plugins/db.js`, `utils/ebookProgress.js`,
  `utils/tts/ttsSession.js`, and native `MediaProgressSyncer.kt`, `DbManager.kt`, `AudioPrimitives.kt`, `TtsHeadless.kt`, iOS `AbsDatabase.swift`.
  The list only shrinks.
- **iOS**: the switches above are off unless set. Read-aloud is the core's when `IOS_USES_CORE_READ_ALOUD` is on and `coreRead` is set; otherwise the old
  path runs (`AbsTts.swift`). No watch on iOS (no `pebble` connector). EPUB reading is not offered (`entry.js`: the iOS core has no document to
  load the bundle).
- **iOS read-aloud, what is not answered yet** (the rest of the read-aloud connectors are answered): `tts.getSnapshot` and `tts.getRate`
  (the one-time import of the old native snapshot in `readAloudImport.js` waits and marks nothing done, so no old data is imported on iOS);
  `tts.updateSnapshot` (only `ttsProgress.js`, which listens to `tts/sentenceDone`; iOS never emits that, so it is not called). Speed changes
  made outside the app do not reach the core (`readAloud/rate` is Android-only; iOS has no native speed control).
- **iOS server books for read-aloud** (`BookConnector.serverBook`): a server book is downloaded to `caches/book-server` (not the user's
  downloads). Reused on the next open (`If-None-Match` / `If-Modified-Since`, a 304 keeps the copy), replaced when the server file changed,
  written to `.part` and moved in only when complete, the newest 5 kept (a book open is never removed). Offline: the copy is used, or the open
  fails with "not saved on this device". A 401 answers `unauthorized`; the core refreshes the login (`book.js`) and asks again. Tokens are
  sent in the header only and never logged.
- **Not a switch**: the old paths listed above still exist and run whenever their switch is off.

Do not add logic to an old path. If one must change, say why in the commit message and in the report.

## Invariants (the code and the tests enforce them; keep them)

- **A resume never moves a saved position back.** `readAloud.js` `restartNative`: a saved place that cannot be found sends nothing and throws
  (native would otherwise speak the book from its top and the saved place would move back). `ttsProgress.js` `writeReadingPosition` skips
  a write when the saved progress is newer than the sentence. Test: `readAloud.test.js` "an older position never moves a newer device progress
  back". **Gap**: no unit test covers the not-found branch; only the device run `scripts/e2e/readaloud-watch-crash.sh` step 6 checks it.
- **Progress is saved with the app closed or started from the watch.** `ttsProgress.js` saves every finished sentence while the screen is frozen
  (the watch resumes from it). `saver.js` saves player progress on each tick (`tick.js`). Local and server progress use the newer-wins rule
  (`dbRules.isServerProgressNewer`, `sync.js`, `db.js`).
- **Listening time counts each listened second once** (`saver.js` header; `saver.test.js`). `legacyTimeListening` reproduces the old Kotlin count.

## Build and run

```sh
npm run sync          # build:tts-headless, build:pebble-hub, build:core, nuxt generate, build:core-ios, cap sync
```

- Android debug APK (`applicationIdSuffix .debug`, `build.gradle:66`, so package `com.selbereth.audiobookshelf.debug`):
  `cd android && JAVA_HOME=/opt/homebrew/opt/openjdk@21 ./gradlew :app:assembleDebug`. Needs JDK 21: the default JDK 25 cannot run Gradle 8.11.
- iOS: `xcodebuild -workspace ios/App/App.xcworkspace -scheme App -configuration Debug -destination 'id=<simulator>' build`.
- Node dependencies in a worktree: clone with `cp -Rc`, do not symlink (Nuxt writes its cache into `node_modules`).
- Debug builds take commands through `CoreDebugReceiver`: `adb shell am broadcast -n <pkg>/com.audiobookshelf.app.core.CoreDebugReceiver --es action <name>`.
  Actions include `start`, `stop`, `ping`, `crash`, `timers`, `cors`, `emit`, `readBack`, `logs`, `flags`, and each switch name with `--ez on true|false`.

## Saved logs (read these first when the user reports something that already happened)

The Android app writes its own log: `/sdcard/Android/data/<package>/files/logs/abs-YYYY-MM-DD.log` (`DebugLog.kt`). Finished days are gzipped;
7 days are kept (`DebugLogRulesTest.kt`). Read it with `adb shell cat`, not from a live `logcat -d`, which has usually wrapped.
Keep copies outside the repo and do not paste tokens.

## Tests

- `npm run test:js`: `utils/*.test.js` and `utils/tts/*.test.js` (8 files), including `ownership.test.js`. Node, bundled with esbuild.
- `npm run test:core`: `utils/core/*.test.js` and `utils/pebble/*.test.js` (25 files). New core logic gets a test here. The fake transport is in
  `bridge.test.js` (`fake()`).
- `npm run test:golden`: read-aloud sentence extraction against `golden.json` on headless Chrome (set `CHROME_BIN` if it is not found).
  Use `-- --update` only when a change of output is intended, and review the diff.
- `python3 scripts/e2e/test_readaloud_analyze.py`: device-free tests of the e2e analysis.
- Android unit tests: `cd android && JAVA_HOME=/opt/homebrew/opt/openjdk@21 ./gradlew :app:testDebugUnitTest` (`android/app/src/test`, 12 Kotlin files).
- iOS unit tests: target `AudiobookshelfUnitTests` in `ios/App/App.xcodeproj`, run through the `App` scheme. Server books use a stubbed
  `URLProtocol` (`BookStubProtocol`, `BookConnectorTests.swift`); no real server is needed.
- Device e2e: `scripts/e2e/readaloud-watch-crash.sh [kill9|switch-off|renderer-crash]`. It runs only on `emulator-5580`, needs a built debug APK,
  and refuses any other serial.

## Devices and verification

- Emulators are for tests only. Never use the physical phone unless the user asks in this session.
- Say what was verified and how (the command, the screenshot, the log line), and what was not run. Do not claim a device result from an emulator run.
- Reproduce a bug first (the saved logs, a measurement), then change the code, then run the same check again.
- Do not download large things (JDKs, models, SDKs) without asking: the user is sometimes on a phone hotspot.
- Do not delete or edit books on a server.
- Remove temporary logging before finishing.

## Git

- Feature and bug-fix work goes on its own branch, merged into `master` with `--no-ff` only when asked. Never commit feature work straight to `master`.
- Never commit or push unless asked. Never run `ssh`.
- Prefer new files. When a shared file must change (`android/app/build.gradle`, `AndroidManifest.xml`, `MainActivity.kt`, `AudioPlayer.vue`),
  keep the edit small.

## Pebble watch (phone side)

The watch app is a separate repo, `selbershelf-pebble`. It only sends commands and shows what the phone sends.
The meaning of every message is in `utils/pebble/protocol.js` (keys, commands, states, `WATCHAPP_UUID`) and in the core. Watch logic is in
`utils/pebble/hub.js`, shared by `pebble.js` (core) and `entry.js` (the hidden page). Its primitives are listed at the top of `hub.js`.

- Android transport: `android/app/src/main/java/com/audiobookshelf/app/pebble/`: `PebbleListenerService.kt` (PebbleKit 2 messages in and out),
  `PebbleHost.kt` (the hidden page, used while `corePebble` and `coreRead` are off), `CorePebble.kt` (the core, when they are on),
  `PebbleProtocol.kt` (the UUID and the numbers), `PebblePrimitives.kt`, `AudioPrimitives.kt`, `TtsPrimitives.kt`.
- iOS has no Pebble code.
- Keep in sync with the watch repo: the UUID (`protocol.js` and the watch `package.json` `uuid`), the message keys (`protocol.js` `KEY` and the watch
  `messageKeys`), the command and state numbers (`protocol.js` `CMD` and `STATE`, and the `CMD_*`/`STATE_*` defines in the watch `src/c/main.c`),
  and the Android app ids (the watch `companionApp.android.apps`, debug id first).
- Chapter skip (commands 10 and 11) and volume boost (12 up, 13 down, 5 dB steps, 0 to 40): the hub (`hub.js`) decides; the audiobook seeks
  the player, read aloud goes to the core session (`tts.skipChapter` and `ttsSession` on the old path). The boost is the device setting
  `volumeBoost` in the core db. Tested in `utils/core/pebble.test.js` and `utils/pebble/regression.test.js`.
- Try the phone side without a watch: `adb shell am broadcast -n <pkg>/com.audiobookshelf.app.pebble.PebbleDebugReceiver --ei command <n>`
  (0 hello, 1 play or pause, 2 skip ahead, 3 skip back, 4 and 5 volume, 6 and 7 speed, 8 browse, 9 start a book, 10 and 11 chapter,
  12 and 13 boost; the receiver sends any number as the command, `PebbleDebugReceiver.kt`).
- The Pebble Core app binds to `PebbleListenerService` only when the watch app opens, which starts this app's process when it is closed. Android 12+
  does not let a background app start the foreground service (`ReadAloudConnector.kt`, line 74), so a start from the watch must handle that.
