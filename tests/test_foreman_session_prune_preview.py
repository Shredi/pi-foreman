"""`foreman session prune --dry-run` previews every phase of the real run (mark, remote terminals, local terminals and worktrees)
without changing session state, and in a session `prune` touches only the entries that session opened.

All tests use temp agent dirs, the fake hc of tests/fakes (found through PATH) and temp git repos: no real hc, herdr or session."""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS))
sys.path.insert(0, str(TESTS.parent / "scripts"))
from test_foreman_session_remote import RemoteBase, lines_of  # noqa: E402
import foreman_session as fs  # noqa: E402
import safe_ops  # noqa: E402

SKIP = "(opened by another session; --all includes it)"
CLOSED = "4:closed:-:0"
LINE = re.compile(r"^(would|may|unknown) (.+?) (\S+)  (fm-\S+)(?:  \((.*)\))?$")


def child_of(label):
    return "fm-%s-abc123" % label


class PreviewBase(RemoteBase):
    """One `world` is an agent dir, a fake-hc state dir, a repo with managed worktrees; `build` makes two identical ones."""

    def setUp(self):
        super().setUp()
        self.now = time.time()
        # no host hc or Herdr: HC_BIN is the fake and HERDR_BIN names no file (so `herdr_pane_ids` finds no Herdr), in `run_main`
        # (through self.env) and in a direct call (through the patched environment)
        fake_hc = shutil.which("hc", path=str(self.hcbin))
        isolated = {"HC_BIN": fake_hc, "HERDR_BIN": str(self.tmp / "no-herdr")}
        self.env.update(isolated)
        patched = mock.patch.dict(os.environ, isolated)
        patched.start()
        self.addCleanup(patched.stop)
        self.leaks = []
        real_run = subprocess.run

        def run(argv, *args, **kwargs):
            exe = Path(str(argv[0] if isinstance(argv, (list, tuple)) else argv))
            if exe.stem in ("hc", "herdr") and str(exe) != fake_hc:
                self.leaks.append(list(argv))
                return subprocess.CompletedProcess(argv, 3, b"", b"not_found")
            return real_run(argv, *args, **kwargs)
        interceptor = mock.patch.object(subprocess, "run", run)
        interceptor.start()
        self.addCleanup(interceptor.stop)
        self.addCleanup(lambda: self.assertEqual(self.leaks, [], "a test ran a host hc or herdr"))

    def git(self, cwd, *args):
        return subprocess.run(["git", "-C", str(cwd), "-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid"]
                              + list(args), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=True).stdout.decode()

    def world(self, name="w"):
        root = self.tmp / name
        w = {"root": root, "adir": root / "agent", "hc": root / "hcstate", "log": root / "hc.log", "entries": [], "terminals": {},
             "repo": root / "repo"}
        w["adir"].mkdir(parents=True)
        w["hc"].mkdir()
        w["repo"].mkdir()
        (w["adir"] / "foreman.json").write_text(json.dumps({"close": {"worktreeDir": str(root / "wts" / "<repo>")},
                                                            "sessions": {"machines": {"alpha": {"parentName": "beta"}}}}), "utf-8")
        self.git(w["repo"], "init", "-q", "-b", "main")
        (w["repo"] / "a.txt").write_text("a\n", "utf-8")
        self.git(w["repo"], "add", "a.txt")
        self.git(w["repo"], "commit", "-q", "-m", "init")
        return w

    def worktree(self, w, name, detach=False):
        path = w["root"] / "wts" / "repo" / name
        self.git(w["repo"], "worktree", "add", "-q", *(["--detach", str(path)] if detach else ["-b", name, str(path)]))
        return str(path)

    def add(self, w, label, status="closed", terminal=None, address=None, **over):
        """A registry entry; `terminal` a dict for the fake hc (state/name/...), put at `address` (default tN)."""
        child = child_of(label)
        entry = {"label": label, "child": child, "handoff": str(w["root"] / "handoffs" / label), "status": status, "backend": "hc",
                 "parent": "me"}
        if terminal is not None:
            address = address or "t%d" % (len(w["terminals"]) + 1)
            entry["hc"] = {"address": address, "space": None}
            w["terminals"][address] = dict({"address": address, "name": fs.hc_name(child), "state": "finished", "labels": {}}, **terminal)
        entry.update(over)
        w["entries"].append(entry)
        return entry

    def save(self, w):
        fs.write_registry(w["adir"], {"version": 1, "sessions": w["entries"]})
        (w["hc"] / "terminals.json").write_text(json.dumps(w["terminals"]), "utf-8")
        (w["hc"] / "counter").write_text("50", "utf-8")

    def prune(self, w, *args, alive=False, **env):
        """`prune` against the world; (code, stdout, stderr, hc calls)."""
        w["log"].unlink(missing_ok=True)
        env = dict({"PI_CODING_AGENT_DIR": str(w["adir"]), "FAKE_HC_STATE": str(w["hc"]), "FAKE_HC_LOG": str(w["log"])}, **env)
        with mock.patch.object(fs, "process_alive", return_value=alive), mock.patch.object(fs.time, "time", return_value=self.now):
            code, out, err = self.run_main("prune", "--agent-dir", str(w["adir"]), *args, **env)
        return code, out, err, lines_of(w["log"])

    def registry(self, w):
        return {s["child"]: s for s in fs.read_registry(w["adir"])["sessions"]}

    @staticmethod
    def actions(out):
        """{(certainty, verb, child)} of the preview lines after the pruned count."""
        rows = [LINE.match(l) for l in out.splitlines()]
        return {(m.group(1), m.group(2), m.group(4)) for m in rows if m}

    def snapshot(self, root):
        rows = {}
        for dirpath, dirs, files in os.walk(root):
            for name in files + dirs:
                p = Path(dirpath) / name
                st = p.lstat()
                digest = hashlib.sha256(p.read_bytes()).hexdigest() if p.is_file() and not p.is_symlink() else None
                # Exception: git may freshen the mtime of `.git/sharedindex.*` (the split index) without changing a byte, so
                # those files are compared by size and bytes only; every other path keeps the strict mtime.
                mtime = None if name.startswith("sharedindex.") else st.st_mtime_ns
                rows[str(p.relative_to(root))] = (st.st_size, mtime, digest)
        return rows


