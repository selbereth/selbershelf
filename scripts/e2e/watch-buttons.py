#!/usr/bin/env python3
"""
Watch buttons on the Android emulator (debug build, no server): chapter next (command 10), chapter previous (11), volume boost
up (12) and down (13), and the status reply (0, hello), for read-aloud (EPUB) and for an audiobook, in four app states:

  a  playing, UI closed (no activity)
  b  paused
  c  playing, the app swiped away from recents (UI opened, home, recents swipe; not force-stop; read-aloud pauses, audiobook plays on)
  d  process gone (am force-stop), playing before

and the swipe rerun: read-aloud, paused, swiped away, reopened, play.

  python3 scripts/e2e/watch-buttons.py --setup --epub EPUB --audio M4A      # switches, imports (debug receivers), force-stop
  python3 scripts/e2e/watch-buttons.py --out DIR [--scenarios audio:a,epub:b] [--swipe-rerun] [--paragraphs] [--last-used]

The never-read check (--fresh): utils/tts/golden/e2e/long-read-aloud.epub is imported as a new book (no progress) for each state, and
started from the watch with the app closed, and with the app open then sent home. It starts from the beginning of the book.

The last-used checks (--last-used, --scenarios "" to run only them): audiobook and read-aloud in both orders; the watch's status
shows the book used last, and play/pause acts on it, in playing, paused, UI opened and closed, swiped away and force-stopped.

The watch's messages are the debug PebbleDebugReceiver (command N); each reply is the phone's answer that the shared logic would
send to the watch (logcat, PebbleListenerService "Not connected to the Pebble app"). Saved places are read with CoreDebug readBack.
Only the serial emulator-5580 is used; any other device is never touched. Every adb call has a timeout.

Output in DIR: results.json, report.txt (a PASS/FAIL table with the observed values), logcat-<scenario>.txt (the full logcat).
Exit status 0 when every check passed, 1 when a check failed, 2 when the setup could not run.
"""
import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import time

SERIAL = "emulator-5580"
PKG = "com.selbereth.audiobookshelf.debug"
ADB = os.path.expanduser("~/Library/Android/sdk/platform-tools/adb")
PEBBLE_RX = f"{PKG}/com.audiobookshelf.app.pebble.PebbleDebugReceiver"
CORE_RX = f"{PKG}/com.audiobookshelf.app.core.CoreDebugReceiver"
MAIN = f"{PKG}/com.audiobookshelf.app.MainActivity"
DEVICE_EPUB = "/data/local/tmp/read-e2e-long.epub"
DEVICE_AUDIO = "/data/local/tmp/debug-book-3ch.m4a"
DEVICE_FRESH = "/data/local/tmp/long-read-aloud.epub"
FRESH_EPUB = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "utils", "tts", "golden", "e2e", "long-read-aloud.epub")
BOOK = {"audio": "local-watch-audio", "epub": "local-watch-epub"}
TITLE = {"audio": "WatchAudio", "epub": "WatchEpub"}
AUDIO_CHAPTERS = "Chapter_One|0|90;Chapter_Two|90|180;Chapter_Three|180|270"
STATE = {0: "NOTHING", 1: "PAUSED", 2: "PLAYING", 3: "LOADING", 4: "ERROR"}
PAUSED_STATE, PLAYING_STATE = 1, 2
CMD_HELLO, CMD_PLAY, CMD_BROWSE, CMD_START = 0, 1, 8, 9
CMD_CH_NEXT, CMD_CH_PREV, CMD_BOOST_UP, CMD_BOOST_DOWN = 10, 11, 12, 13
CMD_SPEED_UP, CMD_SPEED_DOWN = 6, 7
CMD_SKIP_FORWARD, CMD_SKIP_BACK = 2, 3  # read-aloud: paragraph forward and back (the audiobook: 30 s skips)
KIND_AUDIO, KIND_EPUB = 0, 1  # key 9 (Kind) in the status
PREFIX = "Not connected to the Pebble app: "
FAILURE_RX = re.compile(r"command failed|watch failed|Could not do that|FATAL EXCEPTION")


def adb(*args, timeout=60):
    """adb on the emulator only, with a timeout; stdout as text. A call that hangs (the emulator went offline for a moment)
    is tried once more after a pause; a second hang is raised."""
    for attempt in (1, 2):
        try:
            result = subprocess.run([ADB, "-s", SERIAL, *args], capture_output=True, timeout=timeout)
            return result.stdout.decode("utf-8", "replace").replace("\r", "")
        except subprocess.TimeoutExpired:
            if attempt == 2:
                raise
            time.sleep(10)


def sh(command, timeout=60):
    return adb("shell", command, timeout=timeout)


def pid():
    return sh(f"pidof {PKG}").strip()


def pebble(command, **extras):
    args = ["--ei", "command", str(command)]
    for key, value in extras.items():
        args += [f"--ei", key, str(value)]
    sh("am broadcast -n " + PEBBLE_RX + " " + " ".join(shlex.quote(a) for a in args))


def core(action, **extras):
    args = ["--es", "action", action]
    for key, value in extras.items():
        args += ["--es", key, str(value)]
    sh("am broadcast -n " + CORE_RX + " " + " ".join(shlex.quote(a) for a in args))


def guard():
    devices = subprocess.run([ADB, "devices"], capture_output=True, timeout=30).stdout.decode()
    if not re.search(rf"^{SERIAL}\s+device$", devices, re.M):
        sys.exit(f"{SERIAL} is not attached in the device state")
    if sh("getprop ro.kernel.qemu").strip() != "1" or sh("getprop sys.boot_completed").strip() != "1":
        sys.exit(f"{SERIAL} is not a booted emulator")


def setup(epub, audio):
    sh(f"am broadcast -n {CORE_RX} --es action traceSpeech --ez on true")
    adb("push", epub, DEVICE_EPUB, timeout=120)
    adb("push", audio, DEVICE_AUDIO, timeout=120)
    sh(f"am broadcast -n {CORE_RX} --es action importBook --es path {DEVICE_EPUB} --es id {BOOK['epub']} --es title {TITLE['epub']}")
    time.sleep(3)
    sh("am broadcast -n " + CORE_RX + " --es action importAudio --es path " + DEVICE_AUDIO + " --es id " + BOOK["audio"]
       + " --es title " + TITLE["audio"] + " --ef duration 270 --es chapters " + shlex.quote(AUDIO_CHAPTERS))
    time.sleep(3)
    sh(f"am force-stop {PKG}")


