import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import foreman_bench as fb  # noqa: E402
import foreman_config as fc  # noqa: E402

SEED = {"providers": {"p": {"ranks": [{"match": m, "tier": i} for i, m in enumerate(("best", "middle", "everyday"))]}}}
REPLACEMENT = 'write "model": ["<everyday>:<level>", "<strongest>:<level>"]'
EXPECTED = {
    "claude-bridge": (("claude-sonnet-5-5:medium", "claude-opus-5-5:medium"),) * 2,
    "claude-bridge-sonnet-reviewer": (("claude-sonnet-5-5:medium", "claude-opus-5-5:medium"),) * 2,
    "github-copilot": (("gpt-6-luna:medium", "gpt-6.1-terra:medium"), ("gpt-6-luna:low", "gpt-6.1-terra:low")),
    "google": (("gemini-3.8-flash:medium", "gemini-3.1-pro-preview:medium"),) * 2,
    "openai": (("gpt-6-luna:medium", "gpt-6.1-terra:medium"),) * 2,
    "openai-codex": (("gpt-6-luna:medium", "gpt-6.1-terra:medium"), ("gpt-6-luna:low", "gpt-6.1-terra:low")),
    "inexpensive": (("everyday:medium",),) * 2,
}


def apply(path, name, *flags):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = fc.main(["apply-preset", name, "--agent-dir", str(path.parent), *flags])
    return rc, out.getvalue(), err.getvalue()


class ChildModelListsTest(unittest.TestCase):
    def test_model_refs_require_id_and_reject_whitespace_and_controls(self):
        invalid = (":high", "fake/", "fake/:high", "/x", "fake/two words", "fa ke/id", "fake/a :high", "fake/a\u00a0b", "fake/a\u2028b", "fake/a\u0085b", "fake/a\u0001b", "fake/a\u202eb", "\ufefffake/x", "fake/x\n")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "foreman.json"
            for role in ("builder", "reviewer"):
                for ref in invalid:
                    for value in (ref, ["fake/valid", ref]):
                        with self.subTest(role=role, value=value):
                            path.write_text(json.dumps({"providers": {"p": {"roles": {role: {"model": value}}}}}), encoding="utf-8")
                            result = fc.load_config(agent_dir=tmp)
                            key = f"providers.p.roles.{role}.model"
                            issue = next((message for message in result["errors"] if message.startswith(key + ":")), "")
                            self.assertTrue(issue)
                            self.assertNotRegex(issue, r"[\x00-\x1f\x7f-\x9f\u2028\u2029\u202e\ufeff]")
                            with self.assertRaises(fc.ConfigError) as caught:
                                fc.resolve_role(result["config"], role, "p")
                            self.assertEqual(str(caught.exception), f"{key} is invalid")
                padded = " \u00a0fake/x:high\u2003 "
                for value in (padded, [padded]):
                    path.write_text(json.dumps({"providers": {"p": {"roles": {role: {"model": value}}}}}), encoding="utf-8")
                    result = fc.load_config(agent_dir=tmp)
                    self.assertEqual(result["errors"], [])
                    expected = "fake/x" if role == "builder" else ["fake/x:high"] if isinstance(value, list) else "fake/x:high"
                    self.assertEqual(fc.resolve_role(result["config"], role, "p")["model"], expected)
            path.write_text(json.dumps({"providers": {"p": {"fallback": {"provider": "q"}}, "q": {"roles": {"builder": {"model": "fake/:high"}}}}}), encoding="utf-8")
            result = fc.load_config(agent_dir=tmp)
            self.assertTrue(any(message.startswith("providers.q.roles.builder.model:") for message in result["errors"]))
            with self.assertRaises(fc.ConfigError) as caught:
                fc.resolve_role(result["config"], "builder", "p")
            self.assertEqual(str(caught.exception), "providers.q.roles.builder.model is invalid")

    def test_presets_keep_effective_child_entries(self):
        self.assertEqual(set(EXPECTED), set(fc.preset_names()))
        for name, want in EXPECTED.items():
            with self.subTest(preset=name), tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "foreman.json"
                path.write_text(json.dumps(SEED), encoding="utf-8")
                rc, _, err = apply(path, name)
                self.assertEqual(rc, 0, err)
                res = fc.load_config(agent_dir=tmp)
                self.assertEqual(res["errors"], [])
                p = ("claude-bridge" if name == "claude-bridge-sonnet-reviewer" else "p" if name == "inexpensive" else name)
                for role, refs in zip(("builder", "explorer"), want, strict=True):
                    entries = fc.resolve_role(res["config"], role, p)["entries"]
                    self.assertEqual([f"{m['model']}:{m['thinking']}" for m in entries], [f"{p}/{ref}" for ref in refs])

    def test_apply_cleans_old_keys_with_both_dry_run_paths_and_backups(self):
        for name in ("google", "inexpensive"):
            with self.subTest(preset=name), tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "foreman.json"
                original = fc.deep_merge(SEED, {"providers": {"p": {"roles": {"builder": {"model": "p/everyday", "strong": {"model": "p/best"}}}}}, "quiet": True})
                data = json.dumps(original, separators=(",", ":")).encode()
                path.write_bytes(data)
                for flags in [("--dry-run",), ()]:
                    rc, out, err = apply(path, name, *flags)
                    self.assertEqual(rc, 0, err)
                    self.assertIn(f"existing providers.p.roles.builder.strong removed; {REPLACEMENT}", err)
                    if flags:
                        self.assertEqual(path.read_bytes(), data)
                        self.assertEqual(sorted(p.name for p in path.parent.iterdir()), ["foreman.json"])
                        if name == "inexpensive":
                            self.assertIn("dry run: nothing written", out)
                        else:
                            self.assertTrue(json.loads(out)["quiet"])
                    else:
                        saved = json.loads(path.read_bytes())
                        self.assertTrue(saved["quiet"])
                        self.assertNotIn("strong", saved["providers"]["p"]["roles"]["builder"])
                        self.assertEqual(next(path.parent.glob("foreman.json.bak-*")).read_bytes(), data)

    def test_bench_includes_cross_provider_entries_and_refuses_strong(self):
        row = {"provider": "p", "roles": {"builder": {"model": ["p/a", "q/b:high", "r/c:low"]}}}
        self.assertEqual(fb.row_providers(row), ["p", "q", "r"])
        row["roles"]["builder"]["strong"] = {"model": "p/old"}
        with self.assertRaises(ValueError) as caught:
            fb.row_providers(row)
        self.assertEqual(str(caught.exception), f"roles.builder.strong removed; {REPLACEMENT}")

    def test_overlay_strong_marks_fallback_role_without_capping_written_level(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            overlay = root / "overlay.json"
            overlay.write_text(json.dumps({"providers": {"q": {"roles": {"builder": {"strong": {"model": "q/old"}}}}}}), encoding="utf-8")
            (root / "foreman.json").write_text(json.dumps({"maxThinking": "low", "providers": {"p": {"fallback": {"provider": "q"}}, "q": {"roles": {"builder": {"model": "q/a:high", "thinking": "off"}}}}}), encoding="utf-8")
            res = fc.load_config(agent_dir=tmp, l3_paths=[overlay])
            self.assertIn(f"L3:overlay.json providers.q.roles.builder.strong removed; {REPLACEMENT}", res["warnings"])
            role = fc.resolve_role(res["config"], "builder", "p")
            self.assertEqual(role["entries"], [{"model": "q/a", "level": "high", "thinking": "low"}])
            self.assertIs(role["modelListOutdated"], True)