class NoSideEffects(PreviewBase):
    """T1: the preview reads only; the tree, the hc calls, the repo and the worktrees stay as they were."""

    def test_nothing_changes_and_only_read_verbs_reach_hc(self):
        w = self.world()
        wt = self.worktree(w, "fin")
        os.utime(Path(wt) / "a.txt", (self.now - 500, self.now - 500))  # a stale index entry: a plain `git status` would refresh it
        self.add(w, "fin", terminal={}, cwd=wt, worktreePending=True)
        self.add(w, "old", terminal={"state": "live"}, reapSeenAt=self.now - 600)
        self.add(w, "gone", "open", hc={"address": "t77", "space": None}, cwd=str(w["root"]))
        self.add(w, "rcl", "closing", machine="alpha", hc={"address": "alpha/t5", "space": None}, attach={"address": "t8"})
        w["terminals"]["alpha/t5"] = {"address": "alpha/t5", "state": "finished", "labels": {}}
        w["terminals"]["t8"] = {"address": "t8", "state": "live", "labels": {}}
        self.save(w)
        before_tree, before_git = self.snapshot(w["root"]), self.git(w["repo"], "worktree", "list") + self.git(w["repo"], "branch")
        with mock.patch.object(safe_ops, "archive_before_remove") as archive, mock.patch.object(safe_ops, "remove_worktree") as remove:
            code, out, err, calls = self.prune(w, "--dry-run")
        self.assertEqual(code, 0, err)
        archive.assert_not_called()
        remove.assert_not_called()
        self.assertEqual({c[0] for c in calls}, {"ls", "get"}, calls)
        self.assertFalse((w["adir"] / "pi-foreman" / "state" / "sessions.lock").exists())
        after_tree = self.snapshot(w["root"])
        after_tree.pop("hc.log", None)
        before_tree.pop("hc.log", None)
        self.assertEqual(after_tree, before_tree)
        self.assertEqual(self.git(w["repo"], "worktree", "list") + self.git(w["repo"], "branch"), before_git)
        self.assertIn("would prune gone", out)
        self.assertIn("further actions", out)

    def test_git_optional_locks_is_set_during_the_preview_and_restored(self):
        w = self.world()
        self.add(w, "a", "open", hc={"address": "t77", "space": None})
        self.save(w)
        seen = []
        real = fs.reap_local_closed

        def spy(*a, **k):
            seen.append(os.environ.get("GIT_OPTIONAL_LOCKS"))
            return real(*a, **k)
        with mock.patch.object(fs, "reap_local_closed", side_effect=spy), mock.patch.dict(os.environ):
            os.environ.pop("GIT_OPTIONAL_LOCKS", None)
            self.prune(w, "--dry-run")
            self.assertNotIn("GIT_OPTIONAL_LOCKS", os.environ)
            self.prune(w)
        self.assertEqual(seen, ["0", None])
        self.assertIsNone(fs.PREVIEW)

    def test_the_registry_a_preview_returns_is_a_copy(self):
        w = self.world()
        self.add(w, "a", "open", hc={"address": "t77", "space": None})
        self.save(w)
        fs.PREVIEW = fs.Preview(None)
        try:
            first = fs.read_registry(w["adir"])
            first["sessions"][0]["status"] = "changed"
            self.assertEqual(fs.read_registry(w["adir"])["sessions"][0]["status"], "open")
            fs.write_registry(w["adir"], first)
            first["sessions"][0]["status"] = "again"
            self.assertEqual(fs.read_registry(w["adir"])["sessions"][0]["status"], "changed")
        finally:
            fs.PREVIEW = None
        self.assertEqual(self.registry(w)["fm-a-abc123"]["status"], "open")  # disk untouched


class Equivalence(PreviewBase):
    """T2: the same world, previewed and then run for real, names what the real run does."""

    def build(self, name):
        w = self.world(name)
        wt = self.worktree(w, "fin")
        self.add(w, "fin", terminal={}, cwd=wt, worktreePending=True)  # finished terminal, close-flow closed, worktree to go
        self.add(w, "old", terminal={"state": "live"}, reapSeenAt=self.now - 600)  # live past the grace: ended and removed
        self.add(w, "new", terminal={"state": "live"})  # first sighting: nothing yet
        self.add(w, "gone", "open", hc={"address": "t77", "space": None})  # phase 1 prunes it; the reap then sees no terminal
        self.add(w, "rcl", "closing", machine="alpha", hc={"address": "alpha/t5", "space": None}, attach={"address": "t8"})
        self.add(w, "rlive", "closing", machine="alpha", hc={"address": "alpha/t6", "space": None}, closeTriedAt=self.now - 10000)
        w["terminals"]["alpha/t5"] = {"address": "alpha/t5", "state": "finished", "labels": {}}
        w["terminals"]["alpha/t6"] = {"address": "alpha/t6", "state": "live", "labels": {}, "foreground": {"name": "bash"}}
        w["terminals"]["t8"] = {"address": "t8", "state": "live", "labels": {}}
        self.save(w)
        return w, wt

    def effects(self, w, calls, wt, before):
        by_address = {e["hc"]["address"]: e["child"] for e in w["entries"] if isinstance(e.get("hc"), dict)}
        found = {("remove terminal", by_address[c[1]]) for c in calls if c[0] == "rm"}
        found |= {("end program", by_address[c[1]]) for c in calls if c[0] == "kill" and c[1] in by_address}
        found |= {("end attach terminal", child_of("rcl")) for c in calls if c[0] == "kill" and c[1] == "t8"}
        if not Path(wt).exists():
            found.add(("remove worktree (and branch if merged)", child_of("fin")))
        now = self.registry(w)
        found |= {("close", c) for c, s in now.items() if s["status"] == "closed" and before[c]["status"] in ("closing", "open") and s.get("machine")}
        found |= {("reopen", c) for c, s in now.items() if s["status"] == "open" and before[c]["status"] == "closing"}
        removed = {c for v, c in found if v == "remove terminal"}
        found |= {("mark reaped", c) for c, s in now.items() if s.get("reaped") and not before[c].get("reaped") and c not in removed}
        return found

    def test_would_is_done_and_everything_done_is_named(self):
        pw, pwt = self.build("p")
        rw, rwt = self.build("r")
        before = self.registry(rw)
        code, preview, err, calls = self.prune(pw, "--dry-run")
        self.assertEqual(code, 0, err)
        code, real, err, calls = self.prune(rw)
        self.assertEqual(code, 0, err)
        named = self.actions(preview)
        done = self.effects(rw, calls, rwt, before)
        would = {(v, c) for (cert, v, c) in named if cert == "would"}
        named_any = {(v, c) for (_, v, c) in named}
        # phase 1's own marks are the `would prune` lines (they have no verb here)
        self.assertEqual(sorted(re.findall(r"would prune \S+  (\S+)", preview)), [child_of("gone")])
        for item in would:
            self.assertIn(item, done, "previewed but not done: %s" % (item,))
        for item in done:
            self.assertIn(item, named_any, "done but not previewed: %s" % (item,))
        # the entry the first phase prunes reaches the local pass and the reap in the preview as it does in the real run
        self.assertIn(("would", "mark reaped", child_of("gone")), named)
        self.assertTrue(self.registry(rw)[child_of("gone")]["reaped"])
        self.assertIn(("may", "end program", child_of("new")), named)
        self.assertEqual(self.registry(rw)[child_of("new")].get("reaped"), None)
        self.assertEqual(preview.count("further actions"), 1)

    def test_a_preview_counts_what_it_names_and_the_uncertain_ones(self):
        w, _ = self.build("c")
        _, out, _, _ = self.prune(w, "--dry-run")
        lines = [m for m in map(LINE.match, out.splitlines()) if m]
        total = re.search(r"^(\d+) further actions \((\d+) uncertain\)$", out, re.M)
        self.assertEqual((int(total.group(1)), int(total.group(2))), (len(lines), len([m for m in lines if m.group(1) != "would"])))

    def test_a_prune_closed_entry_blocks_a_worktree_in_both_runs(self):
        for dry in (True, False):
            with self.subTest(dry=dry):
                w = self.world("k%d" % dry)
                wt = self.worktree(w, "shared")
                self.add(w, "h", terminal={}, cwd=wt, worktreePending=True)
                self.add(w, "p", "open", hc={"address": "t77", "space": None}, cwd=wt)  # `prune` closes it: it may be restarted
                self.save(w)
                code, out, err, calls = self.prune(w, *(["--dry-run"] if dry else []))
                self.assertEqual(code, 0, err)
                self.assertTrue(Path(wt).exists())
                if dry:
                    self.assertTrue([a for a in self.actions(out) if a[1].startswith("keep worktree: ") and a[2] == child_of("h")], out)
                else:
                    self.assertIn("worktree kept: a restartable session uses the folder", self.registry(w)[child_of("h")]["lastError"])


