#!/usr/bin/env python3
"""Analysis for scripts/e2e/readaloud-watch-crash.sh (read-aloud crash e2e, debug build, no server).

Every command prints one check per line as STATUS<TAB>name<TAB>detail (STATUS is PASS, FAIL or INFO). It never raises:
an unreadable input is reported as a FAIL line, so the shell script can always go on to the next step.

  parse   CAPTURE                                         count the readAloud spoke lines (parser self-test)
  crash   CAPTURE DBDIR BOOK CRASH_T OUT_JSON             saved state after the crash (CRASH_T: host epoch of the crash command)
  resume  CAPTURE CRASH_JSON RESUME_T DBDIR RUN1_CAPTURE  the first sentence after the watch resume, and the saved place after it
  ui      DBDIR BOOK TITLE CRASH_JSON                     the library and the session after the UI opened

Capture lines are logcat -v epoch: "  1796278371.219  5658  5658 I CoreHost: readAloud: spoke id=0 cfi=... spine=0 queued=115".
"""
import json
import os
import re
import sqlite3
import sys

LINE = re.compile(r"^\s*(\d+\.\d+)\s+\d+\s+\d+\s+[VDIWEF]\s+(\S+?)\s*:\s?(.*)$")
SPOKE = re.compile(r"readAloud: spoke id=(\d+) cfi=(\S+) spine=(\S+) queued=(\d+)")
LAG_LIMIT_EBOOK = 15.0  # seconds of speech the saved ebook position may be behind the last spoken sentence
LAG_LIMIT_SESSION = 3.0  # seconds the session record may be behind
PCT_LIMIT = 1.0


def emit(status, name, detail):
    detail = " ".join(str(detail).split())
    print(f"{status}\t{name}\t{detail}")


def fail_all(name_prefix, why):
    emit("FAIL", name_prefix, why)


def spokes(path, until=None):
    """Spoken sentences in capture order: [{t, id, cfi, spine}] (until: drop lines after this host epoch)"""
    out = []
    with open(path, errors="replace") as f:
        for raw in f:
            m = LINE.match(raw.rstrip("\n"))
            if not m:
                continue
            t = float(m.group(1))
            if until is not None and t > until:
                continue
            s = SPOKE.search(m.group(3))
            if s:
                out.append({"t": t, "id": int(s.group(1)), "cfi": s.group(2), "spine": s.group(3)})
    return out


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


def cmd_parse(cap):
    sp = spokes(cap)
    if not sp:
        emit("FAIL", "parse spoke lines", "0 readAloud spoke lines in " + cap)
        return
    emit("PASS", "parse spoke lines", f"{len(sp)} spoke lines, ids {sp[0]['id']}..{sp[-1]['id']}, first t={sp[0]['t']:.3f}, last t={sp[-1]['t']:.3f}")


def cmd_crash(cap, dbdir, book, crash_t, out_json):
    try:
        sp = spokes(cap, until=crash_t)
    except OSError as e:
        return fail_all("spoken sentences logged", f"cannot read {cap}: {e}")
    if not sp:
        return emit("FAIL", "spoken sentences logged", "no readAloud: spoke lines before the crash in the capture")
    last = sp[-1]
    first = sp[0]
    gap_end = crash_t - last["t"]
    emit("PASS" if gap_end <= 10 else "FAIL", "speech ran until the crash",
         f"{len(sp)} sentences, first id {first['id']} at t={first['t']:.1f}, last id {last['id']} {gap_end:.1f} s before the crash")
    try:
        prog = db_row(dbdir, "localMediaProgress", book)
        sess = db_row(dbdir, "readAloud", "session")
    except Exception as e:  # a missing or unreadable store is a failed check, not a traceback
        prog = sess = None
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
        json.dump({"lastId": last["id"], "lastT": last["t"], "crashT": crash_t, "savedId": P_id, "savedT": P_t,
                   "progressCfi": prog.get("ebookLocation"), "sessionId": S_id, "sessionCfi": sess.get("cfi"),
                   "pctProgress": pct_prog, "pctSession": pct_sess, "run1Capture": cap}, f)


