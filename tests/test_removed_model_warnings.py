import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import foreman_config as fc  # noqa: E402

RANK = "; a model that is not on the list needs a `reason` and must rank below the foreman"
SIZING = "; put the model for risky work last"
LEGACY = {
    "ladder": {"childPolicy": "below", "rolePolicy": {"builder": "below"}, "equalOnStrongRisk": True,
               "strongOnRevision": False, "sizing": {"enabled": False, "strongRisks": [], "topRisks": [], "topRung": "p/a"},
               "research": {"factCriticalRung": "p/a"}},
    "roles": {"builder": {"strongOnRevision": False}},
    "providers": {"p": {"strongOnRevision": False, "ranks": [{"match": "a", "tier": 0}, {"match": "b", "tier": 1},
                                                             {"match": "c", "tier": 2}],
                        "roles": {"builder": {"model": "p/a", "strong": {"model": "p/b"}}}}},
}
REMOVALS = {
    **{f"ladder.{k}": RANK for k in ("childPolicy", "rolePolicy", "equalOnStrongRisk")},
    **{f"ladder.sizing.{k}": SIZING for k in LEGACY["ladder"]["sizing"]},
    "ladder.strongOnRevision": "", "roles.builder.strongOnRevision": "", "providers.p.strongOnRevision": "",
    "ladder.research.factCriticalRung": "; tag [research]",
    "providers.p.roles.builder.strong": '; write "model": ["<everyday>:<level>", "<strongest>:<level>"]',
}


class RemovedModelWarningsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.user = self.root / "foreman.json"
        self.raw = json.dumps(LEGACY)
        self.user.write_text(self.raw, encoding="utf-8")

    def assert_warnings(self, warnings, layer):
        for key, suffix in REMOVALS.items():
            prefix = f"{layer} {key} "
            self.assertEqual([w for w in warnings if w.startswith(prefix)], [f"{prefix}removed{suffix}"])

    def test_removed_paths_warn_once_in_each_layer(self):
        overlay = self.root / "extra.json"
        overlay.write_text(self.raw, encoding="utf-8")
        project = self.root / "project"
        (project / ".pi").mkdir(parents=True)
        (project / ".pi" / "foreman.json").write_text(self.raw, encoding="utf-8")
        result = fc.load_config(agent_dir=str(self.root), project_dir=str(project), trusted_project=True,
                                l3_paths=[str(overlay)], session_json=self.raw)
        self.assertEqual(result["errors"], [])
        for layer in ("L3:extra.json", "L2", "project", "session"):
            self.assert_warnings(result["warnings"], layer)

    def test_apply_preset_and_dry_run_warn_once_for_both_preset_types(self):
        for name in ("google", "inexpensive"):
            for dry in (True, False):
                with self.subTest(preset=name, dry=dry):
                    self.user.write_text(self.raw, encoding="utf-8")
                    out, err = io.StringIO(), io.StringIO()
                    args = ["apply-preset", name, "--agent-dir", str(self.root)]
                    if name == "inexpensive":
                        args += ["--foreman", "p/a"]
                    if dry:
                        args += ["--dry-run"]
                    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                        rc = fc.main(args)
                    self.assertEqual(rc, 0, err.getvalue())
                    self.assert_warnings(err.getvalue().splitlines(), "existing")
                    if dry:
                        self.assertEqual(self.user.read_text(encoding="utf-8"), self.raw)
                        if name == "inexpensive":
                            self.assertIn("dry run: nothing written", out.getvalue())
                            continue
                        result = json.loads(out.getvalue())
                    else:
                        result = json.loads(self.user.read_text(encoding="utf-8"))
                    for key in REMOVALS:
                        item = result
                        for segment in key.split("."):
                            item = item.get(segment, {})
                        self.assertEqual(item, {}, key)
