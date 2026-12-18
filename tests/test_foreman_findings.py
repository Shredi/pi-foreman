"""scripts/foreman_findings.py: the path and symbol helpers of the bench scorer, and `record`, which takes the findings of a
reviewer's verdict record as JSON (never report text)."""
import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import _isolation  # noqa: E402,F401  (agent dir -> temp)
import foreman_findings as ff  # noqa: E402
import foreman_review_bench as rb  # noqa: E402

FILES = ["app/client.py", "tests/test_client.py"]


def record(argv, stdin):
    out, err = io.StringIO(), io.StringIO()
    fake = mock.Mock(buffer=io.BytesIO(stdin.encode()))
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), mock.patch.object(sys, "stdin", fake):
        rc = ff.main(argv)
    return rc, out.getvalue(), err.getvalue()


class Helpers(unittest.TestCase):
    def test_text_readers_are_gone(self):
        for n in ("verdict_of", "items_of", "fail_units", "fail_evidence", "located_findings", "VERDICT_RE", "ITEM_RE"):
            self.assertFalse(hasattr(ff, n), n)
            self.assertFalse(hasattr(rb, n) and n != "located_findings", n)
        self.assertEqual(rb.SCORER_VERSION, 4)

    def test_names_file_and_symbols(self):
        self.assertTrue(ff.names_file("see client.py:3", "app/client.py", FILES))
        self.assertFalse(ff.names_file("see client.py:3", "app/client.py", FILES + ["lib/client.py"]))
        self.assertEqual(ff.patch_files("--- a/x.py\n+++ b/x.py\n--- /dev/null\n+++ b/y.py\n"), ["x.py", "y.py"])
        self.assertEqual(ff.symbols_of({"description": "ReportStore.read joins paths"}), ["ReportStore"])

    def test_finding_id_triple(self):
        self.assertEqual(ff.finding_id("a.py", 38, "race"), ff.finding_id("a.py", 36, "race"))
        self.assertNotEqual(ff.finding_id("a.py", 38, "race"), ff.finding_id("a.py", 38, None))
        self.assertEqual(len(ff.finding_id("a.py", None, None)), 12)


class RecordInput(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.agent = Path(self.tmp.name) / "agent"
        self.files = Path(self.tmp.name) / "files.txt"
        self.files.write_text("\n".join(FILES), "utf-8")

    def call(self, stdin, *extra):
        return record(["record", "--session", "s1", "--gate", "item", "--model", "m", "--rung", "0", "--primary", "1",
                       "--role", "reviewer", "--run-id", "r1", "--source", "live", "--head", "abc", "--verdict", "FAIL",
                       "--agent-dir", str(self.agent), *extra], stdin)

    def stored(self):
        p = self.agent / "pi-foreman" / "state" / "findings" / "s1.jsonl"
        return [json.loads(ln) for ln in p.read_text("utf-8").splitlines()]

    def test_findings_and_items_come_from_the_json(self):
        data = {"items": [3, 1, 1, "V", True, 0],
                "findings": [{"file": "app/client.py", "line": 38, "class": "secret-log", "note": "logs it"},
                             {"file": "app/client.py", "line": 39, "class": "secret-log", "note": "same band"},
                             {"file": "app/client.py", "line": 7, "class": "no-such-class", "note": "x" * 300},
                             {"file": "app/other.py", "line": 2, "class": "race", "note": "not in the diff"},
                             {"file": "/etc/passwd", "line": 1}, {"file": "../x.py"}, {"line": 4}, "text", {"file": 3}]}
        rc, out, _err = self.call(json.dumps(data), "--files-from", str(self.files))
        self.assertEqual(rc, 0)
        res = json.loads(out)
        self.assertEqual(res["verdict"], "FAIL")
        self.assertEqual(res["items"], [1, 3])
        self.assertEqual([(f["file"], f["line"], f["class"]) for f in res["findings"]],
                         [("app/client.py", 38, "secret-log"), ("app/client.py", 7, None)])
        self.assertEqual(len(res["findings"][1]["note"]), ff.MAX_NOTE)
        review, *findings = self.stored()
        self.assertEqual((review["items"], review["findings"], review["verdict"]), ([1, 3], 2, "FAIL"))
        self.assertEqual([f["id"] for f in findings], [f["id"] for f in res["findings"]])

    def test_without_a_file_list_every_repo_relative_file_counts(self):
        rc, out, _err = self.call(json.dumps({"findings": [{"file": "app/other.py", "line": 2}]}))
        self.assertEqual((rc, len(json.loads(out)["findings"])), (0, 1))

    def test_report_text_or_bad_json_records_the_review_without_findings(self):
        for stdin in ("VERDICT: FAIL\n2. FAIL app/client.py:38 logs the bearer token\n", "[1, 2]"):
            rc, out, err = self.call(stdin, "--files-from", str(self.files))
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(out)["findings"], [])
            self.assertIn("record", err)
        self.assertEqual([r["type"] for r in self.stored()], ["review", "review"])

    def test_class_other_is_stored_on_a_finding(self):
        self.assertIn("other", ff.CLASSES)
        rc, out, _err = self.call(json.dumps({"findings": [{"file": "app/client.py", "line": 3, "class": "other", "note": "x"}]}))
        self.assertEqual(json.loads(out)["findings"][0]["class"], "other")

    def test_advice_becomes_advice_rows_without_counting_as_findings(self):
        data = {"findings": [{"file": "app/client.py", "line": 3, "class": "other", "note": "bug"}],
                "advice": [{"kind": "later", "note": "rename it", "file": "app/client.py", "line": 9},
                           {"kind": "now", "note": "add a doc line"},
                           {"kind": "defect", "note": "not advice"}, {"kind": "now", "note": " "}, {"note": "no kind"}, "text"]}
        rc, out, _err = self.call(json.dumps(data), "--files-from", str(self.files))
        self.assertEqual(rc, 0)
        self.assertEqual(len(json.loads(out)["findings"]), 1)
        review, finding, *advice = self.stored()
        self.assertEqual((review["findings"], finding["type"]), (1, "finding"))
        self.assertEqual([(a["type"], a["kind"], a["file"], a["line"], a["note"]) for a in advice],
                         [("advice", "later", "app/client.py", 9, "rename it"), ("advice", "now", None, None, "add a doc line")])

    def test_extract_is_gone(self):
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(ff.main(["extract", "--files-from", str(self.files)]), 2)


