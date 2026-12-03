#!/usr/bin/env bash
#
# Read-aloud crash e2e on the Android emulator (debug build, no server).
#
#   scripts/e2e/readaloud-watch-crash.sh [kill9|switch-off|renderer-crash] [--seconds N] [--no-install] [--out DIR]
#
# kill9           the main run: read-aloud with the core switch on, the process is hard-killed with `run-as <pkg> kill -9`
# switch-off      the same run with the core read-aloud switch OFF (the old path), same checks, same kill -9
# renderer-crash  `am crash` on the package: this only crashes the core's WebView renderer (CoreHost "renderer gone"); the process
#                 must stay alive, and the script records whether speech continues by itself (then the watch resume with the app open)
#
# Steps, each reported as PASS, FAIL or INFO with the numbers:
#   1 setup: install the debug APK (unless --no-install), switches (coreRead, traceSpeech), import the EPUB through the debug
#     receiver (the book id starts with "local", so the UI-open cleanup keeps its progress), force-stop, check pidof is empty
#   2 start read-aloud with the watch commands only (browse level 0, browse level 1, start book): the book plays
#   3 the run (default 300 s) with the screen off, no UI: the process is sampled every 30 s (CoreDebug readBack)
#   4 crash: kill -9 (kill9, switch-off) or am crash (renderer-crash). kill -9: pidof must be empty; whether it restarts by itself
#     is recorded. renderer-crash: the process must stay alive; whether speech continues by itself is recorded
#   5 saved state, store pulled with run-as right after the crash (app not started): the local ebook position 0..15 s behind the
#     last spoken sentence and never ahead; the session record 0..3 s behind; the percents within 1 point. The silent gap before the
#     crash must be at most the longest sentence gap seen plus 3 s (device clock; the host-device offset is measured at setup)
#   6 resume with the watch start (the app closed, or the app open after a renderer crash that stopped speech): the first spoken
#     sentence must be the saved one (or the next, never before it by more than 15 s of speech, and never the book's first
#     sentence); the saved place after the resume must not go back more than 15 s. Then the UI: the book is in the library once,
#     the session is at or after the saved place and not further ahead than the time since the resume allows (screenshot in the output dir)
#
# Requirements: adb, perl (timeout wrapper; macOS has no timeout), python3. The debug APK must be built:
#   npm run build:core && (cd android && ./gradlew assembleDebug)
# The EPUB fixture is utils/tts/golden/e2e/long-read-aloud.epub (pushed to /data/local/tmp/read-e2e-long.epub).
# The analysis is scripts/e2e/readaloud_analyze.py. Its device-free tests: python3 scripts/e2e/test_readaloud_analyze.py
#
# Device rules: the only serial used is emulator-5580. Any other serial, a phone or a non-emulator is refused. The script never
# opens the server, never sends anything to a server (the debug book has no server connection) and never shuts the emulator down.
# Exit status: 0 when every check passed, 1 when a check failed, 2 when the setup could not run.

set -uo pipefail
export PATH="${ANDROID_HOME:-$HOME/Library/Android/sdk}/platform-tools:$PATH"

MODE="${1:-kill9}"
shift || true
INSTALL=1
OUT=""
RUN_SECONDS=300
while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-install) INSTALL=0 ;;
    --out) OUT="${2:-}"; shift ;;
    --seconds) RUN_SECONDS="${2:-}"; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
case "$MODE" in
  kill9|switch-off|renderer-crash) ;;
  *) echo "mode must be kill9, switch-off or renderer-crash" >&2; exit 2 ;;
esac
[[ "$RUN_SECONDS" =~ ^[0-9]+$ ]] || { echo "--seconds must be a number" >&2; exit 2; }

SERIAL="emulator-5580"
PKG="com.selbereth.audiobookshelf.debug"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APK="$ROOT/android/app/build/outputs/apk/debug/app-debug.apk"
FIXTURE="$ROOT/utils/tts/golden/e2e/long-read-aloud.epub"
ANALYZER="$ROOT/scripts/e2e/readaloud_analyze.py"
DEVICE_EPUB="/data/local/tmp/read-e2e-long.epub"
SAMPLE_SECONDS=30