class Scope(PreviewBase):
    """T3, T4: the parent's id scopes every phase, in the preview and in the real run."""

    def build(self, name="s"):
        w = self.world(name)
        wts = {n: self.worktree(w, n) for n in ("mine", "theirs")}
        self.add(w, "mine", terminal={}, cwd=wts["mine"], worktreePending=True)
        self.add(w, "theirs", terminal={}, cwd=wts["theirs"], worktreePending=True, parent="other")
        self.add(w, "orphan", terminal={}, parent=None)
        self.add(w, "theirsdone", terminal=None, parent="other", reaped=True, hc={"address": "t60", "space": None})
        self.add(w, "rmine", "closing", machine="alpha", hc={"address": "alpha/t5", "space": None})
        self.add(w, "rtheirs", "closing", machine="alpha", hc={"address": "alpha/t6", "space": None}, parent="other")
        self.add(w, "gonetheirs", "open", hc={"address": "t77", "space": None}, parent="other")
        w["terminals"]["alpha/t5"] = {"address": "alpha/t5", "state": "finished", "labels": {}}
        w["terminals"]["alpha/t6"] = {"address": "alpha/t6", "state": "finished", "labels": {}}
        self.save(w)
        return w, wts

    def test_only_own_entries_are_touched_and_foreign_ones_named_skipped(self):
        for dry in (True, False):
            with self.subTest(dry=dry):
                w, wts = self.build("s%d" % dry)
                code, out, err, calls = self.prune(w, "--parent-id", "me", *(["--dry-run"] if dry else []))
                self.assertEqual(code, 0, err)
                for label in ("theirs", "orphan", "rtheirs", "gonetheirs"):
                    self.assertIn("skipped %s  %s  %s" % (label, child_of(label), SKIP), out)
                    self.assertEqual(out.count("skipped %s " % label), 1)
                self.assertNotIn("theirsdone", out)  # nothing left to do for it: not even a skipped line
                if not dry:
                    self.assertEqual(sorted(c[1] for c in calls if c[0] == "rm"), ["alpha/t5", "t1"])
                    self.assertTrue(Path(wts["theirs"]).exists())
                    self.assertFalse(Path(wts["mine"]).exists())
                    self.assertEqual(self.registry(w)[child_of("gonetheirs")]["status"], "open")
                else:
                    self.assertEqual({c[0] for c in calls}, {"ls", "get"})
                    self.assertFalse([a for a in self.actions(out) if a[2] in {child_of(n) for n in ("theirs", "orphan", "rtheirs", "gonetheirs")}])

    def test_all_and_a_plain_shell_take_every_entry(self):
        for extra, env in ((("--parent-id", "me", "--all"), {}), ((), {"PI_INTERCOM_SESSION_ID": "", "PI_INTERCOM_STABLE_ID": ""})):
            for dry in (True, False):
                with self.subTest(extra=extra, dry=dry):
                    w, wts = self.build("a%d%d" % (len(extra), dry))
                    code, out, err, calls = self.prune(w, *extra, *(["--dry-run"] if dry else []), **env)
                    self.assertEqual(code, 0, err)
                    self.assertNotIn("skipped", out)
                    if dry:
                        for label in ("theirs", "orphan", "rtheirs"):
                            self.assertTrue([a for a in self.actions(out) if a[2] == child_of(label)], label)
                        self.assertIn("would prune gonetheirs", out)
                    else:
                        self.assertFalse(Path(wts["theirs"]).exists())
                        self.assertEqual(self.registry(w)[child_of("gonetheirs")]["status"], "closed")

    def test_the_list_pass_keeps_its_scope(self):
        w, wts = self.build("l")
        with mock.patch.object(fs, "hc_terminal_addresses", return_value=set()):
            code, out, err = self.run_main("list", "--agent-dir", str(w["adir"]), PI_CODING_AGENT_DIR=str(w["adir"]),
                                           FAKE_HC_STATE=str(w["hc"]), PI_INTERCOM_SESSION_ID="me")
        self.assertEqual(code, 0, err)
        self.assertFalse(Path(wts["theirs"]).exists())  # `list` reaps every session's closed child, as documented


