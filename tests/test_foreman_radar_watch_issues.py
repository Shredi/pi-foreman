"""Watch window, issues sources: `foreman radar --json` passes `kind` (issues only) and the item `note` of watch.json on; config accepts `kind`."""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "scripts"))

import test_foreman_radar_watch as base  # noqa: E402
import foreman_config as fc  # noqa: E402


CMD = base.CMD


class RadarWatchIssuesTests(base.RadarWatchTests):
    def test_kind_and_note_are_passed_on(self):
        self.configure({"sidebar": {"watch": {"sources": {"iss": CMD, "ci": CMD, "other": CMD}}}})
        item = {"id": "o/r#1", "title": "#1 x", "state": "info", "note": "updated, 3 comments"}
        self.put_watch({"v": 1, "at": 1, "sources": {"iss": {"lastRun": 5, "ok": True, "kind": "issues", "items": [item]},
                                                      "ci": {"lastRun": 5, "ok": True, "kind": "jobs", "items": []},
                                                      "other": {"lastRun": 5, "ok": True, "kind": 7, "items": []}}})
        w = self.doc()["watch"]
        self.assertEqual(w["iss"], {"ok": True, "lastRun": 5, "kind": "issues", "items": [item]})
        self.assertNotIn("kind", w["ci"])
        self.assertNotIn("kind", w["other"])

    def test_the_config_schema_takes_kind(self):
        import os
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            agent = Path(tmp) / "agent"
            agent.mkdir()
            (agent / "foreman.json").write_text(json.dumps({"sidebar": {"watch": {"sources": {"iss": {"command": "c", "kind": "issues"}, "bad": {"command": "c", "kind": "tickets"}}}}}))
            old = os.environ.get("PI_CODING_AGENT_DIR")
            os.environ["PI_CODING_AGENT_DIR"] = str(agent)
            try:
                res = fc.load_config(project_dir=tmp)
            finally:
                os.environ.pop("PI_CODING_AGENT_DIR", None) if old is None else os.environ.update(PI_CODING_AGENT_DIR=old)
            text = "\n".join(res["errors"] + res["warnings"])
            self.assertEqual(res["errors"], ["sidebar.watch.sources.bad.kind: must be one of jobs, issues"], text)


if __name__ == "__main__":
    unittest.main()