RUN_ID="$(date +%H%M%S)"
BOOK_ID="local-readE2E-$RUN_ID"
TITLE="ReadE2E$RUN_ID"
[[ -n "$OUT" ]] || OUT="$(mktemp -d "${TMPDIR:-/tmp}/readaloud-watch-crash.XXXXXX")"
mkdir -p "$OUT"
REPORT="$OUT/report.txt"
CAPTURE="$OUT/capture.txt"
: > "$REPORT"

RESULTS=()
FAILED=0
CAP_PID=""

say() { echo "$*" | tee -a "$REPORT"; }
check() { # status name detail
  local status="$1" name="$2" detail="$3"
  say "[$status] $name :: $detail"
  RESULTS+=("$status $name")
  [[ "$status" == "PASS" || "$status" == "INFO" ]] || FAILED=1
}
info() { say "[INFO] $1 :: $2"; }
die() { say "SETUP ERROR: $*"; exit 2; }

# adb with a timeout (macOS has no timeout command). The device is always named explicitly.
adb_s() { perl -e 'alarm shift; exec @ARGV or die "exec failed"' "${ADB_TIMEOUT:-60}" adb -s "$SERIAL" "$@"; }
core_cmd() { adb_s shell am broadcast -n "$PKG/com.audiobookshelf.app.core.CoreDebugReceiver" "$@" > /dev/null; }
pebble_cmd() { adb_s shell am broadcast -n "$PKG/com.audiobookshelf.app.pebble.PebbleDebugReceiver" "$@" > /dev/null; }
pid_of() { adb_s shell pidof "$PKG" 2> /dev/null | tr -d '\r' | awk '{print $1}'; }
now_f() { python3 -c 'import time; print("%.3f" % time.time())'; }
secs_until() { python3 -c 'import sys,time; print("%.3f" % max(0.0, float(sys.argv[1]) - time.time()))' "$1"; }
sleep_until() { sleep "$(secs_until "$1")"; }

stop_capture() {
  if [[ -n "$CAP_PID" ]]; then kill "$CAP_PID" 2> /dev/null; wait "$CAP_PID" 2> /dev/null; CAP_PID=""; fi
}
trap stop_capture EXIT

# Runs the analysis and reports each TSV line (STATUS, name, detail) as a check. Process substitution keeps the checks in this shell.
analyze() { # analyzer args...
  local status name detail
  while IFS=$'\t' read -r status name detail; do
    [[ -n "$status" ]] || continue
    check "$status" "$name" "$detail"
  done < <(python3 "$ANALYZER" "$@" 2>&1 | tee -a "$OUT/analysis.tsv")
}

# ---------- device guards ----------
guard_device() {
  adb devices | awk 'NR>1 && $2=="device" {print $1}' | grep -q "^${SERIAL}$" || die "$SERIAL is not attached in the device state"
  [[ "$SERIAL" == emulator-* ]] || die "refusing a non-emulator serial"
  [[ "$(adb_s shell getprop ro.kernel.qemu | tr -d '\r')" == "1" ]] || die "$SERIAL is not an emulator (ro.kernel.qemu)"
  [[ "$(adb_s shell getprop sys.boot_completed | tr -d '\r')" == "1" ]] || die "$SERIAL has not finished booting"
}

# ---------- watch helpers ----------
# the number of browse answers the watch has logged so far (the phone logs each answer it would send)
answer_count() { adb_s logcat -d -v epoch -s PebbleListenerService:I | grep -c 'Not connected to the Pebble app'; }

# one browse page: the list total, then the page's labels, one per line. The page is the answer logged after this request.
browse_page() { # level shelf item
  local before i
  before="$(answer_count)"
  pebble_cmd --ei command 8 --ei level "$1" --ei shelf "$2" --ei item "$3"
  for i in $(seq 1 20); do
    [[ "$(answer_count)" -gt "$before" ]] && break
    sleep 0.5
  done
  adb_s logcat -d -v epoch -s PebbleListenerService:I | grep 'Not connected to the Pebble app' | tail -1 | python3 -c '
import json, sys
line = sys.stdin.read()
prefix = "Not connected to the Pebble app: "
if prefix not in line:
    sys.exit(1)
d = {k: v for k, t, v in json.loads(line.split(prefix, 1)[1].strip())}
print(int(d.get(15, 0)))
for label in str(d.get(13, "")).split("\n"):
    print(label)
'
}