class OpenEntries(PreviewBase):
    """T5: an open entry with a live process, a listed terminal or an unreadable listing is left alone."""

    def test_nothing_happens_to_a_live_or_unknown_entry(self):
        for dry in (True, False):
            with self.subTest(dry=dry):
                w = self.world("o%d" % dry)
                self.add(w, "listed", "open", terminal={"state": "live"})
                self.add(w, "alive", "open", hc={"address": "t77", "space": None})
                (w["adir"] / "pi-foreman" / "state" / "live").mkdir(parents=True)
                (w["adir"] / "pi-foreman" / "state" / "live" / "0.json").write_text(json.dumps({"intercomId": child_of("alive"), "pid": 4242}), "utf-8")
                self.save(w)
                code, out, err, calls = self.prune(w, *(["--dry-run"] if dry else []), alive=True)
                self.assertEqual(code, 0, err)
                self.assertEqual({s["status"] for s in self.registry(w).values()}, {"open"})
                self.assertNotIn("prune", out.replace("0 would be pruned", "").replace("0 pruned", ""))
                self.assertEqual([c for c in calls if c[0] in ("kill", "rm")], [])
        w = self.world("unreadable")
        self.add(w, "listing", "open", hc={"address": "t77", "space": None})
        self.save(w)
        code, out, err, calls = self.prune(w, "--dry-run", FAKE_HC_FAIL="1")
        self.assertEqual(self.registry(w)[child_of("listing")]["status"], "open")
        self.assertIn("0 would be pruned", out)


class Remote(PreviewBase):
    """T6, T7: the remote pass in the preview."""

    def remote(self, w, label, status, state, address="alpha/t5", notice=None, **over):
        self.add(w, label, status, machine="alpha", hc={"address": address, "space": None}, **over)
        w["terminals"][address] = {"address": address, "state": state, "labels": {"fm.notice": notice} if notice else {},
                                   "foreground": {"name": "bash"}}

    def test_expired_finished_closing_closes_and_removes(self):
        w = self.world()
        self.remote(w, "e", "closing", "finished", closeTriedAt=self.now - 10000)
        self.save(w)
        _, out, _, calls = self.prune(w, "--dry-run")
        self.assertEqual(self.actions(out), {("would", "remove terminal", child_of("e")), ("may", "close", child_of("e"))})
        self.assertEqual(self.registry(w)[child_of("e")]["status"], "closing")

    def test_a_closed_leftover_that_is_gone_is_marked_reaped(self):
        w = self.world()
        self.add(w, "g", "closed", machine="alpha", hc={"address": "alpha/t5", "space": None})
        self.save(w)
        _, out, _, _ = self.prune(w, "--dry-run")
        self.assertEqual(self.actions(out), {("would", "mark reaped", child_of("g"))})

    def test_a_closed_label_seen_just_now_may_end_the_program_later_an_old_one_does(self):
        w = self.world()
        self.remote(w, "young", "closing", "live", notice=CLOSED, closeTriedAt=self.now - 10000, closedSeenAt=self.now - 5, closedSeenSeq=4,
                    address="alpha/t5")
        self.remote(w, "older", "closing", "live", notice=CLOSED, closeTriedAt=self.now - 10000, closedSeenAt=self.now - 500, closedSeenSeq=4,
                    address="alpha/t6")
        self.save(w)
        _, out, _, calls = self.prune(w, "--dry-run")
        named = self.actions(out)
        self.assertIn(("may", "end program", child_of("young")), named)
        self.assertIn(("would", "end program", child_of("older")), named)
        self.assertIn(("may", "remove terminal", child_of("older")), named)
        self.assertIn(("may", "close", child_of("older")), named)
        self.assertEqual([c for c in calls if c[0] in ("kill", "rm")], [])
        w2 = self.world("real")
        self.remote(w2, "older", "closing", "live", notice=CLOSED, closeTriedAt=self.now - 10000, closedSeenAt=self.now - 500, closedSeenSeq=4,
                    address="alpha/t6")
        self.save(w2)
        _, _, _, calls = self.prune(w2)
        self.assertEqual([c for c in calls if c[0] == "kill"], [["kill", "alpha/t6"]])

    def test_a_live_terminal_without_the_label_clears_the_attempt(self):
        w = self.world()
        for label, status in (("c", "closing"), ("o", "open"), ("p", "pending")):
            self.remote(w, label, status, "live", address="alpha/t%d" % (10 + len(w["entries"])), closeTriedAt=self.now - 10000)
        self.save(w)
        _, out, _, _ = self.prune(w, "--dry-run")
        self.assertIn(("would", "reopen", child_of("c")), self.actions(out))
        self.assertIn("would clear close attempt o  %s  (still open)" % child_of("o"), out)
        self.assertIn("would clear close attempt p  %s  (pending)" % child_of("p"), out)

    def test_an_unreadable_terminal_is_unknown_in_the_preview_and_paused_by_the_real_run(self):
        for dry in (True, False):
            with self.subTest(dry=dry):
                w = self.world("u%d" % dry)
                self.remote(w, "x", "closing", "finished", closeTriedAt=self.now - 10000)
                self.remote(w, "y", "closed", "finished", address="alpha/t6")  # a leftover on the machine that did not answer
                self.save(w)
                code, out, err, _ = self.prune(w, *(["--dry-run"] if dry else []), FAKE_HC_FAIL="1")
                self.assertEqual(code, 0, err)
                if dry:
                    self.assertIn(("unknown", "close", child_of("x")), self.actions(out))
                    self.assertIn(("unknown", "remove terminal", child_of("y")), self.actions(out))
                    self.assertIn("preview: pi-foreman session: remote terminal could not be removed", err)
                    self.assertNotIn("passRetryAt", self.registry(w)[child_of("x")])
                else:
                    self.assertIsNotNone(self.registry(w)[child_of("x")].get("passRetryAt"))
                    self.assertTrue(err.startswith("pi-foreman session: remote terminal could not be removed"))


