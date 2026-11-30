// foreman_wait timers beyond `seconds`: clock times, repeating schedules, no 24 h cap, one outcome per firing, one line per id per wake,
// the list texts, the two limits, and the warm-tier input. Fake timers and a fake wall clock; explicit zones and fixed epochs.
import { after, mock, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseStart, registerWait, WaitRuntime } from "../wait.ts";
import type { Outcome, Timers, ValidSpec, WaitLimits } from "../wait.ts";
import { formatWaits } from "../bg.ts";

const BERLIN = "Europe/Berlin";
const utc = (y: number, mo: number, d: number, h = 0, mi = 0): number => Date.UTC(y, mo - 1, d, h, mi);
/** Monday 2026-11-30 12:00 in Berlin. */
const START = utc(2026, 11, 30, 11, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LIMITS: WaitLimits = { batchWindowSeconds: 0, maxSeconds: 86400, maxActive: 8, maxTimers: 16, ci: true };
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "wait-sched-"));
after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
const bound = { cwd: process.cwd(), home: os.homedir(), agentDir: agentDir, platform: process.platform, roots: null };

/** One-shot timers fired by advance() (step by step) or jump() (the wall clock leaps, as after a sleep: every due timer fires once). */
function fakeClock(start = START) {
  let now = start;
  let next = 0;
  const due = new Map<number, { at: number; fn: () => void }>();
  const timers: Timers = { set: (fn, ms) => (due.set(++next, { at: now + ms, fn }), next), clear: (h) => void due.delete(h as number) };
  const earliest = (limit: number): [number, { at: number; fn: () => void }] | undefined => [...due.entries()].filter(([, t]) => t.at <= limit).sort((a, b) => a[1].at - b[1].at)[0];
  return {
    timers,
    now: () => now,
    advance(ms: number): void {
      const end = now + ms;
      for (let e = earliest(end); e; e = earliest(end)) {
        due.delete(e[0]);
        now = Math.max(now, e[1].at);
        e[1].fn();
      }
      now = end;
    },
    jump(ms: number): void {
      now += ms;
      for (let e = earliest(now); e; e = earliest(now)) {
        due.delete(e[0]);
        e[1].fn();
      }
    },
    pending: () => due.size,
  };
}

function rig(limits: WaitLimits = LIMITS, files: Set<string> = new Set()) {
  const clock = fakeClock();
  const sent: Outcome[][] = [];
  const held: Outcome[] = [];
  const busy = { v: false };
  const notes: string[] = [];
  const trace: Record<string, unknown>[] = [];
  // the wake path of registerWait: a busy session holds the outcomes, `settle` sends them; a send marks them delivered
  const send = (o: Outcome[]): void => {
    sent.push(o.map((x) => ({ ...x })));
    rt.delivered(o.map((x) => x.id));
  };
  const rt = new WaitRuntime({
    timers: clock.timers,
    now: clock.now,
    limits: () => limits,
    stat: (p) => (files.has(p) ? 7 : null),
    alive: () => true,
    gh: () => Promise.reject(new Error("unused")),
    wake: (o) => (busy.v ? void held.push(...o) : send([...held.splice(0), ...o])),
    trace: (r) => trace.push(r),
    note: (t) => notes.push(t),
  });
  const settle = (): void => {
    busy.v = false;
    if (held.length) send(held.splice(0));
  };
  const spec = (params: Record<string, unknown>): ValidSpec => {
    const r = parseStart({ kind: "timer", ...params }, limits, bound, { now: clock.now(), zone: BERLIN });
    assert.ok(!("error" in r), JSON.stringify(r));
    return r;
  };
  const texts = (): string[][] => sent.map((o) => o.map((x) => `${x.id}: ${x.outcome}`));
  return { rt, clock, sent, held, busy, notes, trace, settle, spec, texts };
}