# the index of TITLE in the list at LEVEL (of SHELF). The watch shows LIST_PAGE_SIZE rows a page and at most 30 rows in all, so
# every page is read. A title that is not among the rows fails with the reason (a full list hides the new book).
find_in_list() { # level shelf title
  local level="$1" shelf="$2" title="$3" item=0 lines total n label
  while :; do
    lines="$(browse_page "$level" "$shelf" "$item")" || return 1
    total="$(printf '%s\n' "$lines" | sed -n 1p)"
    n=0
    while IFS= read -r label; do
      if [[ "$label" == "$title" ]]; then echo $((item + n)); return 0; fi
      n=$((n + 1))
    done < <(printf '%s\n' "$lines" | sed -n '2,$p')
    item=$((item + 5))
    [[ $item -ge $total || $n -eq 0 ]] && break
  done
  if [[ "${total:-0}" -ge 30 ]]; then
    echo "$title is not in the watch list: the list is full (30 rows, the most the watch shows). Leftover readE2E debug books fill it: remove them in the app (this script never clears the app)" >&2
  else
    echo "$title is not in the watch list ($total rows read)" >&2
  fi
  return 1
}

# the watch start: browse the shelves, the book's shelf, the book, then start it (format 255 = ask)
watch_start() {
  local shelf item
  shelf="$(find_in_list 0 0 "Downloaded")" || { echo "no Downloaded shelf in the watch list" >&2; return 1; }
  item="$(find_in_list 1 "$shelf" "$TITLE")" || return 1
  echo "watch: shelf $shelf item $item"
  pebble_cmd --ei command 9 --ei shelf "$shelf" --ei item "$item" --ei format 255
}

# the last readBack session line (CoreDebug), as key=value text
last_session_line() {
  adb_s logcat -d -v epoch -s CoreDebug:I | grep 'readBack session' | tail -1
}

# waits until the core reports the book as playing
wait_playing() {
  local i line
  for i in $(seq 1 30); do
    core_cmd --es action readBack --es id "$BOOK_ID"
    sleep 2
    line="$(last_session_line)"
    if [[ "$line" == *"playing=true"* && "$line" == *"localLibraryItemId=$BOOK_ID"* ]]; then return 0; fi
  done
  return 1
}

pull_db() { # DEST
  local dest="$1" f
  mkdir -p "$dest"
  for f in core-store.db core-store.db-wal core-store.db-shm; do
    rm -f "$dest/$f"
    adb_s exec-out run-as "$PKG" cat "databases/$f" > "$dest/$f" 2> /dev/null || rm -f "$dest/$f"
  done
  [[ -s "$dest/core-store.db" ]]
}

# =====================================================================
say "readaloud-watch-crash e2e: mode=$MODE seconds=$RUN_SECONDS run=$RUN_ID book=$BOOK_ID out=$OUT"
guard_device

# ---------- step 1: setup, import, process gone ----------
say ""
say "== step 1: setup, switches, import, process gone =="
if [[ $INSTALL == 1 ]]; then
  [[ -f "$APK" ]] || die "no debug APK at $APK (build it first)"
  adb_s install -r "$APK" > "$OUT/install.txt" 2>&1 || die "install failed, see $OUT/install.txt"
fi
adb_s push "$FIXTURE" "$DEVICE_EPUB" > /dev/null 2>&1 || die "could not push the EPUB fixture"
adb_s shell dumpsys deviceidle whitelist "+$PKG" > /dev/null 2>&1
adb_s shell am force-stop "$PKG"
sleep 2
[[ -z "$(pid_of)" ]] || die "the app process is still running after force-stop"

