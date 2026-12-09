// Owner-tagged test runs in the adapter (ledger test-run-stop): the tag at load, the stop at a child's run end (timeout, interrupt, reload),
// the notice that names the stopped runs, and the stop of a quitting session only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OWNER_ENV, type StopResult, type TestRunStopper } from "../testrunowner.ts";
import { BINDINGS_ENV, BINDING_NS } from "../usage.ts";
import { r11Rig } from "./_r11rig.ts";
import { tick, world } from "./_r46world.ts";
import { bindingOf } from "./_verdict-rig.ts";

type Sent = { message: { customType: string; content: string }; options: unknown }[];

function fakeStopper(answer: StopResult | ((tag: string) => StopResult) = { stopped: [], still: [], before: [] }) {
  const calls: { tag: string; since?: number }[] = [];
  const detached: string[] = [];
  const stopper: TestRunStopper = {
    stop: async (tag, o) => {
      calls.push({ tag, ...(o.since !== undefined ? { since: o.since } : {}) });
      return typeof answer === "function" ? answer(tag) : answer;
    },
    stopDetached: (tag) => void detached.push(tag),
  };
  return { stopper, calls, detached };
}
const noticeOf = (sent: Sent) => sent.filter((m) => m.message.customType === "pi-foreman-test-runs-stopped");
const traces = async (w: ReturnType<typeof world>, event: string) => (await w.traceEvents()).filter((e) => e.event === event);

async function startChild(t: Parameters<typeof world>[0], answer?: StopResult | ((tag: string) => StopResult)) {
  const sent: Sent = [];
  const f = fakeStopper(answer);
  const w = world(t, { ceremony: { default: "standard" }, sent, testRunStopper: f.stopper });
  const a = await w.adapter("startup");
  const before = Date.now();
  const r = await a.agentLaunch("builder", "build the widget");
  assert.equal(r.blocked, null, String(r.blocked));
  const b = bindingOf(a.inputOf(r.id)) as { launchId: string };
  return { w, a, r, b, f, sent, before };
}

test("a child that timed out with a queued run: the stop call names its launch tag, with since from its launch, and the notice names the stopped run", async (t) => {
  const { w, a, r, b, f, sent, before } = await startChild(t, { stopped: ["q-1"], still: [], before: [] });
  await a.endEvent({ runId: `run-${r.id}`, agent: "builder", success: false, timedOut: true });
  await tick(80);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.tag, `launch:${b.launchId}`);
  assert.ok(f.calls[0]!.since! >= before && f.calls[0]!.since! <= Date.now(), "since is the run's start time");
  const [n] = noticeOf(sent);
  assert.match(n!.message.content, /^pi-foreman: run run-c1 \(builder\) failed; stopped its test runs: q-1$/);
  assert.deepEqual(n!.options, { triggerTurn: false });
  const [tr] = await traces(w, "test_runs_stopped");
  assert.deepEqual([tr?.stopped, tr?.before, tr?.still, tr?.names, tr?.launch], [1, 0, 0, "q-1", b.launchId]);
});

test("an interrupted child with a running run: paused, the same stop and notice", async (t) => {
  const { a, r, b, f, sent } = await startChild(t, { stopped: ["r-9"], still: [], before: [] });
  await a.endEvent({ runId: `run-${r.id}`, agent: "builder", success: false, interrupted: true });
  await tick(80);
  assert.deepEqual(f.calls.map((c) => c.tag), [`launch:${b.launchId}`]);
  assert.match(noticeOf(sent)[0]!.message.content, /\(builder\) paused; stopped its test runs: r-9$/);
});

test("the child stopped its runs first: the notice still names them (before), and a still-running run is named", async (t) => {
  const first = await startChild(t, { stopped: [], still: [], before: ["own-1"] });
  await first.a.endEvent({ runId: `run-${first.r.id}`, agent: "builder", success: true, status: "completed" });
  await tick(80);
  assert.match(noticeOf(first.sent)[0]!.message.content, /stopped its test runs: own-1$/);

  const second = await startChild(t, { stopped: ["a-1"], still: ["s-2"], before: ["own-1", "a-1"] });
  await second.a.endEvent({ runId: `run-${second.r.id}`, agent: "builder", success: true, status: "completed" });
  await tick(80);
  assert.match(noticeOf(second.sent)[0]!.message.content, /stopped its test runs: a-1, own-1; still running: s-2$/);
});