test("seconds: 172800 (two days) is accepted and fires once with elapsed", () => {
  const r = rig();
  const spec = r.spec({ seconds: 172800 });
  assert.deepEqual(spec, { kind: "timer", seconds: 172800, note: "" });
  assert.ok("id" in r.rt.start(spec));
  r.clock.advance(172800 * 1000 - 1000);
  assert.equal(r.sent.length, 0);
  r.clock.advance(1000);
  assert.deepEqual(r.texts(), [["w1: elapsed"]]);
  assert.equal(r.rt.active, 0);
  r.clock.advance(5 * DAY);
  assert.equal(r.sent.length, 1, "a one-shot fires once");
});

test("at: a one-shot fires once at the clock time with elapsed", () => {
  const r = rig();
  const res = r.rt.start(r.spec({ at: "2026-11-30 15:30" }));
  assert.ok("nextAt" in res && res.nextAt === utc(2026, 11, 30, 14, 30) && res.zone === BERLIN);
  r.clock.advance(3 * HOUR);
  assert.equal(r.sent.length, 0, "14:00 Berlin: not yet");
  r.clock.advance(30 * 60_000);
  assert.deepEqual(r.texts(), [["w1: elapsed"]]);
  r.clock.advance(2 * DAY);
  assert.equal(r.sent.length, 1);
});

test("a late one-shot says Pi was off or the computer slept; one within 2 minutes does not", () => {
  const r = rig();
  r.rt.start(r.spec({ at: "2026-11-30 15:30" }));
  r.clock.jump(5 * HOUR);
  assert.deepEqual(r.texts(), [["w1: elapsed (due 2026-11-30 15:30 Mon (Europe/Berlin), while Pi was off or the computer slept)"]]);
  const q = rig();
  q.rt.start(q.spec({ seconds: 600 }));
  q.clock.jump(600_000 + 90_000);
  assert.deepEqual(q.texts(), [["w1: elapsed"]]);
});

test("a daily series fires on three days: three wakes, each with its next firing; it stays open", () => {
  const r = rig();
  const res = r.rt.start(r.spec({ every: "day", at: "19:00", note: "standup" }));
  assert.ok("nextAt" in res && res.nextAt === utc(2026, 11, 30, 18, 0));
  r.clock.advance(8 * HOUR);
  assert.deepEqual(r.texts(), [["w1: fired 2026-11-30 19:00 Mon (Europe/Berlin); next 2026-12-01 19:00 Tue (Europe/Berlin)"]]);
  r.clock.advance(DAY);
  r.clock.advance(DAY);
  assert.equal(r.sent.length, 3);
  assert.match(r.texts()[2][0], /^w1: fired 2026-12-02 19:00 Wed \(Europe\/Berlin\); next 2026-12-03 19:00 Thu/);
  assert.equal(r.rt.active, 1, "a series stays open");
  assert.equal(r.rt.list()[0].kind, "timer");
  assert.equal(r.sent[0][0].note, "standup");
});

test("a 3-day clock jump gives one wake that counts the missed firings", () => {
  const r = rig();
  r.rt.start(r.spec({ every: "day", at: "19:00" }));
  r.clock.jump(2 * DAY + 8 * HOUR + 30 * 60_000); // Wed 2026-12-02 20:30 Berlin: Mon, Tue and Wed 19:00 are due
  assert.deepEqual(r.texts(), [["w1: fired 2026-12-02 19:00 Wed (Europe/Berlin); 2 earlier firings missed (Pi off or computer asleep); next 2026-12-03 19:00 Thu (Europe/Berlin)"]]);
  const s = rig();
  s.rt.start(s.spec({ every: "day", at: "19:00" }));
  s.clock.jump(DAY + 8 * HOUR); // Tue 20:00: Mon and Tue due
  assert.match(s.texts()[0][0], /1 earlier firing missed/);
});

