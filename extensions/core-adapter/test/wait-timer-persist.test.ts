// Stored foreman_wait timers (waitstate.ts TimerStore, wait.ts WaitRuntime holder/passive roles): the file follows the timers, a restart restores them,
// one process runs a session's timers (a lock with the pid), a passive window runs nothing, files of sessions that never came back are swept.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerWait, WaitRuntime } from "../wait.ts";
import type { Outcome, Timers, WaitLimits } from "../wait.ts";
import { sweepTimerFiles, TimerStore, WAITS_ENTRY, waitsEntry } from "../waitstate.ts";
import { WAKE_MESSAGE_TYPE } from "../usage.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// near the real clock: the lock file's mtime (real) is compared with the fake clock (24 h bound)
const T0 = Math.floor(Date.now() / HOUR) * HOUR;
const LIMITS: WaitLimits = { batchWindowSeconds: 0, maxSeconds: 86400, maxActive: 8, maxTimers: 16, ci: true };
const made: string[] = [];
const tmp = (): string => (made.push(fs.mkdtempSync(path.join(os.tmpdir(), "wait-persist-"))), made[made.length - 1]);
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

/** A shared fake world: wall clock, timer queue and a set of live pids; each runtime in it stands for a process with its own pid. */
function world() {
  let now = T0;
  let n = 0;
  const due = new Map<number, { at: number; fn: () => void }>();
  const live = new Set<number>([100, 200]);
  const timers: Timers = { set: (fn, ms) => (due.set(++n, { at: now + ms, fn }), n), clear: (h) => void due.delete(h as number) };
  const run = (): void => {
    for (;;) {
      const e = [...due.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at)[0];
      if (!e) return;
      due.delete(e[0]);
      e[1].fn();
    }
  };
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
    jump(ms: number): void {
      now += ms;
      run();
    },
  };
}
type World = ReturnType<typeof world>;

function proc(w: World, dir: string, pid: number, sessionId = "sess-1") {
  const wakes: Outcome[][] = [];
  const restored: string[][] = [];
  const errors: string[] = [];
  const store = new TimerStore({ dir, sessionId, now: w.now, pid, alive: (p) => w.live.has(p) });
  const rt = new WaitRuntime({ timers: w.timers, now: w.now, limits: () => LIMITS, stat: () => null, alive: () => true, gh: () => Promise.reject(new Error("x")), wake: (o) => wakes.push(o.map((x) => ({ ...x }))), trace: () => undefined, store, restored: (ids) => restored.push(ids), storeError: (e) => errors.push(e) });
  const timer = (p: Record<string, unknown>) => rt.start({ kind: "timer", seconds: 60, note: "", ...p } as never);
  return { rt, store, wakes, restored, errors, timer };
}
const read = (store: TimerStore): { seq: number; timers: { id: string; nextAt: number }[] } => JSON.parse(fs.readFileSync(store.file, "utf8"));

test("the file is written on start, on a series firing and on cancel, and removed when empty", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100);
  a.timer({ seconds: 3600, note: "once" });
  assert.deepEqual(read(a.store).timers.map((t) => t.id), ["w1"]);
  const series = a.rt.start({ kind: "timer", seconds: 0, note: "", schedule: { rule: { every: "interval", ms: 600_000, anchor: w.now() + 600_000 }, zone: "UTC", until: null }, first: w.now() + 600_000, zone: "UTC" } as never);
  assert.ok("id" in series, JSON.stringify(series));
  const before = read(a.store).timers.find((t) => t.id === "w2")!.nextAt;
  w.advance(11 * 60_000);
  assert.equal(a.wakes.length >= 1, true);
  assert.ok(read(a.store).timers.find((t) => t.id === "w2")!.nextAt > before, "next firing stored");
  a.rt.cancel("w2");
  a.rt.cancel("w1");
  assert.equal(fs.existsSync(a.store.file), false, "removed when no timer is left");
});

