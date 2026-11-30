// Review follow-ups: structural own-timer check, demote before memory-only, a throwing tick keeps the 1 s floor.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { WaitRuntime } from "../wait.ts";
import type { Outcome, Timers, WaitLimits } from "../wait.ts";
import { TimerStore } from "../waitstate.ts";

const HOUR = 3_600_000;
const T0 = Math.floor(Date.now() / HOUR) * HOUR;
const LIMITS: WaitLimits = { batchWindowSeconds: 0, maxSeconds: 86400, maxActive: 8, maxTimers: 16, ci: true };
const made: string[] = [];
const tmp = (): string => (made.push(fs.mkdtempSync(path.join(os.tmpdir(), "wait-review-"))), made[made.length - 1]);
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

function world() {
  let now = T0;
  let n = 0;
  const due = new Map<number, { at: number; fn: () => void }>();
  const live = new Set<number>([100, 200]);
  const timers: Timers = { set: (fn, ms) => (due.set(++n, { at: now + ms, fn }), n), clear: (h) => void due.delete(h as number) };
  return {
    live,
    now: () => now,
    timers,
    advance(ms: number): void {
      const end = now + ms;
      for (let e = [...due.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; e; e = [...due.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]) {
        due.delete(e[0]);
        now = Math.max(now, e[1].at);
        e[1].fn();
      }
      now = end;
    },
  };
}
type World = ReturnType<typeof world>;

function proc(w: World, dir: string, pid: number) {
  const wakes: Outcome[][] = [];
  const notices: string[] = [];
  const store = new TimerStore({ dir, sessionId: "sess-1", now: w.now, pid, alive: (p) => w.live.has(p) });
  const rt = new WaitRuntime({ timers: w.timers, now: w.now, limits: () => LIMITS, stat: () => null, alive: () => true, gh: () => Promise.reject(new Error("x")), wake: (o) => wakes.push(o.map((x) => ({ ...x }))), trace: () => {}, store, storeError: () => {}, notice: (t) => notices.push(t) });
  return { rt, store, wakes, notices };
}

test("a stored series identical to the window's own series is skipped, not renamed", () => {
  const w = world();
  const a = proc(w, tmp(), 100);
  const first = w.now() + 3 * HOUR;
  const r = a.rt.start({ kind: "timer", seconds: 0, note: "s", schedule: { rule: { every: "interval", ms: HOUR, anchor: first }, zone: "UTC", until: null }, first, zone: "UTC" } as never);
  assert.ok("id" in r, JSON.stringify(r));
  const doc = JSON.parse(fs.readFileSync(a.store.file, "utf8"));
  // a fresh rule object, equal in value
  fs.writeFileSync(a.store.file, JSON.stringify(doc));
  a.store.release();
  a.rt.restoreTimers(0);
  assert.deepEqual(a.rt.list().map((x) => x.id), ["w1"]);
  assert.equal(a.notices.length, 0);
});

test("a holder that lost its lock hands its stored timers to the new holder when a restore fails to take the lock", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100);
  a.rt.start({ kind: "timer", seconds: 600, note: "stored", } as never);
  // B takes over the lock (A's pid is considered gone) and reads the file
  w.live.delete(100);
  fs.rmSync(a.store.lockFile, { force: true });
  const b = proc(w, dir, 200);
  b.rt.restoreTimers(0);
  assert.deepEqual(b.rt.list().map((x) => x.note), ["stored"]);
  w.live.add(100);
  // A (still marked holder) restores on a reused runtime and fails to take the lock
  a.rt.restoreTimers(0);
  assert.deepEqual(a.rt.list().map((x) => x.note), [], "the stored timer left A");
  w.advance(HOUR);
  const fired = (x: ReturnType<typeof proc>) => x.wakes.flat().filter((o) => JSON.stringify(o).includes("stored")).length;
  assert.equal(fired(a) + fired(b), 1, "the stored timer fires once across both windows");
});

test("a tick that throws every time does not spin", () => {
  const w = world();
  const a = proc(w, tmp(), 100);
  a.rt.start({ kind: "timer", seconds: 600, note: "x" } as never);
  a.store.holds = () => { throw new Error("boom"); };
  let ticks = 0;
  const inner = { ...w.timers };
  w.timers.set = (fn, ms) => inner.set(() => { if (++ticks > 1000) throw new Error("spin"); fn(); }, ms);
  w.advance(11 * 60_000);
  assert.ok(ticks < 1000, `ticks ${ticks}`);
});