test("until: the last firing says so and the entry is gone; nothing fires after", () => {
  const r = rig();
  r.rt.start(r.spec({ every: "day", at: "19:00", until: "2026-12-01" }));
  r.clock.advance(8 * HOUR);
  r.clock.advance(DAY);
  assert.equal(r.sent.length, 2);
  assert.equal(r.texts()[1][0], "w1: fired 2026-12-01 19:00 Tue (Europe/Berlin); last firing");
  assert.equal(r.rt.active, 0);
  r.clock.advance(3 * DAY);
  assert.equal(r.sent.length, 2);
  assert.equal(r.clock.pending(), 0, "no timer left: no tick either");
});

test("a jump past until reports the firings through the last one", () => {
  const r = rig();
  r.rt.start(r.spec({ every: "day", at: "19:00", until: "2026-12-01" }));
  r.clock.jump(10 * DAY);
  assert.equal(r.texts()[0][0], "w1: fired 2026-12-01 19:00 Tue (Europe/Berlin); 1 earlier firing missed (Pi off or computer asleep); last firing");
  assert.equal(r.rt.active, 0);
});

test("cancel stops the whole series", () => {
  const r = rig();
  r.rt.start(r.spec({ every: "30m" }));
  r.clock.advance(HOUR + 60_000);
  assert.equal(r.sent.length, 2);
  assert.ok(r.rt.cancel("w1"));
  assert.equal(r.rt.active, 0);
  r.clock.advance(5 * DAY);
  assert.equal(r.sent.length, 2);
  assert.equal(r.clock.pending(), 0);
});

test("two firings inside one batch window give one line for the id, with the missed count raised", () => {
  const r = rig({ ...LIMITS, batchWindowSeconds: 3600 });
  r.rt.start(r.spec({ every: "10m" }));
  r.clock.advance(10 * 60_000); // first firing: at once, opens the window
  assert.equal(r.sent.length, 1);
  r.clock.advance(10 * 60_000); // second: batched
  r.clock.advance(10 * 60_000); // third: replaces the second
  assert.equal(r.sent.length, 1, "inside the window");
  r.clock.advance(39 * 60_000);
  assert.equal(r.sent.length, 1, "still inside the window at minute 69");
  r.clock.advance(2 * 60_000); // the window opened at minute 10 closes at minute 70
  assert.ok(r.sent.length >= 2);
  assert.equal(r.sent[1].length, 1, "one line for the id");
  assert.match(r.sent[1][0].outcome, /^fired 2026-11-30 13:\d\d Mon \(Europe\/Berlin\); [2-9] earlier firings missed \(Pi off or computer asleep\); next /);
});

test("two firings during a busy hold give one line for the id", () => {
  const r = rig();
  r.busy.v = true;
  r.rt.start(r.spec({ every: "10m" }));
  r.clock.advance(35 * 60_000); // three firings while the session is busy
  assert.equal(r.held.length, 1, "one held outcome");
  assert.equal(r.sent.length, 0);
  assert.match(r.held[0].outcome, /2 earlier firings missed/);
  r.settle();
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].length, 1);
  assert.deepEqual(r.rt.pendingOutcomes(), [], "delivered: nothing stays stored");
  r.clock.advance(10 * 60_000);
  assert.equal(r.sent.length, 2);
  assert.doesNotMatch(r.sent[1][0].outcome, /missed/, "the count starts again after a delivery");
});

test("list: a timer shows its next firing and rule, an event wait how long it has been open", () => {
  const r = rig();
  r.rt.start(r.spec({ every: "day", at: "19:00", on: ["mon", "tue", "wed", "thu", "fri"], until: "2026-12-04", note: "standup" }));
  r.rt.start({ kind: "pid", pid: 4242, note: "build" });
  r.clock.advance(30 * 60_000);
  const [t, p] = r.rt.list();
  assert.equal(t.next, "2026-11-30 19:00 Mon (Europe/Berlin)");
  assert.equal(t.rule, "every day 19:00 mon-fri until 2026-12-04");
  assert.equal(t.nextAt, utc(2026, 11, 30, 18, 0));
  assert.equal(t.leftSeconds, 6.5 * 3600, "seconds to the next firing");
  assert.equal(p.leftSeconds, 0, "an event wait has no deadline: 0 on the wire");
  assert.equal(p.next, undefined);
  const text = formatWaits(r.rt.list(), []);
  assert.match(text, /^w1 timer "standup": 1800s waited, next firing in 23400s \(2026-11-30 19:00 Mon \(Europe\/Berlin\)\), every day 19:00 mon-fri until 2026-12-04\nw2 pid "build": 1800s waited, open$/);
});

