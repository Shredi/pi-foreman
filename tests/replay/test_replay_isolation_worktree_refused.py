"""Replay: a launch that asks for an isolation worktree is refused whole by the launch gate (test-wait D13).

A grouped `subagent` launch whose second task has `worktree: true` comes back as an error naming the foreman worktree route, and
no child is started. Same prerequisites and skips as test_replay.py."""
from __future__ import annotations

import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from driver import load_fixture, tool_results
from test_replay import REASON, ReplayCase

TEXT = "isolation worktrees are not used: create a foreman worktree (foreman_worktree_add) and launch with cwd set to it"


@unittest.skipIf(REASON is not None, "replay prerequisites missing: %s" % REASON)
class TestIsolationWorktreeRefused(ReplayCase):
    def test_grouped_launch_with_a_worktree_task_is_refused_and_nothing_starts(self):
        rig = self.rig("worktreerefused", load_fixture("isolation_worktree_refused"))
        pi = rig.start()
        res = tool_results(pi.prompt("[[replay:s1]] go", timeout=60))
        time.sleep(2)
        pi.close()
        self.assertEqual([(n, e) for n, e, _ in res], [("subagent", True)])
        self.assertIn(TEXT, res[0][2])
        text = "\n".join(p.read_text("utf-8", "replace") for p in rig.agent.rglob("*.jsonl"))
        self.assertNotIn("child: fence finished", text)


if __name__ == "__main__":
    unittest.main()