def decode(answer):
    """One status or list answer, by key number, in words"""
    if 1 not in answer:
        return f"list={answer.get(13)!r} total={answer.get(15)}"
    return (f"state={STATE.get(answer.get(1), answer.get(1))} title={answer.get(2)!r} chapter={answer.get(3)!r} "
            f"chNo={answer.get(6)}/{answer.get(7)} pos={answer.get(4)} chPos={answer.get(10)} chDur={answer.get(11)} "
            f"speed={answer.get(12)} volume={answer.get(8)} boost={answer.get(20)}")


class Watch:
    """Sends watch messages and collects the phone's answers (logcat cursor, so each send returns only its own answers)"""

    def __init__(self):
        self.seen = 0

    def answers(self):
        lines = [line for line in adb("logcat", "-d", "-v", "epoch", "-s", "PebbleListenerService:I").splitlines() if PREFIX in line]
        new = lines[self.seen:]
        self.seen = len(lines)
        out = []
        for line in new:
            try:
                out.append({int(k): v for k, _, v in json.loads(line.split(PREFIX, 1)[1].strip())})
            except (ValueError, TypeError):
                out.append({"raw": line[-200:]})
        return out

    def send(self, command, wait=2.5, **extras):
        """The answers to one command: the status and list replies that came in its window"""
        self.answers()  # move the cursor past anything earlier
        pebble(command, **extras)
        time.sleep(wait)
        return self.answers()

    def status(self, wait=3.0):
        """Hello (command 0). The phone ignores a hello within 2 s of its last answer, so wait at least that long first."""
        replies = [a for a in self.send(CMD_HELLO, wait=wait) if 1 in a]
        return replies[-1] if replies else None


def read_back(book):
    """The saved place: the local progress row and the read-aloud session record, from CoreDebug readBack"""
    before = adb("logcat", "-d", "-v", "epoch", "-s", "CoreDebug:I").count("readBack")
    core("readBack", id=book)
    time.sleep(2)
    lines = [line for line in adb("logcat", "-d", "-v", "epoch", "-s", "CoreDebug:I").splitlines() if "readBack" in line]
    progress = [line for line in lines if "readBack progress" in line]
    session = [line for line in lines if "readBack session" in line]
    text = {}
    if progress:
        text["progress"] = re.sub(r".*readBack ", "", progress[-1]).strip()[:160]
        match = re.search(r"currentTime=(\S+)", progress[-1])
        text["currentTime"] = match.group(1) if match else None
    if session:
        text["session"] = re.sub(r".*readBack ", "", session[-1]).strip()[:200]
        match = re.search(r"percent=(\S+)", session[-1])
        text["percent"] = match.group(1) if match else None
    return text, before


class Report:
    def __init__(self, out):
        self.rows = []
        self.out = out

    def check(self, scenario, step, expect, observed, ok):
        result = "PASS" if ok else "FAIL"
        self.rows.append({"scenario": scenario, "step": step, "expect": expect, "observed": observed, "result": result})
        print(f"[{result}] {scenario} | {step} | expect {expect} | observed {observed}", flush=True)

    def not_run(self, scenario, step, reason):
        self.rows.append({"scenario": scenario, "step": step, "expect": "", "observed": reason, "result": "NOT RUN"})
        print(f"[NOT RUN] {scenario} | {step} | {reason}", flush=True)

    def info(self, scenario, step, observed):
        self.rows.append({"scenario": scenario, "step": step, "expect": "", "observed": observed, "result": "INFO"})
        print(f"[INFO] {scenario} | {step} | {observed}", flush=True)

    def save(self):
        with open(os.path.join(self.out, "results.json"), "w") as f:
            json.dump(self.rows, f, indent=1)
        with open(os.path.join(self.out, "report.txt"), "w") as f:
            f.write("| scenario | step | expect | observed | result |\n|---|---|---|---|---|\n")
            for r in self.rows:
                f.write(f"| {r['scenario']} | {r['step']} | {r['expect']} | {r['observed']} | {r['result']} |\n")

    def failed(self):
        return any(r["result"] == "FAIL" for r in self.rows)


def start_book(w, kind):
    """The watch's way in: the home list (browse level 0 fills the phone's shelves), the book's shelf, then start it.
    START names a row by its index in the phone's list, and that order has not been stable between runs, so the
    book is identified by its title in the status: a start that played another book is browsed again and retried."""
    note = ""
    for attempt in range(3):
        w.send(CMD_BROWSE, wait=3, level=0, shelf=0, item=0)
        # The book list is paged: browse item is the page's first row (5 rows a page, 30 rows at most), START's item is the absolute index
        labels, index = [], None
        for offset in range(0, 30, 5):
            listing = [a for a in w.send(CMD_BROWSE, wait=3, level=1, shelf=0, item=offset) if 13 in a]
            page_labels = (listing[-1][13] or "").split("\n") if listing else []
            if not page_labels:
                break
            labels += page_labels
            if TITLE[kind] in page_labels:
                index = offset + page_labels.index(TITLE[kind])
                break
        if index is None:
            return None, f"{TITLE[kind]} not in the list {labels}"
        w.send(CMD_START, wait=4, shelf=0, item=index, format=255)
        status = None
        for _ in range(25):
            status = w.status(wait=3.0)
            if status and status.get(1) == 2:
                break
        if not status or status.get(1) != 2:
            note = f"no PLAYING reply within the wait (attempt {attempt + 1}, index {index})"
            continue
        kind_ok = status.get(9) == (KIND_AUDIO if kind == "audio" else KIND_EPUB)  # fresh-* keys are EPUBs
        if status.get(2) == TITLE[kind] and kind_ok:
            return status, f"playing after index={index} (attempt {attempt + 1}, list {labels})"
        note = f"started {status.get(2)!r} kind {status.get(9)} for {TITLE[kind]} at index {index} of {labels} (attempt {attempt + 1})"
    return None, note