class LocalPass(PreviewBase):
    """T7 (local), T8, T8b, T9."""

    def test_a_live_terminal_seen_first_may_be_ended_later(self):
        w = self.world()
        self.add(w, "l", terminal={"state": "live"})
        self.save(w)
        _, out, _, calls = self.prune(w, "--dry-run")
        self.assertIn(("may", "end program", child_of("l")), self.actions(out))
        self.assertNotIn("reapSeenAt", self.registry(w)[child_of("l")])
        self.assertEqual([c for c in calls if c[0] in ("kill", "rm")], [])

    def test_an_unreadable_local_terminal_is_unknown(self):
        w = self.world()
        self.add(w, "l", terminal={})
        self.save(w)
        _, out, _, _ = self.prune(w, "--dry-run", FAKE_HC_FAIL="1")
        self.assertIn(("unknown", "remove terminal", child_of("l")), self.actions(out))

    def test_a_pending_worktree_may_go_a_dirty_one_is_kept(self):
        w = self.world()
        clean, dirty = self.worktree(w, "clean"), self.worktree(w, "dirty")
        (Path(dirty) / "a.txt").write_text("changed\n", "utf-8")
        self.add(w, "clean", terminal={}, cwd=clean, worktreePending=True)
        self.add(w, "dirty", terminal={}, cwd=dirty, worktreePending=True)
        self.add(w, "prunedone", "closed", terminal={}, cwd=self.worktree(w, "pc"), worktreePending=True, closedBy="prune")
        self.save(w)
        _, out, _, _ = self.prune(w, "--dry-run")
        named = self.actions(out)
        self.assertIn(("may", "remove worktree (and branch if merged)", child_of("clean")), named)
        self.assertTrue([a for a in named if a[1].startswith("keep worktree: ") and a[2] == child_of("dirty")], out)
        self.assertFalse([a for a in named if "worktree" in a[1] and a[2] == child_of("prunedone")])
        self.assertTrue(Path(clean).exists() and Path(dirty).exists())
        self.assertIn("retried after the reap pause", out)

    def test_silent_bookkeeping_is_shown(self):
        w = self.world()
        plain = w["root"] / "plain"
        plain.mkdir()
        detached = self.worktree(w, "det", detach=True)
        self.add(w, "nofolder", terminal={}, cwd=str(w["root"] / "missing"), worktreePending=True)
        self.add(w, "unmanaged", terminal={}, cwd=str(plain), worktreePending=True)
        self.add(w, "detached", terminal={}, cwd=detached, worktreePending=True)
        self.add(w, "noaddress", "closed")
        self.add(w, "othername", terminal={"name": "someone-else"})
        self.save(w)
        _, out, _, _ = self.prune(w, "--dry-run")
        for label, why in (("nofolder", "the folder does not exist"), ("unmanaged", "not a managed worktree"),
                           ("detached", "detached HEAD or the default branch")):
            self.assertIn("may mark worktree done, folder kept %s  %s  (%s)" % (label, child_of(label), why), out)
        self.assertIn("would mark reaped noaddress  %s  (no or invalid terminal address: terminal not read)" % child_of("noaddress"), out)
        self.assertIn("would mark reaped othername  %s  (terminal has another name: left alone)" % child_of("othername"), out)

    def test_hc_not_found_is_named_in_the_mark_reaped_line(self):
        w = self.world()
        self.add(w, "nohc", terminal={})
        self.save(w)
        _, out, _, _ = self.prune(w, "--dry-run", HC_BIN=str(w["root"] / "no-such-hc"))
        self.assertIn("would mark reaped nohc  %s  (hc not found: terminal not read)" % child_of("nohc"), out)

    def test_a_paused_entry_is_held_and_nothing_else(self):
        for dry in (True, False):
            with self.subTest(dry=dry):
                w = self.world("h%d" % dry)
                self.add(w, "p", terminal={}, reapRetryAt=self.now - 10)
                self.save(w)
                code, out, err, calls = self.prune(w, *(["--dry-run"] if dry else []))
                self.assertEqual([c for c in calls if c[0] in ("kill", "rm")], [])
                if dry:
                    self.assertIn("held p  %s  (retry paused)" % child_of("p"), out)
                    self.assertIn("0 further actions (0 uncertain)", out)
                else:
                    self.assertNotIn("held", out)
                self.assertFalse(self.registry(w)[child_of("p")].get("reaped"))


class ReapScope(PreviewBase):
    """D4: `reap_local_closed` names only a foreign entry that would get work; the default scope is unchanged."""

    def test_owner_and_skipped(self):
        w = self.world()
        self.add(w, "mine", terminal={})
        self.add(w, "theirs", terminal={}, parent="other")
        self.add(w, "old", terminal=None, parent="other", reaped=True)
        self.save(w)
        skipped = {}
        with mock.patch.dict(os.environ, {"PI_CODING_AGENT_DIR": str(w["adir"]), "FAKE_HC_STATE": str(w["hc"])}):
            fs.reap_local_closed(w["adir"], io.StringIO(), owner="me", skipped=skipped)
        self.assertEqual(list(skipped), [child_of("theirs")])
        self.assertTrue(self.registry(w)[child_of("mine")]["reaped"])
        self.assertFalse(self.registry(w)[child_of("theirs")].get("reaped"))
        with mock.patch.dict(os.environ, {"PI_CODING_AGENT_DIR": str(w["adir"]), "FAKE_HC_STATE": str(w["hc"])}):
            fs.reap_local_closed(w["adir"], io.StringIO())
        self.assertTrue(self.registry(w)[child_of("theirs")]["reaped"])