test("nothing stopped and nothing before: no notice; a failed stop call is traced with its error and shows no notice", async (t) => {
  const quiet = await startChild(t);
  await quiet.a.endEvent({ runId: `run-${quiet.r.id}`, agent: "builder", success: true, status: "completed" });
  await tick(80);
  assert.equal(noticeOf(quiet.sent).length, 0);
  assert.equal((await traces(quiet.w, "test_runs_stopped")).length, 0);

  const bad = await startChild(t, { stopped: [], still: [], before: [], error: "the stop call did not answer" });
  await bad.a.endEvent({ runId: `run-${bad.r.id}`, agent: "builder", success: false, timedOut: true });
  await tick(80);
  assert.equal(noticeOf(bad.sent).length, 0);
  assert.equal((await traces(bad.w, "test_runs_stopped"))[0]?.error, "the stop call did not answer");
});

test("a second run-end event of the same run stops once", async (t) => {
  const { a, r, f } = await startChild(t, { stopped: ["q-1"], still: [], before: [] });
  const end = { runId: `run-${r.id}`, agent: "builder", success: false, timedOut: true };
  await a.endEvent(end);
  await a.endEvent(end);
  await tick(80);
  assert.equal(f.calls.length, 1);
});

test("a run end after a reload finds its launch through the route entry and stops that launch's tag", async (t) => {
  const sent: Sent = [];
  const f = fakeStopper({ stopped: ["q-7"], still: [], before: [] });
  const w = world(t, { ceremony: { default: "standard" }, sent, testRunStopper: f.stopper });
  const a = await w.adapter("startup");
  const r = await a.agentLaunch("builder", "build: part 1, part 2", { parts: 2 });
  const b = bindingOf(a.inputOf(r.id)) as { launchId: string };
  const reloaded = await w.adapter("reload");
  await reloaded.endEvent({ runId: `run-${r.id}`, agent: "builder", success: false, timedOut: true });
  await tick(80);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.tag, `launch:${b.launchId}`);
  const { since } = f.calls[0]!;
  assert.ok(since !== undefined && Date.now() - since > 23 * 3600 * 1000, "no start time after a reload: the 24 h fallback");
  assert.match(noticeOf(sent)[0]!.message.content, /stopped its test runs: q-7$/);
});

test("session shutdown: quit stops the session's own tag detached; reload, new, resume and fork stop nothing", async (t) => {
  const f = fakeStopper();
  const w = world(t, { testRunStopper: f.stopper });
  const a = await w.adapter("startup");
  const tag = process.env[OWNER_ENV]!;
  assert.match(tag, new RegExp(`^session:${process.pid}:`));
  for (const reason of ["reload", "new", "resume", "fork"]) await a.down(reason);
  assert.deepEqual(f.detached, []);
  await a.down("quit");
  assert.deepEqual(f.detached, [tag]);
  assert.deepEqual(f.calls, []);
});

test("a reload keeps the tag of this process; a tag inherited from another process is replaced", async (t) => {
  const f = fakeStopper();
  const w = world(t, { testRunStopper: f.stopper });
  process.env[OWNER_ENV] = "session:1:inherited";
  await w.adapter("startup");
  const first = process.env[OWNER_ENV]!;
  assert.notEqual(first, "session:1:inherited");
  assert.match(first, new RegExp(`^session:${process.pid}:`));
  await w.adapter("reload");
  assert.equal(process.env[OWNER_ENV], first);
});

test("a child's tag is launch:<its launch id> and a reload without a binding keeps it", async (t) => {
  const saved = process.env[BINDINGS_ENV];
  t.after(() => {
    if (saved === undefined) delete process.env[BINDINGS_ENV];
    else process.env[BINDINGS_ENV] = saved;
  });
  process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "parent-session", role: "builder", launchId: "L-child-1", kind: "first", workspace: "", perms: { mode: "auto", childDeny: true } } });
  await r11Rig(t, {}, { child: true, deps: { testRunStopper: fakeStopper().stopper } });
  assert.equal(process.env[OWNER_ENV], "launch:L-child-1");
  delete process.env[BINDINGS_ENV]; // the child's reload: the binding was consumed
  await r11Rig(t, {}, { child: true, deps: { testRunStopper: fakeStopper().stopper } });
  assert.equal(process.env[OWNER_ENV], "launch:L-child-1");
});
