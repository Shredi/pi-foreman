// Review fixes of the wait-schedules round: a skipped span of whole seconds (not minutes) ends the search, a due time has an upper bound,
// a stored file with an impossible instant is set aside, and a passive window never reuses a timer id of the file.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { localToInstant, MAX_AHEAD_MS, parseDateTime, parseTimerFields } from "../waitschedule.ts";
import { parseStart, WaitRuntime } from "../wait.ts";
import type { Timers, WaitLimits } from "../wait.ts";
import { parseTimerDoc, TimerStore } from "../waitstate.ts";

const LIMITS: WaitLimits = { batchWindowSeconds: 0, maxSeconds: 86400, maxActive: 8, maxTimers: 16, ci: true };
const LONDON = "Europe/London";
const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number => Date.UTC(y, mo - 1, d, h, mi, s);
// London changed from local mean time (-0:01:15) to GMT at 1847-12-01 00:01:15 UTC: local 00:00:00 to 00:01:14 never happened
const LMT_END = utc(1847, 12, 1, 0, 1, 15);
const NOW_1847 = utc(1847, 11, 1);

test("a gap of 75 seconds ends the search and fires at the instant the offset changes", () => {
  const t0 = Date.now();
  assert.equal(parseDateTime("1847-12-01 00:00", LONDON), LMT_END);
  assert.equal(localToInstant(1847, 12, 1, 0, 1, LONDON), LMT_END, "00:01 is the first valid minute and the offset change is its start");
  assert.equal(parseDateTime("1847-12-01 00:02", LONDON), utc(1847, 12, 1, 0, 2));
  assert.ok(Date.now() - t0 < 2000, "bounded time");
});

test("the 75-second gap through at and through until", () => {
  const once = parseTimerFields({ at: "1847-12-01 00:00", timeZone: LONDON }, NOW_1847, "UTC");
  assert.ok("kind" in once && once.kind === "once" && once.dueAt === LMT_END, JSON.stringify(once));
  const series = parseTimerFields({ every: "1h", at: "1847-11-30 12:00", until: "1847-12-01 00:00", timeZone: LONDON }, NOW_1847, "UTC");
  assert.ok("kind" in series && series.kind === "series" && series.schedule.until === LMT_END, JSON.stringify(series));
});

const bound = { cwd: "/ws", home: "/h", agentDir: "/a", platform: process.platform, roots: null };
const clock = { now: utc(2026, 12, 1, 12), zone: "UTC" };
test("seconds, at and until beyond 10 years ahead are refused; the limit itself and a value just under it are not", () => {
  const r = parseStart({ kind: "timer", seconds: 1e13 }, LIMITS, bound, clock);
  assert.ok("error" in r && /10 years/.test(r.error), JSON.stringify(r));
  const edge = parseStart({ kind: "timer", seconds: MAX_AHEAD_MS / 1000 }, LIMITS, bound, clock);
  assert.ok(!("error" in edge), JSON.stringify(edge));
  for (const p of [{ at: "2050-01-01 00:00" }, { at: "9999-12-31 23:59" }, { every: "1h", until: "2050-01-01" }, { every: "30m", at: "2050-01-01 00:00" }]) {
    const x = parseTimerFields(p, clock.now, "UTC");
    assert.ok("error" in x && /more than 10 years/.test(x.error), JSON.stringify([p, x]));
  }
  assert.ok("kind" in parseTimerFields({ at: "2030-01-01 00:00" }, clock.now, "UTC"));
});

test("a stored timer whose due time or end is not a valid date is rejected", () => {
  const timer = (x: Record<string, unknown>) => ({ id: "w1", note: "", rule: null, zone: "UTC", until: null, nextAt: 1000, createdAt: 0, ...x });
  const doc = (t: unknown) => parseTimerDoc({ v: 1, sessionId: "s", seq: 1, timers: [t] }, "s");
  assert.equal(typeof doc(timer({})), "object");
  assert.equal(typeof doc(timer({ nextAt: 1e17 })), "string");
  assert.equal(typeof doc(timer({ rule: { every: "interval", ms: 600_000, anchor: 0 }, until: 1e17 })), "string");
});

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
function runtime(dir: string, pid: number, now: number) {
  const store = new TimerStore({ dir, sessionId: "s1", now: () => now, pid, alive: () => true });
  const timers: Timers = { set: () => 1, clear: () => undefined };
  return new WaitRuntime({ timers, now: () => now, limits: () => LIMITS, stat: () => null, alive: () => true, gh: () => Promise.reject(new Error("x")), wake: () => undefined, trace: () => undefined, store, restored: () => undefined, storeError: () => undefined });
}

test("a passive window's event-wait ids continue after the file's seq", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wait-bounds-"));
  made.push(dir);
  const now = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const holder = runtime(dir, 100, now);
  holder.restoreTimers(0);
  assert.ok("id" in holder.start({ kind: "timer", seconds: 7200, note: "" } as never));
  assert.ok("id" in holder.start({ kind: "timer", seconds: 7200, note: "" } as never));
  const passive = runtime(dir, 200, now);
  passive.restoreTimers(0);
  const r = passive.start({ kind: "pid", pid: 4242, note: "" } as never);
  assert.ok("id" in r && r.id === "w3", JSON.stringify(r));
});
