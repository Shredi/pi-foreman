"""scripts/foreman_update_check.py asks GitHub, not the registry, about a git pin: what the source of the fork has that the pin lacks."""
from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.parse
from unittest import mock
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import foreman_update_check as uc  # noqa: E402

PIN = "0123456789abcdef0123456789abcdef01234567"
SPEC = "github:me/fork#" + PIN


class Hub:
    """A stand-in for the GitHub API of one fork: me/fork of them/source. `fail` replaces one answer ("repo", "releases" or
    "compare:<ref>") by (status, remaining, body) or an exception."""

    def __init__(self, ahead=None, releases=(), parent="them/source", branch="main", fail=None):
        self.ahead, self.releases, self.parent, self.branch, self.fail = ahead or {}, releases, parent, branch, fail or {}
        self.paths, self.limits = [], []

    def __call__(self, path, timeout):
        self.paths.append(path)
        self.limits.append(timeout)
        if "/compare/" in path:
            ref = urllib.parse.unquote(path.rsplit(":", 1)[1].split("?")[0])
            call, doc = "compare:" + ref, {"ahead_by": self.ahead.get(ref, 0)}
        elif "/releases?" in path:
            call, doc = "releases", [{"draft": False, "prerelease": False, **e} if isinstance(e, dict) else e for e in self.releases]
        else:
            call, doc = "repo", {"fork": True, "parent": {"full_name": self.parent, "default_branch": self.branch}}
        fail = self.fail.get(call)
        if isinstance(fail, Exception):
            raise fail
        return fail or (200, "59", json.dumps(doc))


def ask(hub, pin=SPEC):
    return uc.ask_source(pin, hub, uc.source_budget(lambda: 0))


def text(hub, pin=SPEC):
    """The report lines of one git pin, after the package name."""
    row = uc.check({"name": "x", "version": pin}, None, hub, uc.source_budget(lambda: 0))
    return uc.render([row]).splitlines()[:-1]


class ForkPinTest(unittest.TestCase):
    def test_git_spec_forms_skip_lookup(self):
        def boom(name):
            raise AssertionError("registry must not be asked for a fork pin")

        for spec in (SPEC, SPEC.replace("github:", "git+https://github.com/"), SPEC.replace("github:", "git+ssh://git@github.com/")):
            row = uc.check({"name": "pi-intercom", "version": spec, "mode": "bundled"}, boom, Hub())
            self.assertTrue(row["fork"], spec)
            self.assertEqual(row["source"]["repo"], "them/source", spec)

    def test_check_skips_lookup(self):
        def boom(name):
            raise AssertionError("registry must not be asked for a fork pin")

        row = uc.check({"name": "pi-intercom", "version": SPEC, "mode": "bundled"}, boom, Hub())
        self.assertTrue(row["fork"])
        self.assertIsNone(row["error"])
        self.assertEqual(uc.render([row]).splitlines()[0], "pi-intercom: fork pin 01234567 of me/fork, source them/source")

    def test_main_prints_line_and_checks_others(self):
        lock = {"schema": 1, "packages": [
            {"name": "pi-intercom", "version": SPEC, "mode": "bundled"},
            {"name": "other", "version": "1.0.0", "mode": "bundled"},
        ]}
        seen = []

        def fetcher(name):
            seen.append(name)
            return {"dist-tags": {"latest": "1.0.0"}, "versions": {"1.0.0": {}}}

        with tempfile.TemporaryDirectory() as d, mock.patch.dict(os.environ, {"PI_CODING_AGENT_DIR": str(Path(d) / "agent")}):
            f = Path(d) / "lock.json"
            f.write_text(json.dumps(lock), encoding="utf-8")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = uc.main(["--lock", str(f)], fetcher, Hub())
        self.assertEqual(rc, 0)
        self.assertIn("pi-intercom: fork pin 01234567 of me/fork, source them/source\n  no new commits on main\n  the source has no GitHub releases\nother: ", out.getvalue())
        self.assertNotIn("pi-intercom", seen)
        self.assertIn("other", seen)