def to_chapter_start(w, kind, status):
    """Back to chapter 1 at its start (a scenario starts from the same place, whatever the last run saved).
    Chapter previous at the start of a chapter goes one back, so the presses are spaced out; stops at chapter 1 at 0."""
    for _ in range(12):
        if status and status.get(6) == 1 and (status.get(10) or 0) <= 1:
            return status
        reply = [a for a in w.send(CMD_CH_PREV, wait=2.5) if 1 in a]
        status = reply[-1] if reply else status
    return status


def swipe_away(report, scenario):
    """The app opened, sent home, then swiped away in recents (the card is dismissed by a swipe; the process is not killed)"""
    sh(f"am start -n {MAIN}")
    time.sleep(6)
    sh("input keyevent 3")
    time.sleep(2)
    sh("input keyevent 187")
    time.sleep(3)
    sh("input swipe 540 1000 540 150 200")
    time.sleep(3)
    recents = sh("dumpsys activity recents")
    report.info(scenario, "swipe", f"card removed from recents: {PKG not in recents}; process {pid() or 'none'}")


def expect_state(report, scenario, step, status, want, extra=""):
    got = status.get(1) if status else None
    report.check(scenario, step, f"state {STATE[want]}{extra}", decode(status) if status else "no reply", got == want)


def run_scenario(report, kind, state):
    name = f"{kind}-{state}"
    epub = kind == "epub"
    sh(f"am force-stop {PKG}")
    time.sleep(2)
    sh("logcat -c")
    w = Watch()
    status, note = start_book(w, kind)
    if not status or status.get(1) != 2:
        report.check(name, "start the book (watch browse, then start)", "PLAYING", f"{note}: {decode(status) if status else 'no reply'}", False)
        return
    report.check(name, "start the book (watch browse, then start)", "PLAYING", decode(status), True)
    time.sleep(8)
    status = to_chapter_start(w, kind, status)
    report.check(name, "normalise: chapter 1 at its start (scenario start point)", "chapter 1, position 0",
                 decode(status) if status else "no reply", bool(status) and status.get(6) == 1 and (status.get(10) or 0) <= 1)

    if state == "b":
        replies = [a for a in w.send(CMD_PLAY, wait=3) if 1 in a]
        expect_state(report, name, "pause (command 1)", replies[-1] if replies else None, 1)
        shown = replies[-1].get(2) if replies else None
        report.check(name, "pause shows the book started", TITLE[kind], shown, shown == TITLE[kind])
    elif state == "c":
        swipe_away(report, name)
        report.info(name, "after the swipe, status", decode(w.status()) if w.status() else "no reply")
    elif state == "d":
        sh(f"am force-stop {PKG}")
        time.sleep(2)
        report.check(name, "process gone before the command", "pid empty", f"pid={pid() or 'none'}", pid() == "")

    base = w.status()
    if not base:
        report.check(name, "status after the state (hello, command 0)", "a status reply", "no reply", False)
        return
    base_state = base.get(1)
    report.check(name, "status reply (hello, command 0)", "a status reply carrying the place", decode(base), True)
    if base.get(2) != TITLE[kind] or base.get(9) != (KIND_EPUB if epub else KIND_AUDIO):
        report.check(name, "the status shows the book started", TITLE[kind], f"{base.get(2)!r} kind {base.get(9)}", False)
        return
    base_number = base.get(6)
    base_boost = base.get(20)

    # chapter next from the current chapter: one chapter on, state unchanged
    nxt = [a for a in w.send(CMD_CH_NEXT, wait=3) if 1 in a]
    last = nxt[-1] if nxt else None
    expect = f"chapter {base_number + 1}" if base_number < (base.get(7) or 0) else f"chapter {base_number} (last chapter)"
    ok = bool(last) and (last.get(6) == base_number + 1 if base_number < (base.get(7) or 0) else last.get(6) == base_number)
    if not epub and last and base_number < (base.get(7) or 0):
        ok = ok and abs((last.get(4) or 0) - (90 if base_number == 1 else 180)) <= 1
    report.check(name, "chapter next (10)", expect + (", at its start" if not epub else "") + f", state {STATE[base_state]} kept",
                 decode(last) if last else "no reply", ok and last.get(1) == base_state)
    if not epub:
        text, _ = read_back(BOOK[kind])
        report.info(name, "saved place after chapter next", text.get("progress", "no progress row yet"))

    # chapter previous restarts a chapter only past its first three sentences (core readAloud.js skip: intoChapter > 3), so a
    # read-aloud chapter needs more than 6 s (about 4 sentences at the fake speech length)
    restart_wait = 22 if epub else 6
    if base_state == 2:
        time.sleep(restart_wait)
        prv = [a for a in w.send(CMD_CH_PREV, wait=2) if 1 in a]
        last = prv[-1] if prv else None
        report.check(name, f"chapter previous (11) {restart_wait} s into the chapter: restarts it", f"chapter {nxt[-1].get(6) if nxt else '?'} again" if not epub else "same chapter",
                     decode(last) if last else "no reply", bool(last) and last.get(6) == (nxt[-1].get(6) if nxt else -1) and (last.get(10) or 0) <= 1)
    else:
        time.sleep(1)
        w.send(CMD_PLAY, wait=2)
        time.sleep(restart_wait)
        w.send(CMD_PLAY, wait=2)
        prv = [a for a in w.send(CMD_CH_PREV, wait=2) if 1 in a]
        last = prv[-1] if prv else None
        report.check(name, f"chapter previous (11) after a paused skip, {restart_wait} s into it: restarts that chapter", "same chapter",
                     decode(last) if last else "no reply", bool(last) and last.get(6) == (nxt[-1].get(6) if nxt else -1))
    # previous within the first seconds of the chapter: the one before
    prv = [a for a in w.send(CMD_CH_PREV, wait=2) if 1 in a]
    last = prv[-1] if prv else None
    target = (nxt[-1].get(6) if nxt else 2) - 1
    if target < 1:
        report.not_run(name, "chapter previous (11) at the start of the chapter: the one before", "no chapter before chapter 1")
    else:
      report.check(name, "chapter previous (11) at the start of the chapter: the one before", f"chapter {target}",
                 decode(last) if last else "no reply", bool(last) and last.get(6) == target and (last.get(10) or 0) <= 1)

    # first chapter edge: previous does nothing
    prv = [a for a in w.send(CMD_CH_PREV, wait=2) if 1 in a]
    last = prv[-1] if prv else None
    report.check(name, "chapter previous at the first chapter (edge)", "chapter 1, start",
                 decode(last) if last else "no reply", bool(last) and last.get(6) == 1 and (last.get(10) or 0) <= 1)

    # last chapter edge: next runs to the last chapter, then stays there
    count = base.get(7) or 0
    for _ in range(count - 1):
        w.send(CMD_CH_NEXT, wait=2)
    stay = [a for a in w.send(CMD_CH_NEXT, wait=2) if 1 in a]
    last = stay[-1] if stay else None
    report.check(name, f"chapter next at the last chapter (edge), chapter {count}", f"chapter {count} kept",
                 decode(last) if last else "no reply", bool(last) and last.get(6) == count and last.get(1) == base_state)

    # speed (watch buttons 6 and 7): part of the watch path, checked here as well
    up = [a for a in w.send(CMD_SPEED_UP, wait=2) if 1 in a]
    down = [a for a in w.send(CMD_SPEED_DOWN, wait=2) if 1 in a]
    # the speed is a saved setting that persists across scenarios and runs: expectations start from the speed reported now
    fresh = w.status()
    base_speed = (fresh or base).get(12) or 100
    report.check(name, "speed up (6) then down (7)", f"speed {base_speed + 10} then {base_speed}",
                 f"{up[-1].get(12) if up else 'no reply'} then {down[-1].get(12) if down else 'no reply'}",
                 bool(up) and bool(down) and up[-1].get(12) == base_speed + 10 and down[-1].get(12) == base_speed)

    # volume boost: steps of 5 dB, 0..40
    # The volume boost is a device setting that persists across scenarios and runs: every expectation starts from the boost
    # the status reports now (base_boost), never from 0. The cap is 40 dB, the floor 0, steps of 5.
    base_boost = base.get(20) or 0
    if kind == "audio" and state == "a":
        ups = []
        for _ in range(9):
            reply = [a for a in w.send(CMD_BOOST_UP, wait=1.2) if 1 in a]
            ups += [a.get(20) for a in reply]
        expect_ups = [min(40, base_boost + 5 * (i + 1)) for i in range(9)]
        report.check(name, f"boost up (12) x9 from {base_boost}: steps of 5, capped at 40", ",".join(str(s) for s in expect_ups),
                     ",".join(str(s) for s in ups), ups == expect_ups)
        downs = []
        for _ in range(9):
            reply = [a for a in w.send(CMD_BOOST_DOWN, wait=1.2) if 1 in a]
            downs += [a.get(20) for a in reply]
        expect_downs = [max(0, 40 - 5 * (i + 1)) for i in range(9)]
        report.check(name, "boost down (13) x9 from 40: steps of 5, floored at 0", ",".join(str(s) for s in expect_downs),
                     ",".join(str(s) for s in downs), downs == expect_downs)
        boost_now = expect_downs[-1]
    else:
        up = [a.get(20) for a in w.send(CMD_BOOST_UP, wait=2) if 1 in a]
        up2 = [a.get(20) for a in w.send(CMD_BOOST_UP, wait=2) if 1 in a]
        down = [a.get(20) for a in w.send(CMD_BOOST_DOWN, wait=2) if 1 in a]
        v1 = min(40, base_boost + 5)
        v2 = min(40, v1 + 5)
        v3 = max(0, v2 - 5)
        got = up + up2 + down
        report.check(name, f"boost up, up, down (12, 12, 13) from {base_boost}", f"{v1}, {v2}, {v3}", ",".join(str(v) for v in got),
                     got == [v1, v2, v3])
        boost_now = v3

    # the boost is saved in the device settings: after the process is gone, the status shows the saved value
    sh(f"am force-stop {PKG}")
    time.sleep(2)
    after = w.status(wait=6)
    report.check(name, "boost saved: status after the process is gone (hello)", f"boost {boost_now}",
                 decode(after) if after else "no reply", bool(after) and after.get(20) == boost_now)
    text, _ = read_back(BOOK[kind])
    report.info(name, "saved place after restart", text.get("progress", "no progress row") + " | " + text.get("session", "")[:120])

    log = adb("logcat", "-d", "-v", "epoch")
    with open(os.path.join(report.out, f"logcat-{name}.txt"), "w") as f:
        f.write(log)
    bad = sorted({line.strip()[:200] for line in log.splitlines() if FAILURE_RX.search(line)})
    report.check(name, "no 'command failed' / 'watch failed' / crash in logcat", "none", "; ".join(bad[:3]) if bad else "none", not bad)