class Revision(PreviewBase):
    """The review round: overlap, setup order, scope under a concurrent parent change, certainty, split index, isolation."""

    def test_second_preview_is_refused_and_the_first_keeps_its_state(self):
        a, b = self.world("a"), self.world("b")
        for w in (a, b):
            self.add(w, "one")
            self.save(w)
        started, release, result = threading.Event(), threading.Event(), {}

        def pause(adir):
            if adir == a["adir"]:
                started.set()
                self.assertTrue(release.wait(10))
            return []
        before = self.registry(a)
        with mock.patch.object(fs, "read_live_files", side_effect=pause):
            worker = threading.Thread(target=lambda: result.update(code=fs.main(["prune", "--dry-run", "--all", "--agent-dir", str(a["adir"])])))
            worker.start()
            try:
                self.assertTrue(started.wait(10))
                code = fs.main(["prune", "--dry-run", "--all", "--agent-dir", str(b["adir"])])
                self.assertEqual(code, 1)
                self.assertIsNotNone(fs.PREVIEW)
            finally:
                release.set()
                worker.join(20)
        self.assertEqual(result.get("code"), 0)
        self.assertIsNone(fs.PREVIEW)
        self.assertEqual(self.registry(a), before)
        self.assertEqual(self.registry(b), {s["child"]: s for s in b["entries"]})

    def test_a_failing_setup_leaves_no_preview(self):
        w = self.world()
        self.add(w, "one")
        self.save(w)
        old = os.environ.get("GIT_OPTIONAL_LOCKS")
        with mock.patch.object(fs, "Preview", side_effect=OSError("setup failed")), self.assertRaisesRegex(OSError, "setup failed"):
            fs.main(["prune", "--dry-run", "--agent-dir", str(w["adir"])])
        self.assertIsNone(fs.PREVIEW)
        self.assertEqual(os.environ.get("GIT_OPTIONAL_LOCKS"), old)
        with mock.patch.object(fs.os.environ.__class__, "__setitem__", side_effect=OSError("setenv failed")), \
                self.assertRaisesRegex(OSError, "setenv failed"):
            fs.main(["prune", "--dry-run", "--agent-dir", str(w["adir"])])
        self.assertIsNone(fs.PREVIEW)
        self.assertFalse(fs.PREVIEW_GATE.locked())
        fs.reap_local_closed(w["adir"], io.StringIO())  # a later real pass still writes
        self.assertTrue(self.registry(w)[child_of("one")].get("reaped"))

    def test_adopted_while_listing_is_not_pruned(self):
        w = self.world()
        self.add(w, "one", "open", terminal={}, parent="old")
        self.save(w)

        def listing():
            with fs.registry_lock(w["adir"]):
                reg = fs.read_registry(w["adir"])
                reg["sessions"][0]["parent"] = "new"
                fs.write_registry(w["adir"], reg)
            return set()
        before = dict(w["entries"][0], parent="new")
        with mock.patch.object(fs, "hc_terminal_addresses", side_effect=listing), mock.patch.object(fs, "herdr_pane_ids", return_value=None):
            code, out, err, _ = self.prune(w, "--parent-id", "old")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.registry(w)[child_of("one")], before)
        self.assertNotIn("pruned %s" % "one", out)
        self.assertIn("skipped one  %s  %s" % (child_of("one"), SKIP), out)  # not marked, and named

    def test_adopted_while_an_earlier_child_is_reaped_is_skipped_not_reaped(self):
        w = self.world()
        for label in ("first", "second"):
            self.add(w, label, terminal={}, parent="old", worktreePending=True)
        self.save(w)
        real_info = fs.hc_terminal_info

        def get(binary, address, **kwargs):
            if address == "t1":  # the first child: another session adopts the second meanwhile
                with fs.registry_lock(w["adir"]):
                    reg = fs.read_registry(w["adir"])
                    reg["sessions"][1]["parent"] = "new"
                    fs.write_registry(w["adir"], reg)
            return real_info(binary, address, **kwargs)
        skipped = {}
        with mock.patch.object(fs, "hc_terminal_info", side_effect=get), mock.patch.object(fs, "remove_closed_worktree", return_value=None) as work, \
                mock.patch.dict(os.environ, {"PI_CODING_AGENT_DIR": str(w["adir"]), "FAKE_HC_STATE": str(w["hc"])}):
            fs.reap_local_closed(w["adir"], io.StringIO(), owner="old", skipped=skipped)
        self.assertEqual([c.args[1]["child"] for c in work.call_args_list], [child_of("first")])
        self.assertEqual(list(skipped), [child_of("second")])
        row = self.registry(w)[child_of("second")]
        self.assertEqual(row["parent"], "new")
        self.assertFalse(row.get("reaped"))

    def test_certainty_after_a_step_that_can_fail(self):
        w = self.world()
        self.add(w, "att", "closing", machine="alpha", hc={"address": "alpha/t5", "space": None}, attach={"address": "t8"}, closeTriedAt=1)
        w["terminals"]["alpha/t5"] = {"address": "alpha/t5", "state": "finished", "labels": {}}
        w["terminals"]["t8"] = {"address": "t8", "state": "live", "labels": {}}
        self.add(w, "wt", terminal={"state": "live"}, reapSeenAt=self.now - 600, worktreePending=True)
        self.save(w)
        code, out, err, _ = self.prune(w, "--dry-run")
        self.assertEqual(code, 0, err)
        acts = self.actions(out)
        self.assertIn(("may", "end attach terminal", child_of("att")), acts)
        self.assertIn(("may", "close", child_of("att")), acts)
        self.assertIn(("may", "mark worktree done, folder kept", child_of("wt")), acts)
        self.assertFalse([a for a in acts if a[0] == "would" and a[1] in ("end attach terminal", "close") and a[2] == child_of("att")])

    def test_split_index_is_compared_by_bytes(self):
        w = self.world()
        wt = self.worktree(w, "closed")
        self.git(w["repo"], "config", "core.splitIndex", "true")
        self.git(w["repo"], "update-index", "--split-index")
        self.git(wt, "update-index", "--split-index")
        shared = sorted(w["repo"].glob(".git/sharedindex.*"))
        self.assertTrue(shared, "the split index is not active in the temp repo")
        self.add(w, "closed", reaped=True, cwd=wt, worktreePending=True)
        self.save(w)
        before = self.snapshot(w["root"])
        contents = {f: f.read_bytes() for f in shared}
        for f in shared:
            os.utime(f, (self.now + 5, self.now + 5))  # what git may do on a read
        code, out, err, _ = self.prune(w, "--dry-run")
        self.assertEqual(code, 0, err)
        after = self.snapshot(w["root"])
        after.pop("hc.log", None)
        before.pop("hc.log", None)
        self.assertEqual({n: (before.get(n), after.get(n)) for n in set(before) | set(after) if before.get(n) != after.get(n)}, {})
        self.assertEqual({f: f.read_bytes() for f in shared}, contents)

    def test_certainty_table_after_a_simulated_step(self):
        """A line after a simulated fallible step (`hc rm`) is `may`; the step itself and lines with no earlier step are `would`;
        a failed probe is `unknown`."""
        remote = dict(machine="alpha", hc={"address": "alpha/t5", "space": None})
        finished = {"alpha/t5": {"address": "alpha/t5", "state": "finished", "labels": {}}}
        cases = [
            ("remote closing, finished: close follows the rm", dict(label="r1", status="closing", **remote), finished, {},
             {("would", "remove terminal"), ("may", "close")}),
            ("remote closed leftover, finished: mark follows the rm", dict(label="r2", status="closed", **remote), finished, {},
             {("would", "remove terminal"), ("may", "mark reaped")}),
            ("remote closing, terminal gone: no earlier step", dict(label="r3", status="closing", **remote), {}, {},
             {("would", "close")}),
            ("remote closed leftover, terminal gone: no earlier step", dict(label="r4", status="closed", **remote), {}, {},
             {("would", "mark reaped")}),
            ("remote closing, hc fails: unknown", dict(label="r5", status="closing", **remote), finished, {"FAKE_HC_FAIL": "1"},
             {("unknown", "remove terminal")}),
            ("local closed, finished terminal, no folder: worktree note follows the rm",
             dict(label="l1", status="closed", worktreePending=True, cwd="/nonexistent/x", terminal={}), {}, {},
             {("would", "remove terminal"), ("may", "mark worktree done, folder kept")}),
            ("local closed, terminal gone, no folder: no earlier step",
             dict(label="l2", status="closed", worktreePending=True, cwd="/nonexistent/x", hc={"address": "t9", "space": None}), {}, {},
             {("would", "mark reaped"), ("would", "mark worktree done, folder kept")}),
        ]
        for name, fields, terminals, env, expected in cases:
            with self.subTest(name):
                w = self.world(fields["label"])
                self.add(w, **fields)
                w["terminals"].update(terminals)
                self.save(w)
                code, out, err, _ = self.prune(w, "--dry-run", **env)
                self.assertEqual(code, 0, err)
                self.assertEqual({(c, v) for c, v, _ in self.actions(out)}, expected)

    def test_no_host_binary_is_run(self):
        w = self.world()
        self.add(w, "one", terminal={})
        self.save(w)
        with mock.patch.dict(os.environ, {"PI_CODING_AGENT_DIR": str(w["adir"]), "FAKE_HC_STATE": str(w["hc"])}):
            fs.reap_local_closed(w["adir"], io.StringIO())
            self.assertIsNone(fs.herdr_bin())
            subprocess.run(["/host/hc", "ls"])
        self.assertEqual(self.leaks, [["/host/hc", "ls"]])
        self.leaks.clear()


