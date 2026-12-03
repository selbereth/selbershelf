#!/usr/bin/env python3
"""Device-free tests of scripts/e2e/readaloud_analyze.py. Run: python3 scripts/e2e/test_readaloud_analyze.py

Each test writes a small logcat capture (epoch format) and a core-store.db (table kv) into a temp dir, runs the analyzer's
commands, and checks the STATUS column of the output. Host times are device time plus OFFSET, as the shell script passes them.
"""
import contextlib
import io
import json
import os
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import readaloud_analyze as a  # noqa: E402

OFFSET = 12.1
BOOK = "local-readE2E-1"
TITLE = "ReadE2E1"


def line(t, tag, msg):
    return "  %.3f  100  100 I %s: %s\n" % (t, tag, msg)


def spoke(t, i, cfi):
    return line(t, "CoreHost", "readAloud: spoke id=%d cfi=%s spine=0 queued=1" % (i, cfi))


def write_db(dirpath, progress_cfi, session_cfi, session_saved_ms, percent=0.0, sentence_id=None):
    os.makedirs(dirpath, exist_ok=True)
    con = sqlite3.connect(os.path.join(dirpath, "core-store.db"))
    con.execute("create table kv (collection TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (collection, k))")
    rows = [
        ("localMediaProgress", BOOK, {"ebookLocation": progress_cfi, "ebookProgress": percent / 100.0}),
        ("readAloud", "session", {"cfi": session_cfi, "sentenceId": sentence_id, "percent": percent, "savedAt": session_saved_ms}),
        ("localLibraryItems", BOOK, {"id": BOOK, "media": {"metadata": {"title": TITLE}}}),
    ]
    for coll, k, v in rows:
        con.execute("insert into kv values (?, ?, ?)", (coll, k, json.dumps(v)))
    con.commit()
    con.close()


def run(*argv):
    """Runs the analyzer's main() and returns the (status, name, detail) rows it printed"""
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        a.main(["readaloud_analyze.py"] + [str(x) for x in argv])
    rows = []
    for ln in buf.getvalue().splitlines():
        parts = ln.split("\t")
        if len(parts) == 3:
            rows.append(tuple(parts))
    return rows


def status_of(rows, name_prefix):
    matches = [r for r in rows if r[1].startswith(name_prefix)]
    if not matches:
        raise AssertionError("no check named %r in %r" % (name_prefix, rows))
    return matches[0][0]


class ReadAloudAnalyzerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="readaloud-analyze-test-")

    def path(self, name):
        return os.path.join(self.tmp, name)

    def run1(self, sentences, gap=6.0, start=1000.0):
        """Run-1 capture: sentence i spoken at start + i * gap (device time), cfi 'cfi-i'"""
        out = []
        for i in range(sentences):
            out.append(spoke(start + i * gap, i, "cfi-%d" % i))
        return out

    def test_passing_run_stays_within_the_longest_sentence_gap(self):
        # 20 sentences 6 s apart, one sentence gap of 9 s, the crash 2 s after the last sentence (device clock)
        times = [1000.0]
        for i in range(1, 20):
            times.append(times[-1] + (9.0 if i == 10 else 6.0))
        lines = [spoke(t, i, "cfi-%d" % i) for i, t in enumerate(times)]
        last = times[-1]  # time of the last spoken sentence
        crash_dev = last + 2.0
        cap = self.path("run1.txt")
        with open(cap, "w") as f:
            f.writelines(lines)
        db = self.path("db")
        write_db(db, "cfi-19", "cfi-19", int(last * 1000), percent=50.0, sentence_id=19)
        out_json = self.path("crash.json")
        rows = run("crash", cap, db, BOOK, crash_dev + OFFSET, out_json, OFFSET)
        self.assertEqual(status_of(rows, "speech ran until the crash"), "PASS", rows)
        self.assertEqual(status_of(rows, "local ebook position"), "PASS", rows)

    def test_real_stall_fails(self):
        # speech ran for 60 s, then nothing for 40 s, then the crash: the longest gap is 6 s, so 40 s is a stall
        lines = self.run1(10, gap=6.0)
        last = 1000.0 + 9 * 6.0
        cap = self.path("run1.txt")
        with open(cap, "w") as f:
            f.writelines(lines)
        db = self.path("db")
        write_db(db, "cfi-9", "cfi-9", int(last * 1000), percent=10.0, sentence_id=9)
        rows = run("crash", cap, db, BOOK, (last + 40.0) + OFFSET, self.path("crash.json"), OFFSET)
        self.assertEqual(status_of(rows, "speech ran until the crash"), "FAIL", rows)
        detail = [r for r in rows if r[1] == "speech ran until the crash"][0][2]
        self.assertIn("silent gap 40.00 s", detail)

    def test_resume_behind_the_saved_place_fails(self):
        # first run ends at sentence 9 (saved place). The watch resume speaks 9, 10, 11 and the session then reads sentence 7
        cap1 = self.path("run1.txt")
        lines1 = self.run1(10, gap=6.0)
        with open(cap1, "w") as f:
            f.writelines(lines1)
        last = 1000.0 + 9 * 6.0
        crash_json = self.path("crash.json")
        crash_dev = last + 1.0
        db_crash = self.path("db-crash")
        write_db(db_crash, "cfi-9", "cfi-9", int(last * 1000), percent=10.0, sentence_id=9)
        rows = run("crash", cap1, db_crash, BOOK, crash_dev + OFFSET, crash_json, OFFSET)
        self.assertEqual(status_of(rows, "speech ran until the crash"), "PASS", rows)

        # the resume: the watch command at device 1100, speech starts with the saved sentence 9 at 1101
        resume_dev = 1100.0
        cap2 = self.path("resume.txt")
        with open(cap2, "w") as f:
            f.write(line(resume_dev + 0.5, "PebbleDebug", "handled {\"0\":9}"))
            f.write(spoke(1101.0, 56, "cfi-9"))
            f.write(spoke(1107.0, 57, "cfi-10"))
            f.write(spoke(1113.0, 58, "cfi-11"))
        db_resume = self.path("db-resume")
        write_db(db_resume, "cfi-9", "cfi-7", int(1113.5 * 1000), percent=10.0)
        rows = run("resume", cap2, crash_json, resume_dev + OFFSET, OFFSET, db_resume, cap1, BOOK)
        self.assertEqual(status_of(rows, "first sentence after resume"), "PASS", rows)

        # the UI check: the session says cfi-7 (sentence 7 of the first run), behind the saved sentence 9
        db_ui = self.path("db-ui")
        write_db(db_ui, "cfi-9", "cfi-7", int(1113.5 * 1000), percent=10.0)
        rows = run("ui", db_ui, BOOK, TITLE, crash_json, cap2, resume_dev + OFFSET, OFFSET)
        name = "the session is at or after the saved place"
        self.assertEqual(status_of(rows, name), "FAIL", rows)
        detail = [r for r in rows if r[1].startswith(name)][0][2]
        self.assertIn("BEHIND", detail)

    def test_resume_at_or_after_the_saved_place_passes(self):
        # same first run; the resume speaks 9, 10, 11, 12 and the session sits at 12 saved 1 s after it was spoken
        cap1 = self.path("run1.txt")
        with open(cap1, "w") as f:
            f.writelines(self.run1(10, gap=6.0))
        last = 1000.0 + 9 * 6.0
        crash_json = self.path("crash.json")
        db_crash = self.path("db-crash")
        write_db(db_crash, "cfi-9", "cfi-9", int(last * 1000), percent=10.0, sentence_id=9)
        run("crash", cap1, db_crash, BOOK, last + 1.0 + OFFSET, crash_json, OFFSET)
        resume_dev = 1100.0
        cap2 = self.path("resume.txt")
        with open(cap2, "w") as f:
            f.write(spoke(1101.0, 56, "cfi-9"))
            f.write(spoke(1107.0, 57, "cfi-10"))
            f.write(spoke(1113.0, 58, "cfi-11"))
            f.write(spoke(1119.0, 59, "cfi-12"))
        db_ui = self.path("db-ui")
        write_db(db_ui, "cfi-9", "cfi-12", 1120000, percent=10.0)
        rows = run("ui", db_ui, BOOK, TITLE, crash_json, cap2, resume_dev + OFFSET, OFFSET)
        self.assertEqual(status_of(rows, "the session is at or after the saved place"), "PASS", rows)


if __name__ == "__main__":
    unittest.main()
