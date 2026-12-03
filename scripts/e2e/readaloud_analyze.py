#!/usr/bin/env python3
"""Analysis for scripts/e2e/readaloud-watch-crash.sh (read-aloud crash e2e, debug build, no server).

Every command prints one check per line as STATUS<TAB>name<TAB>detail (STATUS is PASS, FAIL or INFO). It never raises:
an unreadable input is reported as a FAIL line, so the shell script can always go on to the next step.

All times in the capture are the DEVICE clock (logcat -v epoch). The host clock differs from it, so every host time the
script passes in is converted with OFFSET (host minus device, measured by the script with the `clock` command).

  clock   PROBES LOG MARKER                              the host-minus-device offset from `log` probes (prints the number)
  parse   CAPTURE                                        count the readAloud spoke lines (parser self-test)
  crash   CAPTURE DBDIR BOOK CRASH_HOST_T OUT_JSON OFFSET  saved state after the crash
  renderer CAPTURE CRASH_HOST_T OFFSET                   renderer crash: the silent gap to the first speech after 'renderer gone'
  renderer-speech CAPTURE CRASH_HOST_T OFFSET            prints 1 when speech went on by itself after the renderer crash, else 0
  resume  CAPTURE CRASH_JSON RESUME_HOST_T OFFSET DBDIR RUN1_CAPTURE BOOK
                                                         the first sentence after the watch resume, and the saved place after it
  ui      DBDIR BOOK TITLE CRASH_JSON CAPTURE REF OFFSET  the library and the session after the UI opened; REF is the host time of
                                                         the resume command, or the word renderer (the 'renderer gone' line)

Capture lines are logcat -v epoch: "  1796278371.219  5658  5658 I CoreHost: readAloud: spoke id=0 cfi=... spine=0 queued=115".
"""
import json
import os
import re
import sqlite3
import sys

LINE = re.compile(r"^\s*(\d+\.\d+)\s+\d+\s+\d+\s+[VDIWEF]\s+(\S+?)\s*:\s?(.*)$")
SPOKE = re.compile(r"readAloud: spoke id=(\d+) cfi=(\S+) spine=(\S+) queued=(\d+)")
RENDERER_GONE = re.compile(r"renderer gone")
LAG_LIMIT_EBOOK = 15.0  # seconds of speech the saved ebook position may be behind the last spoken sentence
LAG_LIMIT_SESSION = 3.0  # seconds the session record may be behind
PCT_LIMIT = 1.0
GAP_SLACK = 3.0  # the silent gap before the crash may be the longest sentence gap seen plus this
AHEAD_SLACK = 3.0  # the session may be this much further ahead than the time since the resume allows


def emit(status, name, detail):
    detail = " ".join(str(detail).split())
    print(f"{status}\t{name}\t{detail}")


def fail_all(name_prefix, why):
    emit("FAIL", name_prefix, why)


def parse_lines(path):
    """(device epoch, message) of every logcat epoch line in the file"""
    out = []
    with open(path, errors="replace") as f:
        for raw in f:
            m = LINE.match(raw.rstrip("\n"))
            if m:
                out.append((float(m.group(1)), m.group(3)))
    return out


def spokes(path, until=None, since=None):
    """Spoken sentences in capture order: [{t, id, cfi, spine}], device times. until / since: device epoch bounds"""
    out = []
    for t, msg in parse_lines(path):
        if until is not None and t > until:
            continue
        if since is not None and t < since:
            continue
        s = SPOKE.search(msg)
        if s:
            out.append({"t": t, "id": int(s.group(1)), "cfi": s.group(2), "spine": s.group(3)})
    return out


def renderer_gone_times(path, since=None):
    return [t for t, msg in parse_lines(path) if RENDERER_GONE.search(msg) and (since is None or t >= since)]


def db_row(dbdir, collection, key):
    path = os.path.join(dbdir, "core-store.db")
    if not os.path.exists(path):
        return None
    con = sqlite3.connect(path)
    try:
        r = con.execute("select v from kv where collection = ? and k = ?", (collection, key)).fetchone()
    finally:
        con.close()
    return json.loads(r[0]) if r else None


def db_rows(dbdir, collection):
    path = os.path.join(dbdir, "core-store.db")
    con = sqlite3.connect(path)
    try:
        return [json.loads(v) for (v,) in con.execute("select v from kv where collection = ?", (collection,)).fetchall()]
    finally:
        con.close()


def by_cfi_map(sp):
    m = {}
    for s in sp:
        m.setdefault(s["cfi"], s)  # the first time a sentence was spoken
    return m


def longest_gap(sp):
    gaps = [b["t"] - a["t"] for a, b in zip(sp, sp[1:])]
    return max(gaps) if gaps else 0.0


def load_json(path):
    with open(path) as f:
        return json.load(f)


