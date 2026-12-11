import test, { after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { activeLimiter, queueWaitMs } from "../activelimit.ts";
import { activeLimitOf, applyActiveLimit, applyLaunchTimeouts } from "../launchmodel.ts";

const MIN = 60_000;
const T0 = 1_000_000_000_000;
const MADE: string[] = [];
after(() => {
  for (const d of MADE) fs.rmSync(d, { recursive: true, force: true });
});

function outWith(markers: { enqueued: number; acquired?: number | null; ended?: number | null; mtime?: number }[]): string {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "pf-al-"));
  MADE.push(out);
  const dir = path.join(out, "test-queue");
  fs.mkdirSync(dir);
  markers.forEach((m, i) => {
    const f = path.join(dir, `m${i}.json`);
    fs.writeFileSync(f, JSON.stringify({ id: `m${i}`, pid: 1, enqueued: m.enqueued, acquired: m.acquired ?? null, ended: m.ended ?? null }));
    if (m.mtime !== undefined) fs.utimesSync(f, m.mtime / 1000, m.mtime / 1000);
  });
  return out;
}

test("queue wait of 25 min does not count: 61 min elapsed, 36 active, under a 60 min limit, the call is allowed", () => {
  const out = outWith([{ enqueued: T0 + 5 * MIN, acquired: T0 + 30 * MIN }]);
  const check = activeLimiter({ out, limitMs: 60 * MIN, startMs: T0, now: () => T0 + 61 * MIN });
  assert.equal(check(), undefined);
});

test("active time above the limit refuses and the notice names limit, active time and queue wait", () => {
  const out = outWith([{ enqueued: T0 + 5 * MIN, acquired: T0 + 30 * MIN }]);
  const check = activeLimiter({ out, limitMs: 60 * MIN, startMs: T0, now: () => T0 + 86 * MIN });
  const msg = check();
  assert.ok(msg);
  assert.match(msg, /time limit of 60 min reached/);
  assert.match(msg, /active 61 min/);
  assert.match(msg, /queue wait 25 min not counted/);
});

test("the trace event carries queue_wait_ms and is emitted once", () => {
  const out = outWith([{ enqueued: T0, acquired: T0 + 25 * MIN }]);
  const check = activeLimiter({ out, limitMs: 10 * MIN, startMs: T0, now: () => T0 + 60 * MIN });
  const seen: unknown[] = [];
  check((r) => seen.push(r));
  check((r) => seen.push(r));
  assert.deepEqual(seen, [{ event: "active_limit_reached", limit_ms: 10 * MIN, active_ms: 35 * MIN, queue_wait_ms: 25 * MIN }]);
});

test("overlapping waits count once", () => {
  const out = outWith([
    { enqueued: T0, acquired: T0 + 10 * MIN },
    { enqueued: T0 + 5 * MIN, acquired: T0 + 15 * MIN },
    { enqueued: T0 + 20 * MIN, acquired: T0 + 22 * MIN },
  ]);
  assert.equal(queueWaitMs(out, T0 + 60 * MIN), 17 * MIN);
});

test("an open marker with a fresh mtime counts to now", () => {
  const now = T0 + 30 * MIN;
  const out = outWith([{ enqueued: T0 + 10 * MIN, mtime: now - 20_000 }]);
  assert.equal(queueWaitMs(out, now), 20 * MIN);
});

test("an open marker with a stale mtime counts only to its last touch", () => {
  const now = T0 + 30 * MIN;
  const out = outWith([{ enqueued: T0 + 10 * MIN, mtime: T0 + 12 * MIN }]);
  assert.equal(queueWaitMs(out, now), 2 * MIN);
});

test("a closed marker without acquire counts to its end; no marker dir counts nothing", () => {
  const out = outWith([{ enqueued: T0, ended: T0 + 3 * MIN }]);
  assert.equal(queueWaitMs(out, T0 + 60 * MIN), 3 * MIN);
  assert.equal(queueWaitMs(path.join(out, "nope"), T0), 0);
});

test("single reviewer launch writes limit plus cap as timeoutMs and keeps the active limit; tasks and chain are unchanged", () => {
  const cfg = { reviewer: { timeoutMinutes: 60 } };
  const single: Record<string, unknown> = { agent: "reviewer", task: "x" };
  applyLaunchTimeouts(single, cfg, 1800, 120);
  applyActiveLimit(single, 120);
  assert.equal(single.timeoutMs, 180 * MIN);
  assert.equal(activeLimitOf(single), 60 * MIN);
  const tasks: Record<string, unknown> = { tasks: [{ agent: "reviewer", task: "x" }] };
  applyLaunchTimeouts(tasks, cfg, 1800, 120);
  applyActiveLimit(tasks, 120);
  assert.equal(tasks.timeoutMs, 60 * MIN);
  assert.equal(activeLimitOf(tasks), undefined);
  const chain: Record<string, unknown> = { chain: [{ agent: "reviewer", task: "x" }] };
  applyLaunchTimeouts(chain, cfg, 1800, 120);
  applyActiveLimit(chain, 120);
  assert.equal(chain.timeoutMs, 60 * MIN);
  const explorer: Record<string, unknown> = { agent: "explorer", task: "x" };
  applyLaunchTimeouts(explorer, { explorer: { timeoutMinutes: 20 } }, 1800, 120);
  applyActiveLimit(explorer, 120);
  assert.equal(explorer.timeoutMs, 20 * MIN);
});
