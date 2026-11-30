// The daily quiet note for event waits open 24 h or more (WaitRuntime.remind), and its delivery through registerWait without a turn.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerWait, WaitRuntime, WAIT_NOTE_TYPE } from "../wait.ts";
import type { Timers, WaitLimits } from "../wait.ts";

const HOUR = 3_600_000;
const LIMITS: WaitLimits = { batchWindowSeconds: 0, maxSeconds: 86400, maxActive: 8, maxTimers: 16, ci: true };

const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "wait-rem-"));
after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
function rig() {
  let now = 1_800_000_000_000;
  let n = 0;
  const due = new Map<number, { at: number; fn: () => void }>();
  const timers: Timers = { set: (fn, ms) => (due.set(++n, { at: now + ms, fn }), n), clear: (h) => void due.delete(h as number) };
  const notes: string[] = [];
  const rt = new WaitRuntime({ timers, now: () => now, limits: () => LIMITS, stat: () => null, alive: () => true, gh: () => Promise.reject(new Error("x")), wake: () => undefined, trace: () => undefined, note: (t) => notes.push(t) });
  const advance = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      const e = [...due.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!e) break;
      due.delete(e[0]);
      now = Math.max(now, e[1].at);
      e[1].fn();
    }
    now = end;
  };
  return { rt, notes, advance };
}

test("an event wait open 24 h gets one note, then one a day; none before 24 h", () => {
  const r = rig();
  r.rt.start({ kind: "pid", pid: 4242, note: "build" });
  r.advance(23 * HOUR);
  assert.equal(r.notes.length, 0);
  r.advance(2 * HOUR);
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0], /^foreman_wait: still open: w1 \(pid\) "build" for 24h\. Cancel any you no longer need\.$/);
  r.advance(20 * HOUR);
  assert.equal(r.notes.length, 1, "once a day");
  r.advance(6 * HOUR);
  assert.equal(r.notes.length, 2);
  assert.match(r.notes[1], /for 48h\./);
});

test("the note lists every open event wait together; timers and pressure waits are not named", () => {
  const r = rig();
  r.rt.start({ kind: "pid", pid: 4242, note: "" });
  r.rt.start({ kind: "child", label: "job", note: "n" });
  r.rt.start({ kind: "timer", seconds: 7 * 86400, note: "" });
  r.advance(25 * HOUR);
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0], /w1 \(pid\) for 24h, w2 \(child "job"\) "n" for 24h\./);
  assert.ok(!r.notes[0].includes("w3"));
});

test("a wait cancelled before 24 h never notes; a timer alone never notes", () => {
  const r = rig();
  r.rt.start({ kind: "pid", pid: 4242, note: "" });
  r.rt.start({ kind: "timer", seconds: 7 * 86400, note: "" });
  r.advance(10 * HOUR);
  r.rt.cancel("w1");
  r.advance(30 * HOUR);
  assert.equal(r.notes.length, 0);
});

test("the note reaches the session as a foreman_wait_note without triggering a turn", async () => {
  delete process.env.PI_SUBAGENT_CHILD;
  const real = Date.now;
  let tool: { execute: (...a: unknown[]) => Promise<{ isError?: boolean }> } | undefined;
  const sent: { msg: { customType: string; content: string }; opts: Record<string, unknown> }[] = [];
  const handlers = new Map<string, (...a: unknown[]) => unknown>();
  const pi = { on: (n: string, h: never) => handlers.set(n, h), registerTool: (t: never) => (tool = t), sendMessage: (msg: never, opts: never) => sent.push({ msg, opts }), appendEntry: () => undefined };
  const session = { id: "s-rem", isChild: false, cwd: process.cwd(), agentDir: agentDir, roots: null, config: () => ({}), trace: () => undefined, inRun: () => false };
  registerWait(pi as never, { session: async () => session as never, home: os.homedir(), platform: process.platform });
  const ctx = { mode: "tui", cwd: process.cwd(), isIdle: () => true, sessionManager: { getSessionId: () => "s-rem" } };
  let offset = 0;
  const ticks: (() => void)[] = [];
  const realSet = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void) => (ticks.push(fn), 0)) as never;
  Date.now = () => real() + offset;
  try {
    const r = await tool!.execute("c", { action: "start", kind: "pid", pid: process.pid, note: "p" }, undefined, undefined, ctx);
    assert.ok(!r.isError);
    offset = 25 * HOUR;
    assert.ok(ticks.length > 0, "the clock tick is armed");
    for (const f of ticks.splice(0)) f();
  } finally {
    Date.now = real;
    globalThis.setTimeout = realSet;
    await tool!.execute("c", { action: "cancel", id: "w1" }, undefined, undefined, ctx);
  }
  const notes = sent.filter((s) => s.msg.customType === WAIT_NOTE_TYPE);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].opts.triggerTurn, false);
  assert.match(notes[0].msg.content, /still open: w1 \(pid\) "p"/);
});
