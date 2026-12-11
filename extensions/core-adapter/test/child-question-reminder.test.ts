// Ledger 5 (no false "child waited 10 min" reminder): the answer to the receipt id clears the record, a replayed answered question makes no new
// record, a later non-question message of the child drops the record, and a child that works at reminder time gets no reminder.
import "./_hermetic-env.mjs";
import { inprocSpawner } from "./_read-clear-inproc.ts"; // first after the preload: the git answers are in place before the adapter loads
import { after, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHILD_BLOCKED_TYPE, ChildBlocked } from "../childblocked.ts";
import { IntercomCarry } from "../intercomcarry.ts";
import { liveDir } from "../livestate.ts";
import { writeRegistry } from "../session.ts";
import { r11Rig } from "./_r11rig.ts";

const MIN = 60_000;
const T0 = Date.parse("2026-12-10T08:00:00.000Z");

// ---- ChildBlocked + IntercomCarry, no adapter ----

function rig() {
  const agentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-cqr-")));
  let now = T0;
  const sent: string[] = [];
  const carry = new IntercomCarry();
  const cb = new ChildBlocked({ agentDir, sessionId: "parent-sess", opener: () => "fm-parent", seconds: () => 600, carry, send: (text) => sent.push(text), now: () => now });
  const handoff = path.join(agentDir, "pi-foreman", "handoffs", "job");
  fs.mkdirSync(handoff, { recursive: true });
  fs.writeFileSync(path.join(handoff, "live.json"), JSON.stringify({ intercomId: "fm-job-1", piSessionId: "child-sess" }));
  writeRegistry(agentDir, { version: 1, sessions: [{ label: "job", child: "fm-job-1", parent: "fm-parent", handoff, status: "open" }] });
  const live = (f: Record<string, unknown>) => {
    fs.mkdirSync(liveDir(agentDir), { recursive: true });
    fs.writeFileSync(path.join(liveDir(agentDir), "child-sess.json"), JSON.stringify({ heartbeatAt: new Date(now).toISOString(), ...f }));
  };
  return { carry, cb, sent, live, advance: (ms: number) => { now += ms; }, at: () => now, cleanup: () => fs.rmSync(agentDir, { recursive: true, force: true }) };
}

test("a child that works at reminder time gets no reminder and its record goes", (t) => {
  const r = rig();
  t.after(r.cleanup);
  r.carry.note("fm-job-1", "job", r.at());
  r.live({ state: "idle", lastEventAt: new Date(r.at() + 5_000).toISOString() });
  r.advance(9 * MIN);
  r.live({ state: "working", presence: "working", lastEventAt: new Date(r.at()).toISOString() });
  r.advance(MIN);
  r.live({ state: "working", presence: "working", lastEventAt: new Date(r.at()).toISOString() });
  r.cb.tick();
  assert.equal(r.sent.length, 0);
  assert.equal(r.carry.records.size, 0);
});

test("an unended run or a bg task counts as work at reminder time", (t) => {
  for (const extra of [{ runs: [{ endedAt: null }] }, { tasks: [{ id: "t" }] }]) {
    const r = rig();
    t.after(r.cleanup);
    r.carry.note("fm-job-1", "job", r.at());
    r.advance(10 * MIN);
    r.live({ state: "idle", lastEventAt: new Date(r.at() - 9 * MIN).toISOString(), ...extra });
    r.cb.tick();
    assert.equal(r.sent.length, 0, JSON.stringify(extra));
    assert.equal(r.carry.records.size, 0);
  }
});

test("a child idle at reminder time is reminded once, also when its last event came seconds after the question", (t) => {
  const r = rig();
  t.after(r.cleanup);
  r.carry.note("fm-job-1", "job", r.at());
  r.advance(10 * MIN);
  r.live({ state: "idle", runs: [{ endedAt: 1 }], tasks: [], lastEventAt: new Date(T0 + 4_000).toISOString() });
  r.cb.tick();
  assert.equal(r.sent.length, 1);
  r.advance(MIN);
  r.cb.tick();
  assert.equal(r.sent.length, 1, "once");
});

test("a stale live file (no heartbeat for minutes) does not hide the reminder", (t) => {
  const r = rig();
  t.after(r.cleanup);
  r.carry.note("fm-job-1", "job", r.at());
  r.live({ state: "working", presence: "waiting-external" });
  r.advance(10 * MIN);
  r.cb.tick();
  assert.equal(r.sent.length, 1);
});

test("an answer sent to the receipt id (the registry child) clears the record", () => {
  const c = new IntercomCarry();
  c.note("fm-job-1", "job", 1, "m1");
  c.answered("fm-job-1");
  assert.equal(c.records.size, 0);
});

test("a question message answered once makes no new record when it is noted again; another message id does", () => {
  const c = new IntercomCarry();
  c.note("fm-job-1", "job", 1, "m1");
  c.answered("fm-job-1");
  c.note("fm-job-1", "job", 2, "m1");
  assert.equal(c.records.size, 0, "replayed");
  c.note("fm-job-1", "job", 3, "m2");
  assert.equal(c.records.get("fm-job-1")?.at, 3, "a new question");
});