# clock offset, host minus device: the device writes probe lines with `log`, the host brackets each one with its own clock. The
# analysis works on device times (the logcat epoch), so every host time it is given is converted with this offset.
measure_offset() {
  local probes="$OUT/clock-probes.txt" clock_log="$OUT/clock-log.txt" i h1 h2
  : > "$probes"
  for i in 1 2 3 4 5 6; do
    h1=$(now_f)
    adb_s shell log -t ReadE2EClock -p i "readE2EProbe-$RUN_ID-$i" > /dev/null 2>&1
    h2=$(now_f)
    echo "$i $h1 $h2" >> "$probes"
  done
  sleep 1
  adb_s logcat -d -v epoch -s ReadE2EClock:I > "$clock_log" 2>&1
  python3 "$ANALYZER" clock "$probes" "$clock_log" "readE2EProbe-$RUN_ID-"
}
if ! OFFSET="$(measure_offset)" || [[ -z "$OFFSET" ]]; then
  die "could not measure the host-device clock offset (see $OUT/clock-log.txt)"
fi
check INFO "clock offset (host minus device)" "$OFFSET s, from the probes in $OUT/clock-probes.txt"

# logcat capture from here on (the epoch times are the device clock)
adb_s logcat -c
adb -s "$SERIAL" logcat -v epoch -s CoreHost:I CoreDebug:I PebbleListenerService:I PebbleDebug:I AndroidSpeech:I TtsHeadless:I AbsTts:I SilentAudio:I > "$CAPTURE" 2>&1 &
CAP_PID=$!

if [[ "$MODE" == "switch-off" ]]; then
  core_cmd --es action coreRead --ez on false
else
  core_cmd --es action coreRead --ez on true
fi
core_cmd --es action traceSpeech --ez on true

# The import starts the process (no UI). It is synchronous in the debug receiver and answers with "importBook saved"
core_cmd --es action importBook --es path "$DEVICE_EPUB" --es id "$BOOK_ID" --es title "$TITLE"
imported=0
# 180 s: the host is shared and under load (the import is synchronous in the debug receiver)
for i in $(seq 1 180); do
  if grep -q "importBook saved id=$BOOK_ID" "$CAPTURE" 2> /dev/null; then imported=1; break; fi
  sleep 1
done
if [[ $imported == 1 ]]; then
  check PASS "import the EPUB through the debug receiver" "book $BOOK_ID saved (local id, so the UI-open cleanup keeps its progress)"
else
  check FAIL "import the EPUB through the debug receiver" "no 'importBook saved' within 60 s"
fi

adb_s shell am force-stop "$PKG"
sleep 2
gone_pid="$(pid_of)"
if [[ -z "$gone_pid" ]]; then
  check PASS "app process gone before the start" "pidof $PKG is empty after force-stop; no activity was started (no UI)"
else
  check FAIL "app process gone before the start" "pidof $PKG = $gone_pid after force-stop"
fi
if adb_s logcat -d -v epoch -s ActivityManager:I | grep -q "cmp=$PKG/.*MainActivity"; then
  check FAIL "no UI opened before the start" "a MainActivity start was seen in ActivityManager"
else
  check PASS "no UI opened before the start" "no MainActivity start in ActivityManager"
fi

# ---------- step 2: watch start only ----------
say ""
say "== step 2: start read-aloud with the watch commands only =="
START_SENT=$(now_f)
if ! watch_start > "$OUT/watch-start.txt" 2>&1; then
  check FAIL "watch start answers and the book starts" "$(cat "$OUT/watch-start.txt")"
  stop_capture
  say "RESULT: FAILED (the watch could not start the book)"
  exit 1
fi
if wait_playing; then
  SPEECH_START=$(now_f)
  check PASS "watch start: read-aloud plays the book" "playing=true for $BOOK_ID $(python3 -c "print(round($SPEECH_START - $START_SENT, 1))") s after the start command; process $(pid_of)"
else
  check FAIL "watch start: read-aloud plays the book" "no playing session for $BOOK_ID within 60 s: $(last_session_line)"
  stop_capture
  say "RESULT: FAILED"
  exit 1
fi
sleep 5