test("dispose writes nothing and deletes nothing; a new runtime of the same session restores the timers", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100);
  a.timer({ seconds: 7200, note: "later" });
  const stored = fs.readFileSync(a.store.file, "utf8");
  a.rt.dispose();
  assert.equal(fs.readFileSync(a.store.file, "utf8"), stored);
  assert.equal(fs.existsSync(a.store.lockFile), false, "the lock is released");
  const b = proc(w, dir, 100);
  const res = b.rt.restoreTimers(0);
  assert.deepEqual(res, { ids: ["w1"], error: null });
  assert.deepEqual(b.restored, [["w1"]]);
  assert.equal(b.rt.list()[0].note, "later");
  assert.equal(b.rt.list()[0].leftSeconds, 7200);
  w.advance(7200_000);
  assert.deepEqual(b.wakes.map((x) => x.map((o) => o.outcome)), [["elapsed"]]);
});

test("ids continue after the restored seq", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100);
  a.timer({ seconds: 7200 });
  a.timer({ seconds: 7200 });
  a.rt.dispose();
  const b = proc(w, dir, 100);
  b.rt.restoreTimers(0);
  const r = b.timer({ seconds: 60 });
  assert.deepEqual(r, { id: "w3", nextAt: w.now() + 60_000, zone: (r as { zone: string }).zone });
});

test("a one-shot due while Pi was off wakes once with the late suffix; a series wakes once with the missed count", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100);
  a.timer({ seconds: 3600 });
  a.rt.start({ kind: "timer", seconds: 0, note: "", schedule: { rule: { every: "interval", ms: 3_600_000, anchor: w.now() + 3_600_000 }, zone: "UTC", until: null }, first: w.now() + 3_600_000, zone: "UTC" } as never);
  a.rt.dispose();
  w.live.delete(100);
  w.jump(5 * HOUR + 10 * 60_000); // nobody ran for a while
  const b = proc(w, dir, 200);
  b.rt.restoreTimers(0);
  w.jump(0);
  b.rt.dispose();
  const c = proc(w, dir, 200);
  c.rt.restoreTimers(0);
  w.advance(60_000);
  const out = [...b.wakes, ...c.wakes].flat().map((o) => `${o.id}: ${o.outcome}`);
  assert.equal(out.length, 2, out.join("\n"));
  assert.match(out.find((o) => o.startsWith("w1"))!, /^w1: elapsed \(due \d{4}-\d\d-\d\d \d\d:\d\d \w{3} \(.+\), while Pi was off or the computer slept\)$/);
  assert.match(out.find((o) => o.startsWith("w2"))!, /^w2: fired \d{4}-\d\d-\d\d \d\d:00 \w{3} \(UTC\); 4 earlier firings missed \(Pi off or computer asleep\); next \d{4}-\d\d-\d\d \d\d:00 \w{3} \(UTC\)$/);
});

test("a second runtime on the same session arms nothing, lists the timers as run by another process, refuses start, and takes over after the first releases", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100);
  a.timer({ seconds: 7200, note: "mine" });
  const b = proc(w, dir, 200);
  assert.deepEqual(b.rt.restoreTimers(0), { ids: ["w1"], error: null }, "the passive runtime still knows what the file lists");
  assert.equal(b.rt.list().length, 0);
  assert.equal(b.rt.passiveTimers()[0].id, "w1");
  const r = b.timer({ seconds: 60 });
  assert.ok("error" in r && /run by another Pi process/.test(r.error), JSON.stringify(r));
  w.advance(7300_000);
  assert.equal(b.wakes.length, 0, "a passive runtime fires nothing");
  assert.equal(a.wakes.length, 1);
  a.timer({ seconds: 5000, note: "second" });
  a.rt.dispose();
  w.advance(60_000); // the passive runtime's tick takes the lock and re-reads the file
  assert.deepEqual(b.rt.list().map((x) => x.id), ["w2"]);
  w.advance(5000_000);
  assert.equal(b.wakes.length, 1);
});

