// Review fixes of the stored timers (waitstate.ts, wait.ts, statefile.ts): a stored instant is range-checked and a series never re-arms at 0 ms; a window that
// started before the timer file existed takes it over later; a takeover never drops a timer silently; a tick fault does not stop the timers; stored data is capped.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { WaitRuntime } from "../wait.ts";
import type { Outcome, Timers, WaitLimits } from "../wait.ts";
import { parseTimerDoc, TimerStore } from "../waitstate.ts";
import { takeWaitLock, LOCK_WRITE_GRACE_MS } from "../statefile.ts";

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

function proc(w: World, dir: string, pid: number, limits: WaitLimits = LIMITS) {
  const wakes: Outcome[][] = [];
  const notices: string[] = [];
  const errors: string[] = [];
  const traces: string[] = [];
  const store = new TimerStore({ dir, sessionId: "sess-1", now: w.now, pid, alive: (p) => w.live.has(p) });
  const rt = new WaitRuntime({ timers: w.timers, now: w.now, limits: () => limits, stat: () => null, alive: () => true, gh: () => Promise.reject(new Error("x")), wake: (o) => wakes.push(o.map((x) => ({ ...x }))), trace: (r) => traces.push(String(r.decision)), store, storeError: (e) => errors.push(e), notice: (t) => notices.push(t) });
  const timer = (p: Record<string, unknown>) => rt.start({ kind: "timer", seconds: 60, note: "", ...p } as never);
  return { rt, store, wakes, notices, errors, traces, timer };
}

const stored = (id: string, extra: Record<string, unknown> = {}) => ({ id, note: "n", rule: null, zone: "UTC", until: null, nextAt: T0 + 3600_000, createdAt: T0, ...extra });
const doc = (timers: unknown[], seq = 1) => ({ v: 1, sessionId: "sess-1", seq, timers });
const interval = (anchor: number) => ({ every: "interval", ms: 600_000, anchor });

test("a stored instant out of range makes the file malformed: anchor, nextAt, until, createdAt", () => {
  for (const bad of [-1e300, 1e17, 1e300, Infinity, 8.64e15 + 1]) {
    for (const t of [stored("w1", { rule: interval(bad) }), stored("w1", { nextAt: bad }), stored("w1", { until: bad, rule: interval(T0) }), stored("w1", { createdAt: bad })]) {
      assert.equal(typeof parseTimerDoc(doc([t]), "sess-1"), "string", JSON.stringify(t));
    }
  }
  assert.equal(typeof parseTimerDoc(doc([stored("w1", { rule: interval(T0) })]), "sess-1"), "object");
});

test("a timer file with anchor -1e300 or 1e17 is set aside as .bad and arms nothing", () => {
  for (const anchor of [-1e300, 1e17]) {
    const w = world();
    const dir = tmp();
    const a = proc(w, dir, 100);
    fs.writeFileSync(a.store.file, JSON.stringify(doc([stored("w1", { rule: interval(anchor) })])));
    const res = a.rt.restoreTimers(0);
    assert.deepEqual(res.ids, []);
    assert.match(res.error ?? "", /malformed/);
    assert.equal(fs.existsSync(`${a.store.file}.bad`), true);
    w.advance(10 * 60_000);
    assert.equal(a.wakes.length, 0);
  }
});

test("a series whose next firing is not after the one handled ends with a notice, never re-arms at 0 ms", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100);
  // started in memory with an anchor far in the past: the guard at runtime, whatever the file validator says
  const r = a.rt.start({ kind: "timer", seconds: 0, note: "", schedule: { rule: interval(-1e300), zone: "UTC", until: null }, first: T0 + 60_000, zone: "UTC" } as never);
  assert.ok("id" in r);
  w.advance(5 * 60_000);
  assert.ok(a.wakes.length <= 1, `${a.wakes.length} wakes`);
  assert.equal(a.rt.list().length, 0, "the series ended");
  assert.match(a.wakes.flat()[0]?.outcome ?? "", /series ended/);
});

test("a window that started before the timer file existed lists the timers later and takes them over when the writer closes: one wake", () => {
  const w = world();
  const dir = tmp();
  const b = proc(w, dir, 200);
  assert.deepEqual(b.rt.restoreTimers(0), { ids: [], error: null });
  const a = proc(w, dir, 100);
  a.timer({ seconds: 120, note: "later" });
  w.advance(60_000); // b's watch tick sees the file: a holds the lock, b is passive
  assert.equal(b.rt.passiveTimers()[0]?.id, "w1");
  // a is gone before it fired: its timer is due at once for b
  a.rt.dispose();
  w.advance(HOUR);
  assert.equal(a.wakes.length, 0);
  assert.equal(b.wakes.length, 1, "taken over, fired once");
  assert.equal(b.wakes[0][0].id, "w1");
});

