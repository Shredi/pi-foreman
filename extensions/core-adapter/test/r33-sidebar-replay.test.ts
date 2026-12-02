// D292: 50 sessions on a fake clock for 60 s. Counts only (no wall-clock assertion): metadata reports and Python spawns per session.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SidebarLive, TTL_MS } from "../sidebarlive.ts";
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