def run_swipe_rerun(report):
    """Read-aloud: start, pause, swipe away, reopen, play"""
    name = "rerun-epub-swipe"
    sh(f"am force-stop {PKG}")
    time.sleep(2)
    sh("logcat -c")
    w = Watch()
    status, note = start_book(w, "epub")
    if not status or status.get(1) != 2:
        report.check(name, "start read-aloud", "PLAYING", f"{note}", False)
        return
    time.sleep(10)
    paused = w.send(CMD_PLAY, wait=3)
    paused = [a for a in paused if 1 in a]
    report.check(name, "pause (command 1)", "PAUSED", decode(paused[-1]) if paused else "no reply",
                 bool(paused) and paused[-1].get(1) == 1)
    before, _ = read_back(BOOK["epub"])
    saved_percent = float(before.get("percent") or "0") if before.get("percent") not in (None, "null") else None
    report.info(name, "saved place before the swipe", before.get("session", "no session record")[:200])
    swipe_away(report, name)
    time.sleep(2)
    sh(f"am start -n {MAIN}")
    time.sleep(8)
    replay = w.send(CMD_PLAY, wait=12)
    replay = [a for a in replay if 1 in a]
    last = replay[-1] if replay else None
    got = last.get(4) if last else None
    state_ok = bool(last) and last.get(1) == 2
    place_ok = saved_percent is not None and got is not None and got / 100.0 >= saved_percent - 1.0 and got / 100.0 <= saved_percent + 10.0
    report.check(name, "reopen, play (command 1): plays from the saved place", "PLAYING, not behind the saved percent (-1 .. +10 points)",
                 f"{decode(last) if last else 'no reply'}; saved percent {saved_percent}", state_ok and place_ok)
    time.sleep(6)
    text, _ = read_back(BOOK["epub"])
    report.info(name, "after play", text.get("session", "no session record")[:200])
    log = adb("logcat", "-d", "-v", "epoch")
    with open(os.path.join(report.out, f"logcat-{name}.txt"), "w") as f:
        f.write(log)
    bad = sorted({line.strip()[:200] for line in log.splitlines() if FAILURE_RX.search(line)})
    report.check(name, "no 'command failed' / 'watch failed' / crash in logcat", "none", "; ".join(bad[:3]) if bad else "none", not bad)