test("a window that started first takes the file when the writer closed before its first tick", () => {
  const w = world();
  const dir = tmp();
  const b = proc(w, dir, 200);
  b.rt.restoreTimers(0);
  const a = proc(w, dir, 100);
  a.timer({ seconds: 60 });
  a.rt.dispose();
  w.advance(HOUR);
  assert.equal(b.wakes.length, 1);
});

test("a takeover gives a stored timer a fresh id when an open event wait has its id, and says so once", () => {
  const w = world();
  const dir = tmp();
  const b = proc(w, dir, 200);
  assert.ok("id" in b.rt.start({ kind: "child", label: "x", note: "" } as never));
  const a = proc(w, dir, 100);
  a.timer({ seconds: 7200, note: "kept" });
  assert.deepEqual(JSON.parse(fs.readFileSync(a.store.file, "utf8")).timers.map((t: { id: string }) => t.id), ["w1"]);
  a.rt.dispose();
  const r = b.timer({ seconds: 3600, note: "own" });
  assert.ok("id" in r);
  const ids = b.rt.list().map((x) => x.id).sort();
  assert.equal(ids.length, 3, ids.join(","));
  assert.equal(new Set(ids).size, 3);
  const fileIds = JSON.parse(fs.readFileSync(b.store.file, "utf8")).timers.map((t: { id: string; note: string }) => `${t.note}`).sort();
  assert.deepEqual(fileIds, ["kept", "own"], "the stored timer is not lost");
  assert.equal(b.notices.length, 1);
  assert.match(b.notices[0], /stored timer w1 runs as w\d+ \(w1 is an open child wait here\)/);
});

test("a throw in the tick is traced and the next tick is still armed", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100);
  a.timer({ seconds: 600, note: "x" });
  const holds = a.store.holds.bind(a.store);
  a.store.holds = () => { throw new Error("boom"); };
  w.advance(61_000);
  assert.ok(a.traces.includes("tick_error"));
  assert.ok(w.pending() > 0, "re-armed");
  a.store.holds = holds;
  w.advance(11 * 60_000);
  assert.equal(a.wakes.length, 1);
});

test("stored data is capped on read: timers beyond wait.maxTimers dropped with a notice; note one line, 200 characters; a day rule at 99:99 is malformed", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100, { ...LIMITS, maxTimers: 3 });
  const many = Array.from({ length: 6 }, (_, i) => stored(`w${i + 1}`, { note: i === 0 ? `a\nb\r\n${"x".repeat(5000)}` : "n" }));
  fs.writeFileSync(a.store.file, JSON.stringify(doc(many, 6)));
  const res = a.rt.restoreTimers(0);
  assert.deepEqual(res.ids, ["w1", "w2", "w3"]);
  assert.equal(a.rt.list().length, 3);
  const note = a.rt.list().find((x) => x.id === "w1")!.note;
  assert.ok(note.length <= 200 && !/[\r\n]/.test(note), note.length.toString());
  assert.equal(a.notices.length, 1);
  assert.match(a.notices[0], /3 stored timers over wait\.maxTimers \(3\) dropped: w4, w5, w6/);
  assert.deepEqual(JSON.parse(fs.readFileSync(a.store.file, "utf8")).timers.map((t: { id: string }) => t.id), ["w1", "w2", "w3"]);
  for (const at of ["99:99", "24:00", "12:60"]) assert.equal(typeof parseTimerDoc(doc([stored("w1", { rule: { every: "day", at, on: [] } })]), "sess-1"), "string", at);
  assert.equal(typeof parseTimerDoc(doc([stored("w1", { rule: { every: "day", at: "23:59", on: [] } })]), "sess-1"), "object");
});

test("takeWaitLock: a create error other than a held lock throws; an empty lock is stolen only after the grace", () => {
  const dir = tmp();
  const lock = path.join(dir, "s.json.lock");
  const o = { pid: 100, alive: () => true, staleMs: 24 * HOUR };
  fs.writeFileSync(lock, "");
  assert.equal(takeWaitLock(lock, Date.now(), o), null, "a lock being written is not stolen");
  assert.equal(takeWaitLock(lock, Date.now() + LOCK_WRITE_GRACE_MS + 1000, o) !== null, true, "an old empty lock is abandoned");
  fs.unlinkSync(lock);
  if (typeof process.getuid === "function" && process.getuid() !== 0 && process.platform !== "win32") {
    const ro = tmp();
    fs.chmodSync(ro, 0o555);
    assert.throws(() => takeWaitLock(path.join(ro, "s.json.lock"), Date.now(), o), /EACCES|EPERM/);
    fs.chmodSync(ro, 0o755);
  }
});