class SecondRound(PreviewBase):
    """The revision round: the exit of a preview, a fresh check before each effect, shared terminals, the preview's exclusion."""

    def remote(self, w, label, status, state, address="alpha/t5", notice=None, **over):
        self.add(w, label, status, machine="alpha", hc={"address": address, "space": None}, **over)
        w["terminals"][address] = {"address": address, "state": state, "labels": {"fm.notice": notice} if notice else {},
                                   "foreground": {"name": "bash"}}

    def hc_env(self, w):
        return mock.patch.dict(os.environ, {"PI_CODING_AGENT_DIR": str(w["adir"]), "FAKE_HC_STATE": str(w["hc"]), "FAKE_HC_LOG": str(w["log"])})

    def adopt_on_get(self, w, address):
        """Another parent adopts the entries at `address` while `hc get` of that terminal runs (once)."""
        real, done = fs.hc_terminal_info, []

        def get(binary, addr, *args, **kwargs):
            if addr == address and not done:
                done.append(1)
                with fs.registry_lock(w["adir"]):
                    reg = fs.read_registry(w["adir"])
                    for s in reg["sessions"]:
                        if isinstance(s.get("hc"), dict) and s["hc"].get("address") == address:
                            s["parent"] = "new"
                    fs.write_registry(w["adir"], reg)
            return real(binary, addr, *args, **kwargs)
        return mock.patch.object(fs, "hc_terminal_info", side_effect=get)

    def effects(self, w):
        return [c for c in lines_of(w["log"]) if c and c[0] in ("rm", "kill")]

    # part 1 (A3)
    def test_gate_and_preview_are_released_when_the_environment_cannot_be_restored(self):
        w = self.world()
        self.add(w, "one")
        self.save(w)
        real = os.environ.__class__.__setitem__

        def setitem(env, key, value):
            if key == "GIT_OPTIONAL_LOCKS" and value == "keep":
                raise OSError("restore failed")
            real(env, key, value)
        with mock.patch.dict(os.environ, {"GIT_OPTIONAL_LOCKS": "keep"}):
            with mock.patch.object(os.environ.__class__, "__setitem__", setitem), self.assertRaisesRegex(OSError, "restore failed"):
                fs.main(["prune", "--dry-run", "--agent-dir", str(w["adir"])])
        self.assertFalse(fs.PREVIEW_GATE.locked())
        self.assertIsNone(fs.PREVIEW)

    # part 3 (B1)
    def test_a_local_entry_adopted_during_the_read_is_neither_killed_nor_removed(self):
        for name, state, extra in (("live", "live", {"reapSeenAt": time.time() - 600}), ("finished", "finished", {})):
            with self.subTest(name):
                w = self.world(name)
                self.add(w, "one", terminal={"state": state}, parent="old", **extra)
                self.save(w)
                skipped = {}
                with self.hc_env(w), self.adopt_on_get(w, "t1"):
                    fs.reap_local_closed(w["adir"], io.StringIO(), owner="old", skipped=skipped)
                self.assertEqual(self.effects(w), [])
                self.assertEqual(list(skipped), [child_of("one")])
                self.assertEqual(self.registry(w)[child_of("one")]["parent"], "new")
                self.assertFalse(self.registry(w)[child_of("one")].get("reaped"))

    def test_a_worktree_of_an_entry_adopted_during_the_checks_is_kept(self):
        w = self.world()
        path = self.worktree(w, "one")
        self.add(w, "one", terminal=None, parent="old", reaped=True, worktreePending=True, cwd=path)
        self.save(w)
        skipped, real = {}, safe_ops.check_worktree

        def check(*args, **kwargs):
            with fs.registry_lock(w["adir"]):
                reg = fs.read_registry(w["adir"])
                reg["sessions"][0]["parent"] = "new"
                fs.write_registry(w["adir"], reg)
            return real(*args, **kwargs)
        with self.hc_env(w), mock.patch.object(safe_ops, "check_worktree", side_effect=check), \
                mock.patch.object(safe_ops, "remove_worktree") as removal, mock.patch.object(safe_ops, "archive_before_remove") as archive:
            fs.reap_local_closed(w["adir"], io.StringIO(), owner="old", skipped=skipped)
        removal.assert_not_called()
        archive.assert_not_called()
        self.assertTrue(os.path.isdir(path))
        self.assertEqual(list(skipped), [child_of("one")])
        self.assertFalse(self.registry(w)[child_of("one")].get("worktreeDone"))

    def test_a_remote_entry_adopted_during_the_read_is_neither_killed_nor_removed(self):
        cases = {
            "expired": lambda w: self.remote(w, "one", "closing", "finished", closeTriedAt=time.time() - 10000, parent="old"),
            "listed": lambda w: self.remote(w, "one", "closing", "finished", parent="old"),
            "leftover": lambda w: self.remote(w, "one", "closed", "finished", parent="old"),
            "kill": lambda w: self.remote(w, "one", "closed", "live", notice=CLOSED, closedSeenAt=time.time() - 1000, closedSeenSeq=4,
                                          noticeSeq=4, parent="old"),
        }
        applies = {"expired": ("settle", "prune"), "listed": ("prune",), "leftover": ("settle", "prune"), "kill": ("settle",)}
        for name, build in cases.items():
            for call in applies[name]:
                with self.subTest(name, call=call):
                    w = self.world("%s%s" % (name, call))
                    build(w)
                    self.save(w)
                    skipped = {}
                    with self.hc_env(w), self.adopt_on_get(w, "alpha/t5"):
                        if call == "settle":
                            fs.settle_close_attempts(w["adir"], io.StringIO(), explicit=name in ("expired", "listed"), owner="old", skipped=skipped)
                        else:
                            fs.prune_remote_terminals(w["adir"], io.StringIO(), owner="old", skipped=skipped)
                    self.assertEqual(self.effects(w), [])
                    self.assertEqual(list(skipped), [child_of("one")])
                    self.assertEqual(self.registry(w)[child_of("one")]["parent"], "new")
                    self.assertFalse(self.registry(w)[child_of("one")].get("reaped"))

    # part 4 (C1)
    def test_a_shared_terminal_is_named_once_and_the_later_entry_may_close(self):
        for name, extra in (("expired", {"closeTriedAt": time.time() - 10000}), ("listed", {})):
            with self.subTest(name):
                w = self.world(name)
                self.remote(w, "first", "closing", "finished", **extra)
                self.remote(w, "second", "closing", "finished", **extra)
                self.save(w)
                _, out, _, calls = self.prune(w, "--dry-run")
                self.assertIn("may close second  %s  (terminal shared with first)" % child_of("second"), out)
                named = self.actions(out)
                self.assertEqual({v for c, v, ch in named if ch == child_of("second")}, {"close"})
                self.assertIn(("would", "remove terminal", child_of("first")), named)
                self.assertEqual([c for c in calls if c[0] in ("rm", "kill")], [])
                w2 = self.world(name + "real")
                self.remote(w2, "first", "closing", "finished", **extra)
                self.remote(w2, "second", "closing", "finished", **extra)
                self.save(w2)
                _, out, _, _ = self.prune(w2)
                self.assertNotIn("shared", out)
                self.assertEqual({r["status"] for r in self.registry(w2).values()}, {"closed"})

    # part 5 (C2)
    def test_a_real_call_while_a_preview_runs_fails_loudly_and_leaves_the_preview_alone(self):
        w = self.world()
        self.add(w, "one", terminal={})
        self.save(w)
        started, release, result = threading.Event(), threading.Event(), {}

        def pause(adir):
            started.set()
            self.assertTrue(release.wait(10))
            return []
        before = self.registry(w)
        with mock.patch.object(fs, "read_live_files", side_effect=pause), self.hc_env(w):
            worker = threading.Thread(target=lambda: result.update(code=fs.main(["prune", "--dry-run", "--all", "--agent-dir", str(w["adir"])])))
            worker.start()
            try:
                self.assertTrue(started.wait(10))
                state = (fs.PREVIEW.actions, fs.PREVIEW.uncertain, json.dumps(fs.PREVIEW.held, sort_keys=True))
                with self.assertRaises(fs.Refused):
                    fs.reap_local_closed(w["adir"], io.StringIO())
                with self.assertRaises(fs.Refused):
                    fs.write_registry(w["adir"], {"version": 1, "sessions": []})
                with self.assertRaises(fs.Refused), fs.registry_lock(w["adir"]):
                    pass
                with self.assertRaises(fs.Refused):
                    fs.act(lambda: self.fail("a real effect ran"), None, "would", "x", {"label": "l", "child": "c"})
                self.assertEqual((fs.PREVIEW.actions, fs.PREVIEW.uncertain, json.dumps(fs.PREVIEW.held, sort_keys=True)), state)
            finally:
                release.set()
                worker.join(20)
        self.assertEqual(result.get("code"), 0)
        self.assertEqual(self.registry(w), before)