class LedgerItemsHelpers(unittest.TestCase):
    def test_ledger_items_ignores_done_when_picking_newest_and_reads_done_sibling(self):
        import os
        with tempfile.TemporaryDirectory() as tmp:
            wf = Path(tmp) / ".workflow"
            wf.mkdir()
            live = wf / "LEDGER-alpha.md"
            done = wf / "LEDGER-alpha.done.md"
            other_done = wf / "LEDGER-older.done.md"
            live.write_text("# Ledger: alpha\n\n- [ ] 2. open item\n", "utf-8")
            done.write_text("- [x] 1. closed item\n- [~] deferred: later — 3. deferred item\n", "utf-8")
            other_done.write_text("- [x] 1. wrong older done\n- [x] 2. wrong open\n", "utf-8")
            os.utime(live, (1000, 1000))
            os.utime(done, (2000, 2000))
            os.utime(other_done, (3000, 3000))
            self.assertEqual(ff.ledger_items(tmp, [1, 2, 3]), [
                "1. closed item",
                "2. open item",
                "3. deferred item",
            ])

    def test_ledger_items_skips_symlink_done_sibling(self):
        import os
        with tempfile.TemporaryDirectory() as tmp:
            wf = Path(tmp) / ".workflow"
            wf.mkdir()
            live = wf / "LEDGER-alpha.md"
            live.write_text("# Ledger: alpha\n\n- [ ] 2. open item\n", "utf-8")
            outside = Path(tmp) / "outside.md"
            outside.write_text("- [x] 1. secret\n", "utf-8")
            os.symlink(str(outside), str(wf / "LEDGER-alpha.done.md"))
            self.assertEqual(ff.ledger_items(tmp, [1, 2]), ["2. open item"])


class Rescoring(unittest.TestCase):
    def test_score_from_the_record_of_each_fixture_cell(self):
        cells = json.loads((ROOT / "tests" / "fixtures" / "review_bench_cells.json").read_text("utf-8"))
        self.assertGreaterEqual(len(cells), 10)
        for c in cells:
            self.assertTrue(rb.has_record(c), c["name"])
            self.assertEqual(rb.score(c["record"], c["ground_truth"], c["files"]), c["expected"], c["name"])


if __name__ == "__main__":
    unittest.main()