def cmd_resume(cap, crash_json, resume_t, dbdir, run1, book):
    try:
        c = json.load(open(crash_json))
    except (OSError, ValueError) as e:
        return emit("FAIL", "resume analysis", f"no crash analysis ({crash_json}): {e}")
    if c.get("savedId") is None:
        return emit("FAIL", "resume analysis", "the saved place was not among the spoken sentences of the first run")
    run1_sp = spokes(run1, until=c["crashT"])
    run1_cfi = by_cfi_map(run1_sp)
    run1_id = {s["id"]: s for s in run1_sp}
    saved_id, saved_t = c["savedId"], c["savedT"]
    after = [s for s in spokes(cap) if s["t"] >= resume_t]
    if not after:
        return emit("FAIL", "resumed speech after the watch start", "no spoken sentence after the resume")
    first = after[0]
    F = run1_cfi.get(first["cfi"])
    if F is None:
        return emit("FAIL", "first sentence after resume is at the saved place",
                    f"first spoken after resume (id {first['id']}, cfi {first['cfi']}) is not a sentence of the first run: ahead of it")
    F_id = F["id"]
    detail = f"first spoken after the watch start: book sentence {F_id} (run-1 id), saved place sentence {saved_id}, {first['t'] - resume_t:.1f} s after the command"
    if F_id <= 0 and saved_id > 2:
        return emit("FAIL", "resume does not restart the book", "RESTART FROM THE BEGINNING: " + detail)
    if F_id > saved_id + 1:
        return emit("FAIL", "first sentence after resume is at the saved place", "ahead of the saved place: " + detail)
    if F_id < saved_id:
        back = saved_t - F["t"]
        ok = back <= LAG_LIMIT_EBOOK
        return emit("PASS" if ok else "FAIL", "first sentence after resume is at the saved place",
                    f"{detail}; {back:.1f} s behind the saved place (limit {LAG_LIMIT_EBOOK:g} s)")
    emit("PASS", "first sentence after resume is at the saved place", detail)
    # the saved place after the resume must not go backwards more than the window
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


def cmd_ui(dbdir, book, title, crash_json):
    try:
        c = json.load(open(crash_json))
    except (OSError, ValueError) as e:
        c = {}
        emit("INFO", "ui analysis", f"no crash analysis: {e}")
    try:
        items = db_rows(dbdir, "localLibraryItems")
        sess = db_row(dbdir, "readAloud", "session") or {}
    except Exception as e:
        return emit("FAIL", "the book is in the library once", f"store could not be read: {e}")
    same = [i for i in items if (i.get("media") or {}).get("metadata", {}).get("title") == title]
    ok_once = len(same) == 1 and same[0].get("id") == book
    emit("PASS" if ok_once else "FAIL", "the book is in the library once",
         f"{len(same)} local item(s) titled {title}, id {same[0].get('id') if same else None}")
    ok_place = bool(c) and (sess.get("cfi") in (c.get("sessionCfi"), c.get("progressCfi")))
    emit("PASS" if ok_place else "FAIL", "the session still points at the saved place",
         f"session cfi {sess.get('cfi')} (saved session cfi {c.get('sessionCfi')}, saved progress cfi {c.get('progressCfi')})")


def main(argv):
    if len(argv) < 2:
        emit("FAIL", "analysis", "usage: readaloud_analyze.py parse|crash|resume|ui ...")
        return 0
    cmd, args = argv[1], argv[2:]
    try:
        if cmd == "parse":
            cmd_parse(args[0])
        elif cmd == "crash":
            cmd_crash(args[0], args[1], args[2], float(args[3]), args[4])
        elif cmd == "resume":
            cmd_resume(args[0], args[1], float(args[2]), args[3], args[4], args[5])
        elif cmd == "ui":
            cmd_ui(args[0], args[1], args[2], args[3])
        else:
            emit("FAIL", "analysis", f"unknown command {cmd}")
    except IndexError:
        emit("FAIL", "analysis", f"missing arguments for {cmd}")
    except Exception as e:  # never a traceback into the run
        emit("FAIL", f"analysis {cmd}", f"{type(e).__name__}: {e}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