def pres(w, command, wait):
    """The last status answer to one command (None when there was none)"""
    replies = [a for a in w.send(command, wait=wait) if 1 in a]
    return replies[-1] if replies else None


def first_playing(w, command, wait):
    """The first PLAYING answer to a command (the place the read-aloud starts from), else the last answer"""
    replies = [a for a in w.send(command, wait=wait) if 1 in a]
    playing = [a for a in replies if a.get(1) == 2]
    return playing[0] if playing else (replies[-1] if replies else None)


FAST_TAPS = 6  # presses sent as one counted message, and as six single messages, to compare


def place_of(answer):
    """What the watch shows of the place: state, chapter, chapter number, position and chapter position"""
    if not answer or 1 not in answer:
        return None
    return {"state": answer.get(1), "chapter": answer.get(3), "chNo": answer.get(6), "pos": answer.get(4), "chPos": answer.get(10)}


def same_place(a, b, kind):
    """The same place on the watch. Playing time moves the position, so the audiobook allows a few seconds (the pause that reads
    it comes after). Read-aloud is read paused and settled, so its position (book and chapter) must be exactly the same."""
    if not a or not b or a["chapter"] != b["chapter"] or a["chNo"] != b["chNo"]:
        return False
    if kind == "audio":
        return abs((a["pos"] or 0) - (b["pos"] or 0)) <= 5
    return a["pos"] == b["pos"] and a["chPos"] == b["chPos"]


def settled(w, answer, tries=5):
    """The status once two reads in a row agree. A read-aloud that is still reading moves the place, and a pause is saved a
    moment after the answer, so a read is trusted only when the next one (3 s later, past the phone's 2 s hello rule) is the same.
    Returns the last read when they never agree (the check then fails on it)."""
    for _ in range(tries):
        again = w.status(wait=3.0)
        if again is not None and place_of(again) == place_of(answer):
            return again
        answer = again
    return answer


def last_status(answers):
    """The last status in a window of answers (None when there was none)"""
    replies = [a for a in answers if 1 in a]
    return replies[-1] if replies else None


def run_fast_taps(report, kind, state):
    """N fast taps move N steps, in order: six back presses sent as one counted message (key 22, Count) land where six single
    messages land, from the same place. A counted forward returns to the start. The reads are taken paused (exact); the playing
    variant sends the same presses while it plays, then pauses and reads."""
    name = f"fast-{kind}-{state}"
    sh(f"am force-stop {PKG}")
    time.sleep(2)
    sh("logcat -c")
    w = Watch()
    status, note = start_book(w, kind)
    if not status or status.get(1) != 2:
        report.check(name, "start the book (watch browse, then start)", "PLAYING", note, False)
        return
    for _ in range(12):  # room on both sides: 12 single forward presses
        w.send(CMD_SKIP_FORWARD, wait=0.8)
    paused = pres(w, CMD_PLAY, 2.5)  # pause (command 1): the place is read paused
    if not paused or paused.get(1) != 1:
        report.check(name, "pause (command 1)", "PAUSED", decode(paused) if paused else "no reply", False)
        return
    # Read-aloud: a place inside a paragraph is not where a skip goes (a skip lands on a paragraph start). So the start is made a
    # paragraph start: the read settles, then one paused skip (no speech) moves to the next paragraph start, and that settles too.
    if kind == "epub":
        paused = settled(w, paused)
        paused = settled(w, last_status(w.send(CMD_SKIP_FORWARD, wait=2.0)))
    # The reads are the phone's answers to the last press (a hello within 2 s of an answer is ignored by the phone)
    start = place_of(paused)
    # A: six single back presses, one message each (the reference). Playing: play, presses sent while it plays, then pause and read
    if state == "playing":
        pres(w, CMD_PLAY, 2.5)
    for _ in range(FAST_TAPS):
        last = w.send(CMD_SKIP_BACK, wait=1.0)
    singles = place_of(settled(w, last_status(last)))
    if state == "playing":
        singles = place_of(settled(w, pres(w, CMD_PLAY, 2.5)))  # this pauses and reads the place, once it has settled
    # back to the start with six single forward presses, paused
    for _ in range(FAST_TAPS):
        last = w.send(CMD_SKIP_FORWARD, wait=1.0)
    back_to_start = place_of(settled(w, last_status(last)))
    report.check(name, f"{FAST_TAPS} single forward presses return to the start place", str(start),
                 str(back_to_start), same_place(back_to_start, start, kind))
    # B: the same six back presses as ONE counted message, in the same state
    if state == "playing":
        pres(w, CMD_PLAY, 2.5)  # play
    last = w.send(CMD_SKIP_BACK, wait=4.0, count=FAST_TAPS)
    counted = place_of(settled(w, last_status(last)))
    if state == "playing":
        counted = place_of(settled(w, pres(w, CMD_PLAY, 2.5)))
    report.check(name, f"one message with count {FAST_TAPS} moves the same as {FAST_TAPS} single presses", str(singles),
                 str(counted), same_place(counted, singles, kind) and counted is not None and counted["state"] == 1)
    # C: a counted forward returns to the start place (paused)
    last = w.send(CMD_SKIP_FORWARD, wait=4.0, count=FAST_TAPS)
    forward = place_of(settled(w, last_status(last)))
    report.check(name, f"one forward message with count {FAST_TAPS} returns to the start place", str(start),
                 str(forward), same_place(forward, start, kind))
    bad = [line for line in adb("logcat", "-d", "-s", "PebbleListenerService:E", "CoreDebug:E").splitlines() if FAILURE_RX.search(line)]
    report.check(name, "no 'command failed' / 'watch failed' / crash in logcat", "none", "; ".join(bad[:3]) if bad else "none", not bad)