test("the answered ids are capped at 200: the oldest is forgotten", () => {
  const c = new IntercomCarry();
  for (let i = 0; i < 201; i++) {
    c.note("fm-job-1", "job", i, `m${i}`);
    c.answered("fm-job-1");
  }
  c.note("fm-job-1", "job", 1000, "m0");
  assert.equal(c.records.size, 1, "m0 fell out");
  c.answered("fm-job-1");
  c.note("fm-job-1", "job", 1001, "m200");
  assert.equal(c.records.size, 0, "m200 is still known");
});

// ---- through the adapter (index.ts noteQuestion) ----

type Sent = { customType: string; content: string };
const sentMsgs: Sent[] = [];
const cleanups: (() => void | Promise<void>)[] = [];
let shared: Awaited<ReturnType<typeof r11Rig>>;
before(async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"] });
  shared = await r11Rig({ after: (fn) => void cleanups.push(fn) }, {}, { deps: { spawner: inprocSpawner }, piExtra: { sendMessage: (m: Sent) => void sentMsgs.push(m) } });
}, { timeout: 20_000 });
after(async () => {
  for (const fn of cleanups.reverse()) await fn();
  mock.timers.reset();
}, { timeout: 20_000 });

async function arig() {
  sentMsgs.length = 0;
  await shared.fire("agent_end", {});
  const handoff = path.join(shared.agentDir, "pi-foreman", "handoffs", "20261210-080000-job");
  fs.mkdirSync(handoff, { recursive: true });
  writeRegistry(shared.agentDir, { version: 1, sessions: [{ label: "job", child: "fm-job-1", parent: shared.sessionId, handoff, status: "open" }] });
  let n = 0;
  const inbound = (body: string, id?: string) => {
    const mid = id ?? `msg-${++n}-${Date.now()}`;
    return shared.fire("message_end", { message: { role: "custom", customType: "intercom_message", content: `**From job**\n\n${body}`, details: { from: { id: "fm-job-1", name: "job" }, bodyText: body, message: { id: mid, content: { text: `**From job**\n\n${body}` } } } } });
  };
  const send = (to: string) => shared.fire("tool_result", { toolName: "intercom", toolCallId: `s-${to}-${++n}`, input: { action: "send", to, message: "Answer: A" }, details: { delivered: true }, content: [{ type: "text", text: `Message sent to ${to}` }], isError: false });
  await send("fm-job-1");
  const tick = (k: number) => { for (let i = 0; i < k; i++) mock.timers.tick(MIN); };
  const reminders = () => sentMsgs.filter((s) => s.customType === CHILD_BLOCKED_TYPE && /for your answer to its question/.test(s.content));
  return { inbound, send, tick, reminders };
}

test("adapter: a later non-question message of the child drops its open question", async () => {
  const x = await arig();
  await x.inbound("Question: which?");
  await x.inbound("Update from job: went on with option A");
  x.tick(12);
  assert.equal(x.reminders().length, 0);
});

test("adapter: a question after the update is a new record and is reminded", async () => {
  const x = await arig();
  await x.inbound("Question: first?");
  await x.inbound("Update from job: went on");
  await x.inbound("Question: second?");
  x.tick(11);
  assert.equal(x.reminders().length, 1);
});

test("adapter: the same answered question delivered again makes no record", async () => {
  const x = await arig();
  await x.inbound("Question: which?", "same-id-1");
  await x.send("fm-job-1");
  await x.inbound("Question: which?", "same-id-1");
  x.tick(12);
  assert.equal(x.reminders().length, 0);
});

test("a child with a PR watch (state working, presence waiting-external) and no answer is reminded; presence working is not", (t) => {
  const r = rig();
  t.after(r.cleanup);
  r.carry.note("fm-job-1", "job", r.at());
  r.advance(10 * MIN);
  r.live({ state: "working", presence: "waiting-external", runs: [], tasks: [] });
  r.cb.tick();
  assert.equal(r.sent.length, 1);
  const w = rig();
  t.after(w.cleanup);
  w.carry.note("fm-job-1", "job", w.at());
  w.advance(10 * MIN);
  w.live({ state: "working", presence: "working", runs: [], tasks: [] });
  w.cb.tick();
  assert.equal(w.sent.length, 0);
});

test("adapter: an automatic PR notice from the child keeps its open question; Update from drops it", async () => {
  const x = await arig();
  await x.inbound("Question: which?");
  await x.inbound("pi-foreman-pr: PR #7 merged");
  x.tick(11);
  assert.equal(x.reminders().length, 1, "the notice kept the record");
  const y = await arig();
  await y.inbound("Question: again?");
  await y.inbound("Update from job: went on");
  y.tick(12);
  assert.equal(y.reminders().length, 0);
});
