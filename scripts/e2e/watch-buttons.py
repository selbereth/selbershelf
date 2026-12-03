#!/usr/bin/env python3
"""
Watch buttons on the Android emulator (debug build, no server): chapter next (command 10), chapter previous (11), volume boost
up (12) and down (13), and the status reply (0, hello), for read-aloud (EPUB) and for an audiobook, in four app states:

  a  playing, UI closed (no activity)
  b  paused
  c  playing, the app swiped away from recents (UI opened, home, recents swipe; not force-stop)
  d  process gone (am force-stop), playing before

and the swipe rerun: read-aloud, paused, swiped away, reopened, play.

  python3 scripts/e2e/watch-buttons.py --setup --epub EPUB --audio M4A      # switches, imports (debug receivers), force-stop
  python3 scripts/e2e/watch-buttons.py --out DIR [--scenarios audio:a,epub:b] [--swipe-rerun]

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
BOOK = {"audio": "local-watch-audio", "epub": "local-watch-epub"}
TITLE = {"audio": "WatchAudio", "epub": "WatchEpub"}
AUDIO_CHAPTERS = "Chapter_One|0|90;Chapter_Two|90|180;Chapter_Three|180|270"
STATE = {0: "NOTHING", 1: "PAUSED", 2: "PLAYING", 3: "LOADING", 4: "ERROR"}
CMD_HELLO, CMD_PLAY, CMD_BROWSE, CMD_START = 0, 1, 8, 9
CMD_CH_NEXT, CMD_CH_PREV, CMD_BOOST_UP, CMD_BOOST_DOWN = 10, 11, 12, 13
CMD_SPEED_UP, CMD_SPEED_DOWN = 6, 7
PREFIX = "Not connected to the Pebble app: "
FAILURE_RX = re.compile(r"command failed|watch failed|Could not do that|FATAL EXCEPTION")


def adb(*args, timeout=60):
    """adb on the emulator only, with a timeout; stdout as text"""
    result = subprocess.run([ADB, "-s", SERIAL, *args], capture_output=True, timeout=timeout)
    return result.stdout.decode("utf-8", "replace").replace("\r", "")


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
    sh(f"am broadcast -n {CORE_RX} --es action coreRead --ez on true")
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
    """The watch's way in: the home list (browse level 0 fills the phone's shelves), the book's shelf, then start it"""
    w.send(CMD_BROWSE, wait=3, level=0, shelf=0, item=0)
    listing = [a for a in w.send(CMD_BROWSE, wait=3, level=1, shelf=0, item=0) if 13 in a]
    labels = (listing[-1][13] or "").split("\n") if listing else []
    if TITLE[kind] not in labels:
        return None, f"{TITLE[kind]} not in the list {labels}"
    index = labels.index(TITLE[kind])
    w.send(CMD_START, wait=4, shelf=0, item=index, format=255)
    for _ in range(25):
        status = w.status(wait=3.0)
        if status and status.get(1) == 2:
            return status, f"playing after {index=}"
    return status, "no PLAYING reply within the wait"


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

    if state == "b":
        replies = [a for a in w.send(CMD_PLAY, wait=3) if 1 in a]
        expect_state(report, name, "pause (command 1)", replies[-1] if replies else None, 1)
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

    if base_state == 2:
        time.sleep(6)
        prv = [a for a in w.send(CMD_CH_PREV, wait=2) if 1 in a]
        last = prv[-1] if prv else None
        report.check(name, "chapter previous (11) 6 s into the chapter: restarts it", f"chapter {nxt[-1].get(6) if nxt else '?'} again" if not epub else "same chapter",
                     decode(last) if last else "no reply", bool(last) and last.get(6) == (nxt[-1].get(6) if nxt else -1) and (epub or abs((last.get(4) or 0) - (90 if last.get(6) == 2 else 180)) <= 1))
    else:
        time.sleep(1)
        w.send(CMD_PLAY, wait=2)
        time.sleep(6)
        w.send(CMD_PLAY, wait=2)
        prv = [a for a in w.send(CMD_CH_PREV, wait=2) if 1 in a]
        last = prv[-1] if prv else None
        report.check(name, "chapter previous (11) after a paused skip, 6 s into it: restarts that chapter", "same chapter",
                     decode(last) if last else "no reply", bool(last) and last.get(6) == (nxt[-1].get(6) if nxt else -1))
    # previous within the first seconds of the chapter: the one before
    prv = [a for a in w.send(CMD_CH_PREV, wait=2) if 1 in a]
    last = prv[-1] if prv else None
    target = (nxt[-1].get(6) if nxt else 2) - 1
    report.check(name, "chapter previous (11) at the start of the chapter: the one before", f"chapter {target}",
                 decode(last) if last else "no reply", bool(last) and last.get(6) == target and (epub or (last.get(4) or 0) == 0))

    # first chapter edge: previous does nothing
    prv = [a for a in w.send(CMD_CH_PREV, wait=2) if 1 in a]
    last = prv[-1] if prv else None
    report.check(name, "chapter previous at the first chapter (edge)", "chapter 1, start",
                 decode(last) if last else "no reply", bool(last) and last.get(6) == 1 and (epub or (last.get(4) or 0) == 0))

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
    report.check(name, "speed up (6) then down (7)", "speed 110 then 100",
                 f"{up[-1].get(12) if up else 'no reply'} then {down[-1].get(12) if down else 'no reply'}",
                 bool(up) and bool(down) and up[-1].get(12) == 110 and down[-1].get(12) == 100)

    # volume boost: steps of 5 dB, 0..40
    if kind == "audio" and state == "a":
        ups = [a for a in w.send(CMD_BOOST_UP, wait=1.5) if 1 in a]
        steps = [a.get(20) for a in ups]
        for _ in range(8):
            ups = [a for a in w.send(CMD_BOOST_UP, wait=1.2) if 1 in a]
            steps += [a.get(20) for a in ups]
        report.check(name, "boost up (12) x9 from 0: steps of 5, capped at 40", "5,10,...,40,40", ",".join(str(s) for s in steps),
                     steps[:8] == [5, 10, 15, 20, 25, 30, 35, 40] and steps[-1] == 40)
        downs = []
        for _ in range(9):
            reply = [a for a in w.send(CMD_BOOST_DOWN, wait=1.2) if 1 in a]
            downs += [a.get(20) for a in reply]
        report.check(name, "boost down (13) x9 from 40: steps of 5, floored at 0", "35,...,0,0", ",".join(str(s) for s in downs),
                     downs[:8] == [35, 30, 25, 20, 15, 10, 5, 0] and downs[-1] == 0)
        report.not_run(name, "boost bounds on the other scenarios", "bounds checked once (audio, a) to keep the run short")
        boost_now = 0
    else:
        up = [a for a in w.send(CMD_BOOST_UP, wait=2) if 1 in a]
        up2 = [a for a in w.send(CMD_BOOST_UP, wait=2) if 1 in a]
        down = [a for a in w.send(CMD_BOOST_DOWN, wait=2) if 1 in a]
        got = [a.get(20) for a in up + up2 + down]
        report.check(name, "boost up, up, down (12, 12, 13)", "5, 10, 5", ",".join(str(v) for v in got),
                     got == [5, 10, 5])
        boost_now = 5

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


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--setup", action="store_true", help="switches, imports and force-stop (needs --epub and --audio)")
    parser.add_argument("--epub", help="EPUB fixture for --setup")
    parser.add_argument("--audio", help="audio fixture (m4a, three chapters 0-90, 90-180, 180-270) for --setup")
    parser.add_argument("--out", help="output directory")
    parser.add_argument("--scenarios", default="audio:a,audio:b,audio:c,audio:d,epub:a,epub:b,epub:c,epub:d")
    parser.add_argument("--swipe-rerun", action="store_true")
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
    report.save()
    print(f"report: {os.path.join(args.out, 'report.txt')}")
    return 1 if report.failed() else 0


if __name__ == "__main__":
    sys.exit(main())
