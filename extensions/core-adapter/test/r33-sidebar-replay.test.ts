// D292: 50 sessions on a fake clock for 60 s. Counts only (no wall-clock assertion): metadata reports and Python spawns per session.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SidebarLive, TTL_MS, REFRESH_MS, REPUSH_MS } from "../sidebarlive.ts";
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
  test(`idle sessions with Python taking ${pythonMs} ms (+ jitter): the largest gap between reports stays below the token lifetime minus half a tick (about the 10 s repush), spawns <= 4/min`, async () => {
    const { counts } = await replay(SidebarLive, { sessions: 10, working: 0, seconds: 120, pythonMs, jitterMs: 400 });
    for (const [i, c] of counts.entries()) {
      assert.ok(c.at.length > 3, `session ${i}: ${c.at.length} reports`);
      const gaps = c.at.slice(1).map((t, k) => t - c.at[k]!);
      const max = Math.max(...gaps);
      assert.ok(max <= REPUSH_MS + 100 && max < TTL_MS - REFRESH_MS / 2, `session ${i}: largest gap ${max} ms`);
      assert.ok(c.spawns <= 8, `session ${i}: ${c.spawns} spawns in 2 min`);
    }
  });
}