def cmd_clock(probes, log, marker):
    """Each probe is a `log` line sent by the host between two host times: h1, h2. The device epoch of the line is the device
    time of the same instant, so host-minus-device = (h1 + h2) / 2 - device. The probe with the shortest round trip is used."""
    lines = parse_lines(log)
    cands = []
    with open(probes) as f:
        for raw in f:
            parts = raw.split()
            if len(parts) != 3:
                continue
            i, h1, h2 = parts[0], float(parts[1]), float(parts[2])
            hits = [t for t, msg in lines if msg.strip() == marker + i]
            if hits:
                cands.append((h2 - h1, (h1 + h2) / 2 - hits[-1]))
    if not cands:
        sys.stderr.write("no clock probe found in the device log\n")
        return 1
    rtt, off = min(cands)
    sys.stderr.write("clock probes: %d answered, best round trip %.3f s\n" % (len(cands), rtt))
    print("%.3f" % off)
    return 0


def cmd_parse(cap):
    sp = spokes(cap)
    if not sp:
        emit("FAIL", "parse spoke lines", "0 readAloud spoke lines in " + cap)
        return
    emit("PASS", "parse spoke lines", f"{len(sp)} spoke lines, ids {sp[0]['id']}..{sp[-1]['id']}, first t={sp[0]['t']:.3f}, last t={sp[-1]['t']:.3f}")


def cmd_crash(cap, dbdir, book, crash_host, out_json, offset):
    crash_t = float(crash_host) - offset
    try:
        sp = spokes(cap, until=crash_t)
    except OSError as e:
        return fail_all("speech ran until the crash", f"cannot read {cap}: {e}")
    if not sp:
        return emit("FAIL", "speech ran until the crash", "no readAloud: spoke lines before the crash in the capture")
    last = sp[-1]
    first = sp[0]
    silent = crash_t - last["t"]
    longest = longest_gap(sp)
    limit = longest + GAP_SLACK
    ok = 0 <= silent <= limit
    emit("PASS" if ok else "FAIL", "speech ran until the crash",
         f"{len(sp)} sentences, first id {first['id']} at device t={first['t']:.1f}, last id {last['id']} at device t={last['t']:.3f}; "
         f"crash at device t={crash_t:.3f} (host {float(crash_host):.3f} minus offset {offset:.3f}): silent gap {silent:.2f} s, "
         f"longest sentence gap {longest:.2f} s, limit {limit:.2f} s")
    gone = renderer_gone_times(cap, since=crash_t - 2.0)
    try:
        prog = db_row(dbdir, "localMediaProgress", book)
        sess = db_row(dbdir, "readAloud", "session")
    except Exception as e:  # a missing or unreadable store is a failed check, not a traceback
        emit("FAIL", "saved state readable", f"store could not be read: {e}")
        return
    if prog is None or sess is None:
        return emit("FAIL", "saved state present after the crash", f"progress={prog is not None} session={sess is not None}")
    by_cfi = by_cfi_map(sp)
    by_id = {s["id"]: s for s in sp}
    P = by_cfi.get(prog.get("ebookLocation"))
    if P is None:
        emit("FAIL", "local ebook position is a spoken sentence", f"saved ebookLocation {prog.get('ebookLocation')} is not among the spoken sentences")
        P_t = P_id = None
    else:
        lag = last["t"] - P["t"]
        ok = 0 <= lag <= LAG_LIMIT_EBOOK and P["id"] <= last["id"]
        emit("PASS" if ok else "FAIL", "local ebook position 0..15 s behind, never ahead",
             f"saved sentence id {P['id']}, last spoken id {last['id']}, lag {lag:.2f} s (limit {LAG_LIMIT_EBOOK:g}), ahead={P['id'] > last['id']}")
        P_t, P_id = P["t"], P["id"]
    S = by_cfi.get(sess.get("cfi")) or by_id.get(sess.get("sentenceId"))
    if S is None:
        emit("FAIL", "session record is a spoken sentence", f"session cfi {sess.get('cfi')} sentenceId {sess.get('sentenceId')} not among the spoken sentences")
        S_t = S_id = None
    else:
        lag = last["t"] - S["t"]
        ok = 0 <= lag <= LAG_LIMIT_SESSION and S["id"] <= last["id"]
        emit("PASS" if ok else "FAIL", "session record 0..3 s behind",
             f"session sentence id {S['id']}, last spoken id {last['id']}, lag {lag:.2f} s (limit {LAG_LIMIT_SESSION:g}), ahead={S['id'] > last['id']}")
        S_t, S_id = S["t"], S["id"]
    pct_prog = float(prog.get("ebookProgress") or 0) * 100
    pct_sess = float(sess.get("percent") or 0)
    diff = abs(pct_prog - pct_sess)
    emit("PASS" if diff <= PCT_LIMIT else "FAIL", "percent of local progress matches the session",
         f"progress {pct_prog:.3f} %, session {pct_sess:.3f} %, difference {diff:.3f} (limit {PCT_LIMIT:g})")
    with open(out_json, "w") as f:
        json.dump({"lastId": last["id"], "lastT": last["t"], "crashT": crash_t, "crashHost": float(crash_host),
                   "rendererGoneT": gone[0] if gone else None,
                   "savedId": P_id, "savedT": P_t,
                   "progressCfi": prog.get("ebookLocation"), "sessionId": S_id, "sessionCfi": sess.get("cfi"),
                   "pctProgress": pct_prog, "pctSession": pct_sess, "run1Capture": cap}, f)