# ---------- step 3: the run, screen off, no UI ----------
say ""
say "== step 3: $RUN_SECONDS s with the screen off, sampling every $SAMPLE_SECONDS s =="
adb_s shell input keyevent 223
sleep 2
wake="$(adb_s shell dumpsys power | tr -d '\r' | grep -m1 -o 'mWakefulness=[A-Za-z]*')"
if [[ "$wake" == "mWakefulness=Asleep" || "$wake" == "mWakefulness=Dozing" ]]; then
  check PASS "screen off during the run" "$wake"
else
  check FAIL "screen off during the run" "$wake"
fi
samples=$(( RUN_SECONDS / SAMPLE_SECONDS ))
alive_samples=0
for k in $(seq 1 "$samples"); do
  sleep_until "$(python3 -c "print($SPEECH_START + $k * $SAMPLE_SECONDS)")"
  core_cmd --es action readBack --es id "$BOOK_ID"
  [[ -n "$(pid_of)" ]] && alive_samples=$((alive_samples + 1))
  sleep 1
  say "sample t=$(( $(python3 -c 'import time; print(int(time.time()))') - ${SPEECH_START%.*} )) s: $(last_session_line | sed 's/.*CoreDebug: //' | cut -c1-200)"
done
sleep_until "$(python3 -c "print($SPEECH_START + $RUN_SECONDS)")"
if [[ $alive_samples -eq $samples ]]; then
  check PASS "app process alive through the run (no UI)" "$alive_samples of $samples samples found the process"
else
  check FAIL "app process alive through the run (no UI)" "only $alive_samples of $samples samples found the process"
fi

# ---------- step 4: crash ----------
say ""
say "== step 4: crash ($MODE) =="
cp "$CAPTURE" "$OUT/capture-before-crash.txt"
CRASH_T=$(now_f)
DB_CRASH="$OUT/db-after-crash"
if [[ "$MODE" == "renderer-crash" ]]; then
  adb_s shell am crash "$PKG" > /dev/null 2>&1
  sleep 10
  if [[ -n "$(pid_of)" ]]; then
    check PASS "process alive after the renderer crash (am crash)" "pidof $PKG = $(pid_of), so am crash crashed the renderer only"
  else
    check FAIL "process alive after the renderer crash (am crash)" "pidof $PKG is empty: the whole process died"
  fi
else
  victim="$(pid_of)"
  adb_s shell run-as "$PKG" kill -9 "$victim" > /dev/null 2>&1
  dead=0
  for i in $(seq 1 20); do
    if [[ -z "$(pid_of)" ]]; then dead=1; break; fi
    sleep 0.5
  done
  if [[ $dead == 1 ]]; then
    check PASS "app process dead after run-as kill -9" "pid $victim gone, pidof $PKG empty $(python3 -c "print(round($(now_f) - $CRASH_T, 1))") s after the command"
  else
    check FAIL "app process dead after run-as kill -9" "pidof $PKG still $(pid_of)"
  fi
fi
# the store is pulled before anything starts the app again
if pull_db "$DB_CRASH"; then
  check PASS "core-store.db pulled with run-as right after the crash" "$(ls "$DB_CRASH" | tr '\n' ' ')"
else
  check FAIL "core-store.db pulled with run-as right after the crash" "could not read databases/core-store.db"
fi

if [[ "$MODE" == "renderer-crash" ]]; then
  sleep 40
else
  sleep 15
  if [[ -n "$(pid_of)" ]]; then
    info "auto-restart" "pidof $PKG = $(pid_of) about 15 s after the kill: the process came back by itself"
  else
    info "auto-restart" "no process 15 s after the kill: it was not restarted by itself"
  fi
fi
sleep 5
cp "$CAPTURE" "$OUT/capture-after-crash.txt"
rw_line="$(grep -m1 'renderer gone' "$OUT/capture-after-crash.txt" | sed 's/^ *//' | cut -c1-160)"
info "renderer" "${rw_line:-no 'renderer gone' line in the capture}"

analyze crash "$OUT/capture-after-crash.txt" "$DB_CRASH" "$BOOK_ID" "$CRASH_T" "$OUT/crash.json" "$OFFSET"

