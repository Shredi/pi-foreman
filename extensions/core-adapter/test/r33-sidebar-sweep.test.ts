// D292: request-timing sweep. Whatever time a LiveState event arrives at, the deadline scheduler keeps the bounds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SidebarLive } from "../sidebarlive.ts";
import { sweep, SINGLE, PAIRS } from "./_sidebar-sweep.ts";

const CASES: [number, number][] = [
  [20, 400],
  [300, 400],
  [1500, 400],
  [20, 1880],
];

for (const [pythonMs, jitterMs] of CASES) {
  for (const [name, timings] of [["single request every 0.1 s, 15..32 s", SINGLE], ["request pairs, first 24..30 s, second 4.0..5.3 s later", PAIRS]] as const) {
    test(`sweep (${name}), Python ${pythonMs} ms + ${jitterMs} ms jitter: disk lag <= TTL + Python, report gap <= repush + Python (< TTL), stamp gap ~ 5 s, spawns bounded`, async () => {
      for (const diskChangeAt of [20.05, 26.05, 33.05]) {
        const m = await sweep(SidebarLive, { pythonMs, jitterMs, timings: [...timings], diskChangeAt });
        assert.equal(m.failure, null, `${m.failure} (${m.runs} timings)`);
      }
    });
  }
}