class SourceTest(unittest.TestCase):
    def test_new_commits_and_releases(self):
        hub = Hub({"main": 18, "v2.0.0": 4, "v1.0.0": 0}, [{"tag_name": "v3.0.0-rc.1", "prerelease": True}, {"tag_name": "draft", "draft": True},
                  {"tag_name": "v2.0.0", "published_at": "2026-10-04T10:00:00Z"}, {"tag_name": "v1.0.0"}, {"tag_name": "v0.9.0"}])
        url = "https://github.com/me/fork/compare/%s...them:source:main" % PIN
        self.assertEqual(text(hub), ["x: fork pin 01234567 of me/fork, source them/source", "  18 new commits on main: " + url,
                                     "  1 new release: v2.0.0 (2026-10-04)", "  to take them, see docs/install.md"])
        compare = "/repos/me/fork/compare/%s...them:source:%%s?per_page=1&page=2" % PIN
        self.assertEqual(hub.paths, ["/repos/me/fork", compare % "main", "/repos/them/source/releases?per_page=30", compare % "v2.0.0", compare % "v1.0.0"])
        self.assertEqual(ask(hub), {
            "fork": "me/fork", "commit": PIN, "repo": "them/source", "branch": "main", "newCommits": 18,
            "releases": [{"version": "v2.0.0", "published": "2026-10-04", "url": "https://github.com/them/source/releases/tag/v2.0.0"}],
            "releasesListed": 5, "stableListed": 3, "url": url, "error": None, "releasesError": None})

    def test_nothing_new_and_release_texts(self):
        rc = {"tag_name": "v2", "prerelease": True}
        for hub, want in (
            (Hub({"main": 0}, [{"tag_name": "v1"}]), ["no new commits on main", "no new GitHub release"]),
            (Hub({"main": 0}), ["no new commits on main", "the source has no GitHub releases"]),
            (Hub({"main": 1}), ["1 new commit on main", "the source has no GitHub releases"]),
            (Hub({"main": 0}, [rc]), ["no new commits on main", "no stable GitHub release among the newest 30"]),
            (Hub({"main": 2}, [rc]), ["2 new commits on main", "no stable GitHub release among the newest 30"]),
            (Hub({"main": 0, "v2": 1}, [{"tag_name": "v2", "published_at": "soon"}]), ["no new commits on main", "1 new release: v2 (?)"]),
            (Hub({"main": 2, "v2": 1}, [{"tag_name": "v2"}, {"tag_name": "v1"}], fail={"compare:v1": (404, None, None)}), ["2 new commits on main", "releases not checked (HTTP 404)"]),
        ):
            got = [line.strip().split(": https://")[0] for line in text(hub)[1:3]]
            self.assertEqual(got, want)

    def test_at_least_five(self):
        def says(stable, more=()):
            tags = [{"tag_name": "v%d" % i} for i in range(stable)]
            return text(Hub({"main": 1, **{t["tag_name"]: 1 for t in tags}}, tags + list(more)))[2].split(":")[0]
        self.assertEqual(says(6), "  at least 5 new releases")
        self.assertEqual(says(5, [{"tag_name": "rc", "prerelease": True}] * 25), "  at least 5 new releases")
        self.assertEqual(says(5), "  5 new releases")

    def test_failed_lookups_read_not_checked(self):
        for answer, reason in (((403, "0", None), "rate limited"), ((403, "3", None), "HTTP 403"), ((403, None, None), "HTTP 403"), ((429, None, None), "rate limited"),
                               ((404, None, None), "HTTP 404"), ((500, None, None), "HTTP 500"), ((200, None, "{bad"), "unexpected answer"), ((200, None, None), "unexpected answer"),
                               ((200, None, "NaN"), "unexpected answer"), ((200, None, '{"fork":"yes","ahead_by":true}'), "unexpected answer"),
                               (TimeoutError(), "no answer"), (OSError("down"), "no answer")):
            for call, first in (("repo", "x: git pin 01234567 of me/fork"), ("compare:main", "x: fork pin 01234567 of me/fork, source them/source")):
                self.assertEqual(text(Hub(fail={call: answer})), [first, "  source not checked (%s)" % reason], (call, reason))
            self.assertEqual(text(Hub(fail={"releases": answer}))[1:], ["  no new commits on main", "  releases not checked (%s)" % reason])
        for ahead in ("-1", "1.5", '"18"', "true", "null", "1e999", str(2 ** 53)):
            hub = Hub(fail={"compare:main": (200, None, '{"ahead_by":%s}' % ahead)})
            self.assertEqual(text(hub)[1:], ["  source not checked (unexpected answer)"], ahead)
        self.assertEqual(ask(Hub(fail={"compare:main": (200, None, '{"ahead_by":18.0}')}))["newCommits"], 18)

    def test_no_question_without_a_github_fork_and_commit(self):
        for pin, first, reason in (("git+ssh://git@example.test/fork#" + PIN, "x: git pin", "not a GitHub address"), ("github:<owner>/r#" + PIN, "x: git pin", "not a GitHub address"),
                                   ("github:me/..#" + PIN, "x: git pin", "not a GitHub address"), ("github:me/fork", "x: git pin", "the pin names no commit"),
                                   ("github:me/fork#v1.0.0", "x: git pin", "the pin names no commit")):
            hub = Hub()
            self.assertEqual((text(hub, pin), hub.paths), ([first, "  source not checked (%s)" % reason], []), pin)
        self.assertEqual(text(Hub(fail={"repo": (200, None, '{"fork":false}')})), ["x: git pin 01234567 of me/fork", "  source not checked (not a fork on GitHub)"])

    def test_encoded_names(self):
        name = "a#b/c+d@e=f,g-h"
        enc = "a%23b%2Fc%2Bd%40e%3Df%2Cg-h"
        hub = Hub({name: 3, name + ".1": 1}, [{"tag_name": name + ".1"}], parent="them/renamed", branch=name)
        out = ask(hub)
        self.assertEqual(hub.paths[1], "/repos/me/fork/compare/%s...them:renamed:%s?per_page=1&page=2" % (PIN, enc))
        self.assertEqual(hub.paths[3], "/repos/me/fork/compare/%s...them:renamed:%s.1?per_page=1&page=2" % (PIN, enc))
        self.assertEqual((uc.commits_text(out), out["releases"][0]["url"]), ("3 new commits on " + name, "https://github.com/them/renamed/releases/tag/%s.1" % enc))

    def test_hostile_names(self):
        for parent in ("../x", "a/b/c", "a/..", "a/.", "a\u0007/b", "-a/b", "a/b\n", 3):
            hub = Hub(parent=parent)
            self.assertEqual((ask(hub)["error"], ask(hub)["repo"], hub.paths), ("unexpected answer", None, ["/repos/me/fork"] * 2), parent)
        for bad in (".", "a/./b", "a//b", "a..b", "a/..", "x/", "a b", "a\nb", "a\n", "-x", "a?b", "\u00e9", "a" * 201, 3):
            hub = Hub(branch=bad)
            self.assertEqual((ask(hub)["error"], len(hub.paths)), ("unexpected answer", 1), bad)
            hub = Hub({"main": 1}, [{"tag_name": "v1"}, {"tag_name": bad}])
            out = ask(hub)
            self.assertEqual((out["releasesError"], out["releases"], len(hub.paths)), ("unexpected answer", [], 3), bad)
        for releases in ([None], [{"tag_name": "v1", "draft": "no"}]):
            self.assertEqual(ask(Hub({"main": 1}, releases))["releasesError"], "unexpected answer")

    def test_shared_budget_ends_the_calls_and_the_registry_rows_still_print(self):
        now = [0.0]
        hub = Hub({"main": 1})

        def slow(path, timeout):
            now[0] += 8
            return hub(path, timeout)

        lock = {"packages": [{"name": "one", "version": SPEC}, {"name": "two", "version": SPEC}, {"name": "other", "version": "1.0.0"}]}
        with tempfile.TemporaryDirectory() as d, mock.patch.dict(os.environ, {"PI_CODING_AGENT_DIR": str(Path(d) / "agent")}):
            f = Path(d) / "lock.json"
            f.write_text(json.dumps(lock), encoding="utf-8")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                uc.main(["--lock", str(f)], lambda name: {"dist-tags": {"latest": "1.0.0"}}, slow, clock=lambda: now[0])
        self.assertEqual(hub.limits, [10, 10, 4])
        self.assertIn("  the source has no GitHub releases\n", out.getvalue())
        self.assertIn("two: git pin 01234567 of me/fork\n  source not checked (no answer)\nother: pinned 1.0.0, latest 1.0.0\n", out.getvalue())


if __name__ == "__main__":
    unittest.main()
