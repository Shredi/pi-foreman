// D292: 50 sessions on a fake clock for 60 s. Counts only (no wall-clock assertion): metadata reports and Python spawns per session.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SidebarLive, TTL_MS, REPUSH_MS, REFRESH_MS, FRESH_SLACK_MS } from "../sidebarlive.ts";
import { replay } from "./_sidebar-replay.ts";

test("50 sessions, 3 working, 60 s: <= 2 reports/s per working session, <= 4 Python spawns/min per idle session, a disk change within one token lifetime", async () => {
  const { counts, seconds } = await replay(SidebarLive, { sessions: 50, working: 3, seconds: 60, diskChangeAt: 20 });
  const working = counts.slice(0, 3);
  const idle = counts.slice(3);
  for (const c of working) assert.ok(c.reports / seconds <= 2, `working session: ${c.reports} reports in ${seconds} s`);
  for (const c of idle) {
    assert.ok(c.spawns <= 4, `idle session: ${c.spawns} spawns in a minute`);
    assert.ok(c.reports <= 7, `idle session: ${c.reports} reports in a minute`);
  }
  for (const [i, c] of counts.entries()) {
    const at = c.diskSeen.get("changedAt");
    const seen = c.diskSeen.get("d1");
    assert.ok(at !== undefined && seen !== undefined && seen - at <= TTL_MS, `session ${i}: the changed disk reached the sidebar ${seen === undefined || at === undefined ? "never" : seen - at} ms after the change`);
  }
});

for (const pythonMs of [20, 300, 1500]) {
  test(`idle sessions with Python taking ${pythonMs} ms (+ jitter): the largest gap between reports stays about the 10 s repush plus the Python run time (always below the token lifetime), spawns <= 4/min`, async () => {
    const { counts } = await replay(SidebarLive, { sessions: 10, working: 0, seconds: 120, pythonMs, jitterMs: 400 });
    for (const [i, c] of counts.entries()) {
      assert.ok(c.at.length > 3, `session ${i}: ${c.at.length} reports`);
      const gaps = c.at.slice(1).map((t, k) => t - c.at[k]!);
      const max = Math.max(...gaps);
      assert.ok(max <= REPUSH_MS + pythonMs + 400 + 100 && max < TTL_MS, `session ${i}: largest gap ${max} ms`);
      assert.ok(c.spawns <= 8, `session ${i}: ${c.spawns} spawns in 2 min`);
    }
  });
}

for (const pythonMs of [20, 300, 1500]) {
  test(`Python taking ${pythonMs} ms (+ jitter): a disk change at 20, 21, 24, 26 and 33 s shows in a report within the token lifetime`, async () => {
    for (const diskChangeAt of [20, 21, 24, 26, 33]) {
      const { counts } = await replay(SidebarLive, { sessions: 10, working: 0, seconds: 60, pythonMs, jitterMs: 400, diskChangeAt });
      for (const [i, c] of counts.entries()) {
        const at = c.diskSeen.get("changedAt");
        const seen = c.diskSeen.get("d1");
        assert.ok(at !== undefined && seen !== undefined && seen - at <= TTL_MS, `change at ${diskChangeAt} s, session ${i}: lag ${seen === undefined || at === undefined ? "never" : seen - at} ms`);
        assert.ok(c.spawns <= 4, `session ${i}: ${c.spawns} spawns in a minute`);
      }
    }
  });
}

for (const pythonMs of [20, 300, 1500]) {
  test(`one off-phase request() at 20.3, 22.4, 22.6, 23.0 or 24.9 s, Python taking ${pythonMs} ms (+ jitter): the disk change shows within the token lifetime plus the Python run time, reports and stamps keep close, spawns <= 4/min`, async () => {
    for (const requestAt of [20.3, 22.4, 22.6, 23.0, 24.9]) {
      const { counts } = await replay(SidebarLive, { sessions: 10, working: 0, seconds: 90, pythonMs, jitterMs: 400, diskChangeAt: requestAt + 0.1, requestAt: [requestAt] });
      for (const [i, c] of counts.entries()) {
        const at = c.diskSeen.get("changedAt");
        const seen = c.diskSeen.get("d1");
        const lag = seen === undefined || at === undefined ? Infinity : seen - at;
        const worst = (xs: number[]): number => Math.max(...xs.slice(1).map((t, k) => t - xs[k]!));
        assert.ok(lag <= TTL_MS + pythonMs + 400 + 100, `request at ${requestAt} s, session ${i}: lag ${lag} ms`);
        assert.ok(worst(c.at) <= REPUSH_MS + FRESH_SLACK_MS + pythonMs + 400 + 100 && worst(c.at) < TTL_MS, `request at ${requestAt} s, session ${i}: largest report gap ${worst(c.at)} ms`);
        assert.ok(worst(c.stampAt) <= REFRESH_MS + pythonMs + 400 + 100, `request at ${requestAt} s, session ${i}: largest stamp gap ${worst(c.stampAt)} ms`);
        assert.ok(c.spawns <= 8, `request at ${requestAt} s, session ${i}: ${c.spawns} spawns in 90 s`);
      }
    }
  });
}