class SharedTerminalTable(PreviewBase):
    """C1 (round 3): a later entry that shares a terminal with an earlier one the preview already ends or removes gets one
    `may close ... (terminal shared with <first>)` line whatever state the terminal reads as."""

    def remote(self, w, label, status, state, address="alpha/t5", notice=None, **over):
        self.add(w, label, status, machine="alpha", hc={"address": address, "space": None}, **over)
        w["terminals"][address] = {"address": address, "state": state, "labels": {"fm.notice": notice} if notice else {},
                                   "foreground": {"name": "bash"}}

    def first(self, w, path, address="alpha/t5"):
        old = self.now - 10000
        if path == "end program":  # expired attempt, live terminal with the closed label seen long ago
            self.remote(w, "first", "closing", "live", address, CLOSED, closeTriedAt=old, closedSeenAt=self.now - 1000, closedSeenSeq=4)
        elif path == "expired removal":
            self.remote(w, "first", "closing", "finished", address, CLOSED, closeTriedAt=old)
        else:  # listed removal: not expired, found by the list loop
            self.remote(w, "first", "closing", "finished", address, CLOSED)

    def second(self, w, kind, state, address="alpha/t5"):
        extra = {"closeTriedAt": self.now - 10000} if kind == "live expired" else {}
        self.remote(w, "second", "closed" if kind == "leftover" else "closing", state, address, CLOSED, noticeSeq=4, **extra)

    def test_a_later_entry_of_a_shared_terminal_may_close_whatever_the_terminal_reads_as(self):
        # (first path, state its terminal reads as, later entries); an expired later entry runs before a listed first, so it is no case there
        table = [("end program", "live", ("listed", "live expired", "leftover")),
                 ("expired removal", "finished", ("listed", "live expired", "leftover")),
                 ("listed removal", "finished", ("listed", "leftover"))]
        for path, state, kinds in table:
            for kind in kinds:
                with self.subTest(first=path, later=kind):
                    w = self.world("%s-%s" % (path.replace(" ", ""), kind.replace(" ", "")))
                    self.first(w, path)
                    self.second(w, kind, state)
                    self.save(w)
                    _, out, err, calls = self.prune(w, "--dry-run")
                    named = self.actions(out)
                    mine = [l for l in out.splitlines() if child_of("second") in l]
                    self.assertEqual(mine, ["may close second  %s  (terminal shared with first)" % child_of("second")], out + err)
                    self.assertEqual({v for _, v, ch in named if ch == child_of("second")}, {"close"})
                    self.assertTrue({ch for _, _, ch in named if ch == child_of("first")}, "the first entry names its action")
                    self.assertEqual([c for c in calls if c[0] in ("rm", "kill")], [])

    def test_two_different_addresses_keep_their_normal_labels(self):
        w = self.world()
        self.first(w, "expired removal")
        self.second(w, "listed", "finished", "alpha/t6")
        self.save(w)
        _, out, _, _ = self.prune(w, "--dry-run")
        self.assertNotIn("shared", out)
        self.assertEqual({(c, v) for c, v, ch in self.actions(out) if ch == child_of("second")},
                         {("would", "remove terminal"), ("may", "close")})


if __name__ == "__main__":
    unittest.main()