test("a lock with a live pid is not taken even when its mtime is 10 minutes old; a dead pid is taken at once", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100);
  a.timer({ seconds: 7200 });
  const old = (w.now() - 10 * 60_000) / 1000;
  fs.utimesSync(a.store.lockFile, old, old);
  const b = proc(w, dir, 200);
  assert.equal(b.store.take(), false, "the holder sleeps but lives");
  w.live.delete(100);
  assert.equal(b.store.take(), true, "a crashed holder is replaced at once");
  b.store.release();
});

test("a lock older than 24 h is taken even for a live pid; own pid with another token is taken", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100);
  a.timer({ seconds: 7200 });
  const own = proc(w, dir, 100);
  assert.equal(own.store.take(), true, "a previous runtime of this process (before /reload)");
  own.store.release();
  const c = proc(w, dir, 100);
  c.timer({ seconds: 60 });
  const old = (w.now() - 25 * HOUR) / 1000;
  fs.utimesSync(c.store.lockFile, old, old);
  const d = proc(w, dir, 200);
  assert.equal(d.store.take(), true);
});

test("a holder whose lock was replaced fires nothing and writes nothing on its next tick", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100);
  a.timer({ seconds: 600, note: "x" });
  const file = fs.readFileSync(a.store.file, "utf8");
  fs.writeFileSync(a.store.lockFile, "200-1-other");
  w.advance(11 * 60_000);
  assert.equal(a.wakes.length, 0, "no double wake");
  assert.equal(fs.readFileSync(a.store.file, "utf8"), file, "no write");
  assert.equal(a.rt.list().length, 0, "the timers left this runtime");
});

test("close (cancelAll) deletes file and lock for the holder; a passive close leaves the file", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100);
  a.timer({ seconds: 7200 });
  const b = proc(w, dir, 200);
  b.rt.restoreTimers(0);
  assert.deepEqual(b.rt.cancelAll(), []);
  assert.equal(fs.existsSync(a.store.file), true, "a passive close leaves the file");
  assert.deepEqual(a.rt.cancelAll(), ["w1"]);
  assert.equal(fs.existsSync(a.store.file), false);
  assert.equal(fs.existsSync(a.store.lockFile), false);
});

test("a malformed file is set aside as .bad and reported; a file of another session is ignored", () => {
  const w = world();
  const dir = tmp();
  const a = proc(w, dir, 100);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(a.store.file, "{ not json");
  const r = a.rt.restoreTimers(0);
  assert.equal(r.ids.length, 0);
  assert.ok(r.error);
  assert.equal(fs.existsSync(`${a.store.file}.bad`), true);
  assert.equal(fs.existsSync(a.store.file), false);
  const other = proc(w, dir, 100, "sess-2");
  fs.writeFileSync(other.store.file, JSON.stringify({ v: 1, sessionId: "sess-1", seq: 1, timers: [] }));
  assert.ok(other.rt.restoreTimers(0).error, "another session's document is not trusted");
});

test("orphan sweep: a file whose last timer ended 31 days ago goes; live, 29-days-due and open-ended series stay", () => {
  const dir = tmp();
  const put = (name: string, timers: unknown[]): void => {
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ v: 1, sessionId: name, seq: 1, timers }));
    fs.writeFileSync(path.join(dir, `${name}.json.lock`), "1-1-x");
    const old = (T0 - 60 * DAY) / 1000;
    fs.utimesSync(path.join(dir, `${name}.json`), old, old);
  };
  const t = (o: Record<string, unknown>) => ({ id: "w1", note: "", zone: "UTC", createdAt: 0, rule: null, until: null, ...o });
  put("dead", [t({ nextAt: T0 - 31 * DAY })]);
  put("live", [t({ nextAt: T0 + DAY })]);
  put("recent", [t({ nextAt: T0 - 29 * DAY })]);
  put("endless", [t({ nextAt: T0 + DAY, rule: { every: "day", at: "19:00", on: [] } })]);
  put("ended", [t({ nextAt: T0 - 40 * DAY, rule: { every: "day", at: "19:00", on: [] }, until: T0 - 35 * DAY })]);
  assert.deepEqual(sweepTimerFiles(dir, T0).sort(), ["dead.json", "ended.json"]);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".lock")).sort(), ["endless.json.lock", "live.json.lock", "recent.json.lock"]);
});