def run_paragraphs(report):
    """Read-aloud (EPUB) paragraph and chapter checks. Watch skip ahead (2) and back (3) are the paragraph skips, chapter next (10)
    and previous (11) the chapter skips. Paused skips move the place only; play then starts from the new place."""
    name = "epub-paragraph"
    sh(f"am force-stop {PKG}")
    time.sleep(2)
    sh("logcat -c")
    w = Watch()
    status, note = start_book(w, "epub")
    if not status or status.get(1) != 2:
        report.check(name, "start read-aloud", "PLAYING", note, False)
        return
    time.sleep(6)
    status = to_chapter_start(w, "epub", status)
    # chapter previous 6 s into an EPUB chapter: at that point the chapter is inside its first three sentences, so the rule goes
    # to the chapter before (core readAloud.js skip: a restart needs more than three sentences)
    pres(w, CMD_CH_NEXT, 2.0)
    time.sleep(6)
    back6 = pres(w, CMD_CH_PREV, 2.0)
    report.check(name, "chapter previous 6 s into chapter 2 (inside its first three sentences): the chapter before", "chapter 1",
                 decode(back6) if back6 else "no reply", bool(back6) and back6.get(6) == 1)
    status = back6 or status
    for _ in range(3):
        status = pres(w, CMD_CH_NEXT, 2.5) or status
    report.check(name, "chapter 4 at its start (playing)", "chapter 4, position 0", decode(status) if status else "no reply",
                 bool(status) and status.get(6) == 4 and (status.get(10) or 0) <= 1)
    time.sleep(3)
    paused = pres(w, CMD_PLAY, 2.5)
    report.check(name, "pause (command 1)", "PAUSED", decode(paused) if paused else "no reply", bool(paused) and paused.get(1) == 1)

    # paragraph back while paused, across a chapter boundary, then play: the play starts at the new place
    for boundary in (1, 2):
        start_chapter = paused.get(6)
        step = None  # the position change of one paragraph press inside the chapter
        previous, presses, reply = paused, 0, None
        while presses < 80:
            presses += 1
            reply = pres(w, CMD_SKIP_BACK, 1.5)
            if reply is None or reply.get(6) != start_chapter:
                break
            if reply.get(4) is not None and previous.get(4) is not None and reply.get(1) == 1:
                step = abs(previous.get(4) - reply.get(4)) or step
            previous = reply
        crossed = bool(reply) and reply.get(6) == start_chapter - 1
        report.check(name, f"paused paragraph back, boundary {boundary}: crosses to chapter {start_chapter - 1}, stays paused",
                     f"chapter {start_chapter - 1}, PAUSED", f"after {presses} presses: {decode(reply) if reply else 'no reply'}",
                     crossed and reply.get(1) == 1)
        if not crossed:
            break
        tolerance = (step or 0) * 2 + 2
        playing = first_playing(w, CMD_PLAY, 1.5)
        ok = bool(playing) and playing.get(1) == 2 and playing.get(6) == reply.get(6) and \
            reply.get(4) - 1 <= (playing.get(4) or 0) <= reply.get(4) + tolerance
        report.check(name, f"play after the paused back (boundary {boundary}): starts at the new place",
                     f"PLAYING, chapter {reply.get(6)}, pos {reply.get(4)} .. +{round(tolerance)}",
                     decode(playing) if playing else "no reply", ok)
        paused = pres(w, CMD_PLAY, 2.0)
        if not paused or paused.get(1) != 1:
            report.check(name, "pause again", "PAUSED", decode(paused) if paused else "no reply", False)
            return

    # paragraph forward while paused, back to the chapter the test started from
    target = 4
    presses, reply = 0, paused
    while presses < 120 and reply and reply.get(6) < target:
        presses += 1
        reply = pres(w, CMD_SKIP_FORWARD, 1.5)
    report.check(name, "paused paragraph forward back to chapter 4, stays paused", "chapter 4, PAUSED",
                 f"after {presses} presses: {decode(reply) if reply else 'no reply'}",
                 bool(reply) and reply.get(6) == target and reply.get(1) == 1)
    playing = first_playing(w, CMD_PLAY, 1.5)
    report.check(name, "play after the paused forward: starts in chapter 4", "PLAYING, chapter 4",
                 decode(playing) if playing else "no reply", bool(playing) and playing.get(1) == 2 and playing.get(6) == target)

    # play right after a paused chapter skip: no wait between the two
    paused = pres(w, CMD_PLAY, 2.5)
    before = paused.get(6) if paused else None
    nxt = pres(w, CMD_CH_NEXT, 1.0)
    playing = first_playing(w, CMD_PLAY, 1.5)
    report.check(name, "paused chapter next, then play at once: playing from the new chapter's start",
                 f"chapter {before + 1 if before else '?'}, PLAYING, position near 0",
                 decode(playing) if playing else "no reply",
                 bool(playing) and before is not None and playing.get(6) == before + 1 and playing.get(1) == 2 and (playing.get(10) or 0) <= 3)

    # paragraph back while PLAYING, at realistic sentence length (fake speech: 45 ms a character): repeated back, does it cross?
    time.sleep(4)  # playing a few seconds into the chapter reached above
    base = w.status(wait=2.0)
    start_chapter = base.get(6) if base else None
    crossed_at, reply, log_back = None, base, []
    for press in range(1, 61):
        reply = pres(w, CMD_SKIP_BACK, 2.0)
        if reply is None:
            break
        log_back.append(f"{press}:ch{reply.get(6)} pos{reply.get(4)} st{reply.get(1)}")
        if start_chapter is not None and reply.get(6) == start_chapter - 1:
            crossed_at = press
            break
    report.info(name, "paragraph back while playing (fake TTS, 45 ms a character): presses", " ".join(log_back[:12]) +
                (f" ... (cross at press {crossed_at})" if crossed_at else " ... (no crossing in 60)"))
    report.check(name, "paragraph back while playing reaches the previous chapter within 60 presses",
                 f"chapter {start_chapter - 1 if start_chapter else '?'}, PLAYING",
                 f"{'crossed at press ' + str(crossed_at) if crossed_at else 'no crossing'}; last {decode(reply) if reply else 'no reply'}",
                 crossed_at is not None)

    log = adb("logcat", "-d", "-v", "epoch")
    with open(os.path.join(report.out, f"logcat-{name}.txt"), "w") as f:
        f.write(log)
    bad = sorted({line.strip()[:200] for line in log.splitlines() if FAILURE_RX.search(line)})
    report.check(name, "no 'command failed' / 'watch failed' / crash in logcat", "none", "; ".join(bad[:3]) if bad else "none", not bad)