test("the tool's list and start texts: next firing, rule, open for", async (t) => {
  delete process.env.PI_SUBAGENT_CHILD;
  // pin the wall clock (registerWait reads Date.now) to Mon 18:04 UTC, 56 min before the 19:00 firing: the list says "in 56m"
  mock.timers.enable({ apis: ["Date"], now: utc(2026, 11, 30, 18, 4) });
  t.after(() => mock.timers.reset());
  let tool: { execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; details: Record<string, unknown>; isError?: boolean }> } | undefined;
  const pi = { on: () => undefined, registerTool: (t: never) => (tool = t), sendMessage: () => undefined, appendEntry: () => undefined };
  const session = { id: "s-sched", isChild: false, cwd: process.cwd(), agentDir: agentDir, roots: null, config: () => ({}), trace: () => undefined, inRun: () => false };
  registerWait(pi as never, { session: async () => session as never, home: os.homedir(), platform: process.platform });
  const ctx = { mode: "tui", cwd: process.cwd(), isIdle: () => true, sessionManager: { getSessionId: () => "s-sched" } };
  const call = (p: Record<string, unknown>) => tool!.execute("c", p, undefined, undefined, ctx);
  const a = await call({ action: "start", kind: "timer", every: "day", at: "19:00", on: ["mon", "fri"], timeZone: "UTC", until: "2030-01-01" });
  assert.ok(!a.isError, a.content[0].text);
  assert.match(a.content[0].text, /^Wait w1 \(timer\) started; first firing 2026-11-30 19:00 Mon \(UTC\)\. End your turn/);
  const b = await call({ action: "start", kind: "pid", pid: process.pid, note: "p" });
  assert.match(b.content[0].text, /^Wait w2 \(pid\) started; it stays open until it resolves or is cancelled\./);
  const l = await call({ action: "list" });
  assert.match(l.content[0].text, /^w1 timer: next 2026-11-30 19:00 Mon \(UTC\) \(in 56m\), every day 19:00 mon,fri until 2030-01-01\nw2 pid "p": open for 0s$/);
  const refused = await call({ action: "start", kind: "timer", every: "5m" });
  assert.ok(refused.isError && /every must be "day" or an interval/.test(refused.content[0].text));
  const other = await call({ action: "start", kind: "pid", pid: process.pid, at: "2030-01-01 10:00" });
  assert.ok(other.isError && /at is only for kind "timer"/.test(other.content[0].text));
  assert.ok(!(await call({ action: "cancel", id: "w1" })).isError);
  assert.ok(!(await call({ action: "cancel", id: "w2" })).isError);
  assert.equal((await call({ action: "list" })).content[0].text, "No active waits.");
});

test("parseStart: timer fields of another kind and mixed forms are refused", () => {
  const e = (p: Record<string, unknown>): string => {
    const r = parseStart(p, LIMITS, bound);
    assert.ok("error" in r, JSON.stringify(p));
    return r.error;
  };
  for (const f of [{ at: "2030-01-01 10:00" }, { every: "day" }, { on: ["mon"] }, { until: "2030-01-01" }, { timeZone: "UTC" }]) {
    assert.match(e({ kind: "file", path: "x", ...f }), /is only for kind "timer"/);
    assert.match(e({ kind: "pid", pid: 4242, ...f }), /is only for kind "timer"/);
  }
  assert.match(e({ kind: "timer", seconds: 60, at: "2030-01-01 10:00" }), /give one of seconds, at or every/);
  assert.match(e({ kind: "timer", seconds: 60, every: "30m" }), /give one of seconds, at or every/);
  assert.match(e({ kind: "timer", seconds: 1.5 }), /timer seconds must be an integer of at least 1/);
  assert.match(e({ kind: "timer", seconds: 60, timeZone: "Nope/Nowhere" }), /timeZone must be an IANA/);
  assert.match(e({ kind: "timer" }), /needs seconds, at, or every/);
  assert.ok("kind" in parseStart({ kind: "timer", seconds: 60, timeZone: "UTC" }, LIMITS, bound));
});