type Tool = { execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; isError?: boolean }> };
function adapter(agentDir: string, sessionId: string, pid: number, alive: (p: number) => boolean = () => true) {
  delete process.env.PI_SUBAGENT_CHILD;
  let tool: Tool | undefined;
  const sent: { customType: string; content: string }[] = [];
  const appended: { type: string; data: unknown }[] = [];
  const pi = { on: () => undefined, registerTool: (t: never) => (tool = t), sendMessage: (m: never) => void sent.push(m), appendEntry: (type: string, data: unknown) => void appended.push({ type, data }) };
  const session = { id: sessionId, isChild: false, cwd: process.cwd(), agentDir, roots: null, config: () => ({}), trace: () => undefined, inRun: () => false };
  const handle = registerWait(pi as never, { session: async () => session as never, home: os.homedir(), platform: process.platform, pid, alive });
  const ctx = (mode: string, branch: unknown[] = []) => ({ mode, cwd: process.cwd(), isIdle: () => true, sessionManager: { getSessionId: () => sessionId, getBranch: () => branch, getEntries: () => branch } });
  return { handle, sent, appended, ctx, call: (c: unknown, p: Record<string, unknown>) => tool!.execute("c", p, undefined, undefined, c) };
}
const entry = (data: unknown) => [{ type: "custom", customType: WAITS_ENTRY, data }];

test("restore through the adapter: same id restores, print mode and another id do not, an unrestored stored timer id is reported lost, a listed one is not", async () => {
  const agentDir = tmp();
  const first = adapter(agentDir, "sess-r", 100);
  const c1 = first.ctx("tui");
  assert.ok(!(await first.call(c1, { action: "start", kind: "timer", seconds: 7200, note: "kept" })).isError);
  const branch = entry(waitsEntry("sess-r", [{ id: "w1", kind: "timer", note: "kept" }, { id: "w2", kind: "pid", note: "dead" }]));
  // print mode: nothing restored, so the stored w1 and w2 are both reported lost
  const printed = adapter(agentDir, "sess-r", 200, () => true);
  await printed.handle.restore(printed.ctx("print", branch) as never);
  assert.match(printed.sent[0].content, /w1 \(timer\)/);
  assert.match(printed.sent[0].content, /w2 \(pid\)/);
  assert.equal(printed.handle.active("sess-r").length, 0);
  // another id: nothing
  const other = adapter(agentDir, "sess-x", 200);
  await other.handle.restore(other.ctx("tui", entry(waitsEntry("sess-x", []))) as never);
  assert.equal(other.sent.length, 0);
  // the same id and the same process (a /reload: new runtime, other token): the lock is taken, w1 is restored, only w2 is lost
  const again = adapter(agentDir, "sess-r", 100);
  await again.handle.restore(again.ctx("tui", branch) as never);
  assert.deepEqual(again.handle.active("sess-r").map((x) => x.id), ["w1"]);
  assert.ok(!again.sent[0].content.includes("w1 (timer)"));
  assert.match(again.sent[0].content, /w2 \(pid\)/);
  again.handle.cancelAll("sess-r");
});