LAST_USED_ORDERS = [("audio", "epub"), ("epub", "audio")]  # the book started second is the one used last
# The EPUB's place every run starts from. Read-aloud saves the place as it speaks, so without a reset repeated runs walk the book
# forward until its last sentence, and a start there speaks one sentence and ends (the book is finished). Chapter 1, early in it.
EPUB_START_CFI = "epubcfi(/6/2[c0]!/4/4,/1:0,/1:134)"


def reset_epub_place(report, scenario):
    """Puts the EPUB's saved place back at EPUB_START_CFI (the core's ebook.pageTurn, the same write the reader makes on a turn)
    and checks it with the read-back. Each run that starts the EPUB from the watch calls this first.
    The app is force-stopped first: a read-aloud still playing from the last run saves its place over the reset. The call is sent
    to a freshly started core, which may not be ready at once, so it is sent again (the same write) until the read-back shows it."""
    sh(f"am force-stop {PKG}")
    time.sleep(2)
    # A process started by a broadcast has no core until the "start" action runs (CoreHost.start): a call before that is never answered.
    # So the core is started, and the call is sent once a ping is answered ("ping ok=true" in the log).
    sh("logcat -c")
    core("start")
    for _ in range(8):
        core("ping")
        time.sleep(4)
        if "ping ok=true" in adb("logcat", "-d"):
            break
    args = json.dumps({"localLibraryItemId": BOOK["epub"], "ebookLocation": EPUB_START_CFI, "ebookProgress": 0})
    progress = ""
    for attempt in range(1, 4):
        sh("logcat -c")
        core("call", method="ebook.pageTurn", args=args, max=200)
        time.sleep(6)
        text, _ = read_back(BOOK["epub"])
        progress = text.get("progress", "")
        if EPUB_START_CFI in progress:
            break
    report.check(scenario, "EPUB place reset to the start of chapter 1", f"saved place {EPUB_START_CFI}",
                 f"{progress[:160] or 'no progress row'} (attempt {attempt})", EPUB_START_CFI in progress)


def last_used_check(report, name, w, book, step, want):
    """The watch's status shows the book used last, in the wanted state"""
    st = w.status()
    good = bool(st) and st.get(2) == TITLE[book] and st.get(9) == (KIND_EPUB if book == "epub" else KIND_AUDIO) and st.get(1) == want
    report.check(name, f"{step}: status shows {book}", f"{TITLE[book]} {STATE[want]}", decode(st) if st else "no reply", good)


def buttons_check(report, name, w, book, step, before):
    """Play/pause (1) from the watch acts on the book shown: the state flips and the title stays the same"""
    want = PAUSED_STATE if before == PLAYING_STATE else PLAYING_STATE
    replies = [a for a in w.send(CMD_PLAY, wait=3) if 1 in a]
    after = replies[-1] if replies else None
    good = bool(after) and after.get(1) == want and after.get(2) == TITLE[book]
    report.check(name, f"{step}: play/pause (1) acts on {book}", f"{TITLE[book]} {STATE[want]}", decode(after) if after else "no reply", good)


def run_fresh(report, state):
    """A book never read (no saved place), started from the watch: the app closed (state "closed") or its UI open and then sent home
    (state "open"). A new book is imported for each run (a new id, so no progress row of its own), so it is never read before it
    starts. It must start from the beginning of the book, as the phone does with no place, and the watch is not told it cannot find one."""
    key = f"fresh-{state}"
    stamp = str(int(time.time()))
    BOOK[key] = f"local-watch-{key}-{stamp}"
    TITLE[key] = f"Fresh {state} {stamp[-4:]}"
    name = key
    adb("push", FRESH_EPUB, DEVICE_FRESH, timeout=120)
    sh(f"am force-stop {PKG}")
    time.sleep(2)
    sh(f"am broadcast -n {CORE_RX} --es action importBook --es path {DEVICE_FRESH} --es id {BOOK[key]} --es title {shlex.quote(TITLE[key])}")
    time.sleep(3)
    sh(f"am force-stop {PKG}")
    time.sleep(2)
    sh("logcat -c")
    if state == "open":
        sh(f"am start -n {MAIN}")
        time.sleep(6)
        sh("input keyevent 3")
        time.sleep(2)
    w = Watch()
    before, _ = read_back(BOOK[key])
    report.check(name, "no saved place before the start (read-back: no progress row, or none with a location)", "no place",
                 before.get("progress", "no progress row"), "progress" not in before or "ebookLocation=null" in before["progress"])
    status, note = start_book(w, key)
    report.check(name, "start the never-read book from the watch", "PLAYING, the book as an EPUB",
                 f"{note}: {decode(status) if status else 'no reply'}", bool(status) and status.get(1) == PLAYING_STATE and status.get(2) == TITLE[key])
    if not status:
        return
    time.sleep(6)
    status = w.status()
    text, _ = read_back(BOOK[key])
    session = text.get("session", "")
    report.check(name, "6 s on: playing, chapter 1, the read starts in the book's first section (spine 0, no place skipped)", "PLAYING, chapter 1, spine=0",
                 (decode(status) if status else "no reply") + " | " + session[:90],
                 bool(status) and status.get(1) == PLAYING_STATE and status.get(6) == 1 and "spine=0 " in session + " ")
    log = adb("logcat", "-d", "-v", "epoch")
    with open(os.path.join(report.out, f"logcat-{name}.txt"), "w") as f:
        f.write(log)
    bad = sorted({line.strip()[:200] for line in log.splitlines() if FAILURE_RX.search(line) or "Could not get your place" in line})
    report.check(name, "no 'command failed' / 'watch failed' / crash / 'could not get your place' in logcat", "none",
                 "; ".join(bad[:3]) if bad else "none", not bad)