def cmd_renderer(cap, crash_host, offset):
    """The renderer crash: when the 'renderer gone' line came, and whether speech went on without the watch"""
    crash_t = float(crash_host) - offset
    gone = renderer_gone_times(cap, since=crash_t - 2.0)
    if not gone:
        return emit("INFO", "renderer", "no 'renderer gone' line in the capture")
    t_gone = gone[0]
    after = [s for s in spokes(cap, since=t_gone) ]
    if not after:
        return emit("INFO", "renderer", f"'renderer gone' at device t={t_gone:.3f}; no speech after it in the capture")
    gap = after[0]["t"] - t_gone
    emit("INFO", "renderer", f"'renderer gone' at device t={t_gone:.3f}; first speech {gap:.1f} s after it (silent gap {gap:.1f} s), "
         f"{len([s for s in after if s['t'] > t_gone + 5])} sentences more than 5 s after it")


def cmd_renderer_speech(cap, crash_host, offset):
    crash_t = float(crash_host) - offset
    gone = renderer_gone_times(cap, since=crash_t - 2.0)
    if not gone:
        print(0)
        return 0
    after = [s for s in spokes(cap, since=gone[0]) if s["t"] > gone[0] + 5]
    print(1 if after else 0)
    return 0


def resume_check(cap, c, ref, dbdir, book, run1_capture_label):
    """The first sentence after the resume (ref: device time of the resume command) is the saved place, and the saved place
    after it does not go back more than the window. Returns nothing; emits the checks."""
    if c.get("savedId") is None:
        return emit("FAIL", "resume analysis", "the saved place was not among the spoken sentences of the first run")
    run1_sp = spokes(run1_capture_label, until=c["crashT"])
    run1_cfi = by_cfi_map(run1_sp)
    saved_id, saved_t = c["savedId"], c["savedT"]
    after = spokes(cap, since=ref)
    if not after:
        return emit("FAIL", "resumed speech after the watch start", "no spoken sentence after the resume")
    first = after[0]
    silent = first["t"] - ref
    F = run1_cfi.get(first["cfi"])
    if F is None:
        return emit("FAIL", "first sentence after resume is at the saved place",
                    f"first spoken after resume (id {first['id']}, cfi {first['cfi']}) is not a sentence of the first run: ahead of it")
    F_id = F["id"]
    detail = (f"first spoken after the watch start: book sentence {F_id} (run-1 id), saved place sentence {saved_id}, "
              f"silent gap {silent:.1f} s after the command (device clock)")
    if F_id <= 0 and saved_id > 2:
        emit("FAIL", "resume does not restart the book", "RESTART FROM THE BEGINNING: " + detail)
    elif F_id > saved_id + 1:
        emit("FAIL", "first sentence after resume is at the saved place", "ahead of the saved place: " + detail)
    elif F_id < saved_id:
        back = saved_t - F["t"]
        ok = back <= LAG_LIMIT_EBOOK
        emit("PASS" if ok else "FAIL", "first sentence after resume is at the saved place",
             f"{detail}; {back:.1f} s behind the saved place (limit {LAG_LIMIT_EBOOK:g} s)")
    else:
        emit("PASS", "first sentence after resume is at the saved place", detail)
    try:
        p2 = db_row(dbdir, "localMediaProgress", book)
    except Exception as e:
        return emit("FAIL", "saved place does not go backwards after resume", f"store could not be read: {e}")
    if p2 is None:
        return emit("FAIL", "saved place does not go backwards after resume", "no local progress after the resume")
    P2 = run1_cfi.get(p2.get("ebookLocation"))
    if P2 is None or P2["id"] >= saved_id:
        return emit("PASS", "saved place does not go backwards after resume", f"ebookLocation {p2.get('ebookLocation')} is at or after the saved place")
    back = saved_t - P2["t"]
    ok = back <= LAG_LIMIT_EBOOK
    emit("PASS" if ok else "FAIL", "saved place does not go backwards after resume",
         f"saved place now sentence {P2['id']}, {back:.1f} s behind the saved place (limit {LAG_LIMIT_EBOOK:g} s)")