test("restore through the adapter: a stored timer is armed and only the event wait is named lost", async () => {
  const agentDir = tmp();
  const store = new TimerStore({ dir: path.join(agentDir, "pi-foreman", "state", "wait-timers"), sessionId: "sess-q", now: () => Date.now(), pid: 1, alive: () => false });
  fs.mkdirSync(path.dirname(store.file), { recursive: true });
  store.write(1, [{ id: "w1", note: "kept", rule: null, zone: "UTC", until: null, nextAt: Date.now() + 3 * HOUR, createdAt: Date.now() }]);
  const a = adapter(agentDir, "sess-q", 100, () => false);
  const branch = entry(waitsEntry("sess-q", [{ id: "w1", kind: "timer", note: "kept" }, { id: "w2", kind: "pid", note: "dead" }]));
  await a.handle.restore(a.ctx("tui", branch) as never);
  assert.deepEqual(a.handle.active("sess-q").map((x) => x.id), ["w1"]);
  const lost = a.sent.filter((m) => m.customType === WAKE_MESSAGE_TYPE);
  assert.equal(lost.length, 1);
  assert.ok(!lost[0].content.includes("w1 (timer)"));
  assert.match(lost[0].content, /w2 \(pid\)/);
  a.handle.cancelAll("sess-q");
  assert.equal(fs.existsSync(store.file), false);
});

test("a passive adapter window reports no file-listed id as lost", async () => {
  const agentDir = tmp();
  const dir = path.join(agentDir, "pi-foreman", "state", "wait-timers");
  const holder = new TimerStore({ dir, sessionId: "sess-p", now: () => Date.now(), pid: 100, alive: () => true });
  fs.mkdirSync(dir, { recursive: true });
  holder.write(1, [{ id: "w1", note: "", rule: null, zone: "UTC", until: null, nextAt: Date.now() + 3 * HOUR, createdAt: Date.now() }]);
  assert.ok(holder.take());
  const a = adapter(agentDir, "sess-p", 200, () => true);
  await a.handle.restore(a.ctx("tui", entry(waitsEntry("sess-p", [{ id: "w1", kind: "timer", note: "" }]))) as never);
  assert.equal(a.sent.length, 0, "w1 runs in the other process: not lost");
  assert.equal(a.handle.active("sess-p").length, 0);
  a.handle.cancelAll("sess-p");
  assert.equal(fs.existsSync(holder.file), true, "a passive close leaves the file");
});

test("a restored timer re-marks waiting_for_parent in a handoff context (markHandoffWait re-run on restore)", async (t) => {
  const { r11Rig } = await import("./_r11rig.ts");
  const x = await r11Rig(t, {}, { piExtra: { registerTool: (d: { name: string } & RigTool) => void (x0.tool = d.name === "foreman_wait" ? d : x0.tool) } });
  const events = (decision: string) => x.trace().filter((e) => e.event === "waiting_for_parent" && e.decision === decision);
  // no handoff dir yet: a plain timer wait does not set the flag
  const started = (await x0.tool!.execute("w", { action: "start", kind: "timer", seconds: 7200, note: "kept" }, undefined, undefined, x.ctx)) as unknown as { details: { id: string } };
  assert.equal(events("set").length, 0);
  // the session now owns a handoff dir holding a plan.md; a reload restores the stored timer, which marks the flag again
  const dir = path.join(x.agentDir, "pi-foreman", "handoffs", "20261129-080000-job");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "parent"), `${x.sessionId}\n`);
  fs.writeFileSync(path.join(dir, "plan.md"), "plan\n");
  await x.fire("session_shutdown", {}); // a restart: the old runtime goes, its timer file stays
  await x.restart();
  assert.equal(events("set").length, 1);
  assert.equal(events("set")[0].toolFamily, "timer");
  await x0.tool!.execute("c", { action: "cancel", id: started.details.id }, undefined, undefined, x.ctx);
  assert.equal(events("cleared").length, 1, "the restored id is tracked as a handoff wait: its cancel clears the flag");
});
type RigTool = { execute: (...a: unknown[]) => Promise<unknown> };
const x0: { tool?: RigTool } = {};