def run_last_used(report, order):
    """Audiobook and read-aloud in both orders: the first is played and paused from the watch, the second is started (so it
    was used last). Then the status and the play/pause button are checked in each app state."""
    first, second = order
    name = f"last-{first}-then-{second}"
    reset_epub_place(report, name)
    sh(f"am force-stop {PKG}")
    time.sleep(2)
    sh("logcat -c")
    w = Watch()
    status, note = start_book(w, first)
    report.check(name, f"start {first} from the watch", "PLAYING", f"{note}: {decode(status) if status else 'no reply'}",
                 bool(status) and status.get(1) == PLAYING_STATE)
    if not status:
        return
    time.sleep(4)
    buttons_check(report, name, w, first, f"{first} paused from the watch", PLAYING_STATE)
    status, note = start_book(w, second)
    report.check(name, f"start {second} from the watch (used last)", "PLAYING", f"{note}: {decode(status) if status else 'no reply'}",
                 bool(status) and status.get(1) == PLAYING_STATE and status.get(2) == TITLE[second])
    if not status:
        return
    time.sleep(4)
    last_used_check(report, name, w, second, "playing, UI closed", PLAYING_STATE)
    buttons_check(report, name, w, second, "playing, UI closed", PLAYING_STATE)
    last_used_check(report, name, w, second, "paused from the watch", PAUSED_STATE)
    sh(f"am start -n {MAIN}")
    time.sleep(6)
    sh("input keyevent 3")
    time.sleep(2)
    last_used_check(report, name, w, second, "paused, UI opened then sent home", PAUSED_STATE)
    buttons_check(report, name, w, second, "paused, UI closed", PAUSED_STATE)
    swipe_away(report, name)
    # Swiping the app away pauses the read-aloud (it stops with its UI); the audiobook keeps playing
    after_swipe = PAUSED_STATE if second == "epub" else PLAYING_STATE
    last_used_check(report, name, w, second, "swiped away", after_swipe)
    buttons_check(report, name, w, second, "swiped away, play/pause sent", after_swipe)
    last_used_check(report, name, w, second, "swiped away, after play/pause", PAUSED_STATE if after_swipe == PLAYING_STATE else PLAYING_STATE)
    sh(f"am force-stop {PKG}")
    time.sleep(2)
    last_used_check(report, name, w, second, "paused, force-stopped", PAUSED_STATE)
    buttons_check(report, name, w, second, "paused, force-stopped", PAUSED_STATE)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--paragraphs", action="store_true", help="the read-aloud paragraph and chapter checks (EPUB, one run)")
    parser.add_argument("--setup", action="store_true", help="switches, imports and force-stop (needs --epub and --audio)")
    parser.add_argument("--epub", help="EPUB fixture for --setup")
    parser.add_argument("--audio", help="audio fixture (m4a, three chapters 0-90, 90-180, 180-270) for --setup")
    parser.add_argument("--out", help="output directory")
    parser.add_argument("--scenarios", default="audio:a,audio:b,audio:c,audio:d,epub:a,epub:b,epub:c,epub:d")
    parser.add_argument("--swipe-rerun", action="store_true")
    parser.add_argument("--last-used", action="store_true", help="the last-used checks: audiobook and read-aloud in both orders, per app state")
    parser.add_argument("--fast-taps", action="store_true", help="six fast back presses as one counted message equal six single ones, audiobook and read-aloud, playing and paused")
    parser.add_argument("--fresh", action="store_true", help="the never-read start from the watch: app closed, and app open then sent home")
    args = parser.parse_args()
    guard()
    if args.setup:
        if not (args.epub and args.audio):
            sys.exit("--setup needs --epub and --audio")
        setup(args.epub, args.audio)
        print("setup done")
        return 0
    if not args.out:
        sys.exit("--out is required")
    os.makedirs(args.out, exist_ok=True)
    report = Report(args.out)
    if args.scenarios or args.swipe_rerun or args.last_used or args.paragraphs or args.fast_taps:
        reset_epub_place(report, "epub-start")
    if args.scenarios:
        for item in args.scenarios.split(","):
            kind, state = item.split(":")
            try:
                run_scenario(report, kind, state)
            except Exception as error:  # a broken step must not lose the other scenarios
                report.check(f"{kind}-{state}", "scenario ran to the end", "no exception", repr(error)[:200], False)
            report.save()
    if args.swipe_rerun:
        try:
            run_swipe_rerun(report)
        except Exception as error:
            report.check("rerun-epub-swipe", "scenario ran to the end", "no exception", repr(error)[:200], False)
    if args.last_used:
        for order in LAST_USED_ORDERS:
            try:
                run_last_used(report, order)
            except Exception as error:
                report.check(f"last-{order[0]}-then-{order[1]}", "scenario ran to the end", "no exception", repr(error)[:200], False)
            report.save()
    if args.fresh:
        for state in ("closed", "open"):
            try:
                run_fresh(report, state)
            except Exception as error:
                report.check(f"fresh-{state}", "scenario ran to the end", "no exception", repr(error)[:200], False)
            report.save()
    if args.fast_taps:
        for kind in ("audio", "epub"):
            for state in ("paused", "playing"):
                try:
                    run_fast_taps(report, kind, state)
                except Exception as error:
                    report.check(f"fast-{kind}-{state}", "scenario ran to the end", "no exception", repr(error)[:200], False)
                report.save()
    if args.paragraphs:
        try:
            run_paragraphs(report)
        except Exception as error:
            report.check("epub-paragraph", "scenario ran to the end", "no exception", repr(error)[:200], False)
    report.save()
    print(f"report: {os.path.join(args.out, 'report.txt')}")
    return 1 if report.failed() else 0


if __name__ == "__main__":
    sys.exit(main())