if [[ "$MODE" == "renderer-crash" ]]; then
  # the silent gap from the 'renderer gone' line to the first speech; 1 when speech went on by itself (no watch command needed)
  analyze renderer "$OUT/capture-after-crash.txt" "$CRASH_T" "$OFFSET"
  SPEECH_BY_ITSELF="$(python3 "$ANALYZER" renderer-speech "$OUT/capture-after-crash.txt" "$CRASH_T" "$OFFSET" 2> /dev/null)" || SPEECH_BY_ITSELF=0
  [[ "$SPEECH_BY_ITSELF" == 1 ]] || SPEECH_BY_ITSELF=0
else
  SPEECH_BY_ITSELF=0
fi

# ---------- step 6: resume with the watch, then the UI ----------
say ""
say "== step 6: resume with the watch command, then the UI =="
if [[ "$MODE" == "renderer-crash" && $SPEECH_BY_ITSELF == 1 ]]; then
  info "step 6 resume" "skipped: speech continued by itself after the renderer crash, so there is nothing to resume"
  RESUME_CHECK=0
else
  RESUME_CHECK=1
  if [[ -n "$(pid_of)" ]]; then
    info "app state before the resume" "process $(pid_of) is running (the resume is then a watch start with the app open)"
  else
    check PASS "app closed before the resume" "pidof $PKG empty"
  fi
  adb -s "$SERIAL" logcat -v epoch -s CoreHost:I CoreDebug:I PebbleListenerService:I PebbleDebug:I AndroidSpeech:I TtsHeadless:I AbsTts:I SilentAudio:I > "$OUT/capture-resume.txt" 2>&1 &
  CAP_PID=$!
  RESUME_T=$(now_f)
  if watch_start > "$OUT/watch-resume.txt" 2>&1 && wait_playing; then
    check PASS "watch resume starts the saved book" "playing again $(python3 -c "print(round($(now_f) - $RESUME_T, 1))") s after the command"
  else
    check FAIL "watch resume starts the saved book" "$(cat "$OUT/watch-resume.txt" 2>/dev/null) $(last_session_line)"
  fi
  sleep 25
  pull_db "$OUT/db-after-resume" > /dev/null 2>&1 || info "store after resume" "could not be pulled"
  analyze resume "$OUT/capture-resume.txt" "$OUT/crash.json" "$RESUME_T" "$OFFSET" "$OUT/db-after-resume" "$OUT/capture-after-crash.txt" "$BOOK_ID"
  pebble_cmd --ei command 1
  sleep 3
  stop_capture
fi

if [[ $RESUME_CHECK == 1 || "$MODE" == "renderer-crash" ]]; then
  adb_s shell input keyevent 224
  adb_s shell am start -n "$PKG/com.audiobookshelf.app.MainActivity" > "$OUT/ui-start.txt" 2>&1
  sleep 25
  adb_s exec-out screencap -p > "$OUT/ui.png" 2> /dev/null
  info "UI screenshot" "$OUT/ui.png"
  core_cmd --es action readBack --es id "$BOOK_ID"
  sleep 2
  pull_db "$OUT/db-after-ui" > /dev/null 2>&1 || info "store after UI" "could not be pulled"
  # the session place is measured from the watch resume, or from the 'renderer gone' line when speech went on by itself
  if [[ $RESUME_CHECK == 1 ]]; then UI_CAP="$OUT/capture-resume.txt"; UI_REF="$RESUME_T"; else UI_CAP="$OUT/capture-after-crash.txt"; UI_REF="renderer"; fi
  analyze ui "$OUT/db-after-ui" "$BOOK_ID" "$TITLE" "$OUT/crash.json" "$UI_CAP" "$UI_REF" "$OFFSET"
  say "after UI open: $(last_session_line | sed 's/.*CoreDebug: //' | cut -c1-200)"
fi
stop_capture

say ""
if [[ $FAILED == 0 ]]; then
  say "RESULT: PASS (${#RESULTS[@]} checks) mode=$MODE out=$OUT"
  exit 0
fi
say "RESULT: FAILED mode=$MODE out=$OUT"
exit 1