test("maxTimers and maxActive refusals name their keys; timers and event waits do not share a count", () => {
  const r = rig({ ...LIMITS, maxActive: 1, maxTimers: 2 });
  assert.ok("id" in r.rt.start(r.spec({ seconds: 3600 })));
  assert.ok("id" in r.rt.start(r.spec({ every: "1h" })));
  const t = r.rt.start(r.spec({ seconds: 60 }));
  assert.ok("error" in t && t.error.includes("wait.maxTimers 2"), JSON.stringify(t));
  assert.ok("id" in r.rt.start({ kind: "pid", pid: 4242, note: "" }), "event waits have their own count");
  const e = r.rt.start({ kind: "file", path: "/f", note: "" });
  assert.ok("error" in e && e.error.includes("wait.maxActive 1"), JSON.stringify(e));
  assert.equal(r.rt.capacityError("timer")?.includes("wait.maxTimers"), true);
  assert.ok(r.rt.cancel("w1"));
  assert.equal(r.rt.capacityError("timer"), null);
  r.rt.dispose();
  const limits = (maxTimers?: number): WaitLimits => ({ batchWindowSeconds: 0, maxSeconds: 1, maxActive: 1, ...(maxTimers ? { maxTimers } : {}), ci: true });
  const d = new WaitRuntime({ timers: fakeClock().timers, now: () => START, limits: () => limits(), stat: () => null, alive: () => true, gh: () => Promise.reject(new Error("x")), wake: () => undefined, trace: () => undefined });
  for (let i = 0; i < 16; i++) assert.ok("id" in d.start({ kind: "timer", seconds: 60, note: "" }), "default maxTimers is 16");
  assert.ok("error" in d.start({ kind: "timer", seconds: 60, note: "" }));
  d.dispose();
});

test("warmActive: event waits and a timer inside the horizon count, a timer beyond it does not", () => {
  const r = rig();
  r.rt.start(r.spec({ seconds: 600 }));
  r.rt.start(r.spec({ at: "2026-12-04 07:30" }));
  assert.deepEqual(r.rt.warmActive(null).map((w) => w.id), [], "no span end: no timer counts");
  assert.deepEqual(r.rt.warmActive(START + 11_000).map((w) => w.id), []);
  assert.deepEqual(r.rt.warmActive(START + 700_000).map((w) => w.id), ["w1"]);
  r.rt.start({ kind: "pid", pid: 4242, note: "" });
  assert.deepEqual(r.rt.warmActive(null).map((w) => w.id), ["w3"], "event waits always count");
  assert.deepEqual(r.rt.warmActive(START + 700_000).map((w) => w.id), ["w1", "w3"]);
  assert.equal(r.rt.active, 3, "active still counts every wait (finish gate, sidebar)");
});

test("the tick: one timer per runtime, never longer than 60 s, none without a timer or event wait", () => {
  const r = rig();
  assert.equal(r.clock.pending(), 0);
  r.rt.start(r.spec({ seconds: 7 * 86400 }));
  r.rt.start(r.spec({ every: "day", at: "19:00" }));
  assert.equal(r.clock.pending(), 1, "one clock for all timers");
  r.rt.start({ kind: "pressure", mode: "critical", args: [1], pollMs: 1000, boundSeconds: 5, note: "" });
  r.rt.dispose();
  assert.equal(r.clock.pending(), 0);
});
