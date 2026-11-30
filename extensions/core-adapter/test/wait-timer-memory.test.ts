// Memory-mode timers beside another window that holds the lock: no 0 ms spin, no timer lost on an id collision.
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
const tmp = (): string => (made.push(fs.mkdtempSync(path.join(os.tmpdir(), "wait-fixes-"))), made[made.length - 1]);
after(() => { for (const d of made) { try { fs.chmodSync(d, 0o755); } catch { /* gone */ } fs.rmSync(d, { recursive: true, force: true }); } });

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
    pending: () => due.size,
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

/** A store whose lock cannot be created while `fail` is set (what a read-only state folder does), on every platform and as root. */
class FailStore extends TimerStore {
  fail = false;
  override take(): boolean {
    if (this.fail) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return super.take();
  }
}

function proc(w: World, dir: string, pid: number, limits: WaitLimits = LIMITS, failing = false) {
  const wakes: Outcome[][] = [];
  const notices: string[] = [];
  const errors: string[] = [];
  const traces: string[] = [];
  const store = new FailStore({ dir, sessionId: "sess-1", now: w.now, pid, alive: (p) => w.live.has(p) });
  store.fail = failing;
  const rt = new WaitRuntime({ timers: w.timers, now: w.now, limits: () => limits, stat: () => null, alive: () => true, gh: () => Promise.reject(new Error("x")), wake: (o) => wakes.push(o.map((x) => ({ ...x }))), trace: (r) => traces.push(String(r.decision)), store, storeError: (e) => errors.push(e), notice: (t) => notices.push(t) });
  const timer = (p: Record<string, unknown>) => rt.start({ kind: "timer", seconds: 60, note: "", ...p } as never);
  return { rt, store, wakes, notices, errors, traces, timer };
}


test("a memory-only timer beside a lock holder fires once and the tick never spins", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100, LIMITS, true);
  assert.ok("id" in a.timer({ seconds: 600, note: "mem" }));
  a.store.fail = false;
  const b = proc(w, dir, 200);
  assert.ok("id" in b.timer({ seconds: 7200, note: "b" }));
  let ticks = 0;
  const inner = { ...w.timers };
  w.timers.set = (fn, ms) => inner.set(() => { ticks++; fn(); }, ms);
  w.advance(11 * 60_000);
  assert.equal(a.wakes.length, 1, "A fires its own timer once");
  assert.equal(b.wakes.length, 0);
  assert.ok(ticks < 100, `ticks ${ticks}`);
  w.advance(HOUR);
  assert.equal(a.wakes.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(b.store.file, "utf8")).timers.map((t: { note: string }) => t.note), ["b"], "B's file is untouched");
});

test("a takeover renames a stored timer that collides with the taking window's own timer, with one notice", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100, LIMITS, true);
  assert.ok("id" in a.timer({ seconds: 3600, note: "a-own" }));
  a.store.fail = false;
  const b = proc(w, dir, 200);
  assert.ok("id" in b.timer({ seconds: 7200, note: "b-own" }));
  b.rt.dispose();
  w.advance(30 * 60_000);
  assert.equal(a.wakes.length, 0);
  assert.deepEqual(a.rt.list().map((x) => x.note), ["a-own"]);
  // A reads the file when its own timer is due: B's timer joins it under a fresh id
  w.advance(31 * 60_000);
  assert.equal(a.wakes.length, 1);
  const notes = a.rt.list().map((x) => x.note).sort();
  assert.deepEqual(notes, ["b-own"]);
  assert.equal(a.notices.length, 1);
  assert.match(a.notices[0], /stored timer w1 runs as w\d+ \(w1 is an open timer wait here\)/);
  assert.deepEqual(JSON.parse(fs.readFileSync(a.store.file, "utf8")).timers.map((t: { note: string }) => t.note).sort(), ["b-own"]);
  assert.match(a.rt.list()[0].id, /^w[2-9]/);
});