def cmd_resume(cap, crash_json, resume_host, offset, dbdir, run1, book):
    try:
        c = load_json(crash_json)
    except (OSError, ValueError) as e:
        return emit("FAIL", "resume analysis", f"no crash analysis ({crash_json}): {e}")
    ref = float(resume_host) - offset
    resume_check(cap, c, ref, dbdir, book, run1)


def cmd_ui(dbdir, book, title, crash_json, cap, ref, offset):
    try:
        c = load_json(crash_json)
    except (OSError, ValueError) as e:
        return emit("FAIL", "ui analysis", f"no crash analysis: {e}")
    try:
        items = db_rows(dbdir, "localLibraryItems")
        sess = db_row(dbdir, "readAloud", "session") or {}
    except Exception as e:
        return emit("FAIL", "the book is in the library once", f"store could not be read: {e}")
    same = [i for i in items if (i.get("media") or {}).get("metadata", {}).get("title") == title]
    ok_once = len(same) == 1 and same[0].get("id") == book
    emit("PASS" if ok_once else "FAIL", "the book is in the library once",
         f"{len(same)} local item(s) titled {title}, id {same[0].get('id') if same else None}")

    # the session place: at or after the saved place, and not further ahead than the time since the resume allows
    if ref == "renderer":
        ref_dev = c.get("rendererGoneT")
        label = "renderer-gone line"
        if ref_dev is None:
            return emit("FAIL", "the session is at or after the saved place", "no 'renderer gone' time in the crash analysis")
    else:
        ref_dev = float(ref) - offset
        label = "resume command"
    saved_cfi = c.get("progressCfi")
    name = "the session is at or after the saved place, not ahead of the time since the resume"
    sp_after = spokes(cap, since=ref_dev)
    if not sp_after:
        return emit("FAIL", name, f"no speech after the {label} in {cap}")
    F = sp_after[0]
    silent = F["t"] - ref_dev
    C = sess.get("cfi")
    if F["cfi"] != saved_cfi:
        return emit("FAIL", name, f"the speech after the {label} started at {F['cfi']}, not at the saved place {saved_cfi}")
    try:
        now_dev = float(sess["savedAt"]) / 1000.0
    except (KeyError, TypeError, ValueError):
        return emit("FAIL", name, "the session record has no savedAt")
    match = None
    for s in sp_after:
        if s["cfi"] == C:
            match = s
            break
    allowed = now_dev - ref_dev
    if match is None:
        behind = ""
        try:
            run1 = by_cfi_map(spokes(c["run1Capture"], until=c["crashT"]))
            old = run1.get(C)
        except (OSError, KeyError):
            old = None
        if old is not None:
            behind = f"BEHIND the saved place: session sentence {old['id']} of the first run, saved place sentence {c.get('savedId')}"
        return emit("FAIL", name, behind or f"session cfi {C} was not spoken after the {label}")
    ahead = match["t"] - F["t"]
    ok = ahead <= allowed + AHEAD_SLACK
    emit("PASS" if ok else "FAIL", name,
         f"session at {C} (after the resume, speech #{sp_after.index(match)}), {ahead:.1f} s of speech after the saved place; "
         f"{allowed:.1f} s since the {label} (session saved at device t={now_dev:.3f}), allowance {allowed + AHEAD_SLACK:.1f} s; "
         f"silent gap {silent:.1f} s before the first speech")


def main(argv):
    if len(argv) < 2:
        emit("FAIL", "analysis", "usage: readaloud_analyze.py clock|parse|crash|renderer|renderer-speech|resume|ui ...")
        return 0
    cmd, args = argv[1], argv[2:]
    try:
        if cmd == "clock":
            return cmd_clock(args[0], args[1], args[2])
        if cmd == "parse":
            cmd_parse(args[0])
        elif cmd == "crash":
            cmd_crash(args[0], args[1], args[2], args[3], args[4], float(args[5]))
        elif cmd == "renderer":
            cmd_renderer(args[0], args[1], float(args[2]))
        elif cmd == "renderer-speech":
            return cmd_renderer_speech(args[0], args[1], float(args[2]))
        elif cmd == "resume":
            cmd_resume(args[0], args[1], args[2], float(args[3]), args[4], args[5], args[6])
        elif cmd == "ui":
            cmd_ui(args[0], args[1], args[2], args[3], args[4], args[5], float(args[6]))
        else:
            emit("FAIL", "analysis", f"unknown command {cmd}")
    except IndexError:
        emit("FAIL", "analysis", f"missing arguments for {cmd}")
    except Exception as e:  # never a traceback into the run
        emit("FAIL", f"analysis {cmd}", f"{type(e).__name__}: {e}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
