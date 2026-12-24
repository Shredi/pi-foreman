// The add-on API through the real adapter: a hook-blocked composite launch leaves no counter behind, prLabel runs the pr_label op, reviewState reads a stored review record, the PR watch's head change reaches the event bus.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { r11Rig } from "./_r11rig.ts";
import { probeSpawner } from "./_probe-memo.ts";
import { ADDON_KEY, HEAD_CHANGED_EVENT, type AddonApi } from "../addon.ts";
import { PRWATCH_ENTRY, PrWatches } from "../prwatch.ts";
import type { WatchRecord, WatchSnapshot } from "../prwatch.ts";
import { storeKey, trackedStateFile } from "../prstore.ts";
import type { Spawner } from "../spawn.ts";

const api = () => (globalThis as unknown as Record<symbol, AddonApi>)[ADDON_KEY];
const composite = { tasks: [{ agent: "builder", task: "a" }, { agent: "builder", task: "b" }] };
type View3 = { get?: (id: string) => { builders: number; pendingLaunches: number; launches: number } | undefined };

test("a composite launch blocked by a hook leaves no builder count, no launch record and no pending launch; an allowed launch does", async (t) => {
  const view: View3 = {};
  const rig = await r11Rig(t, {}, { deps: { sessionView: view } });
  const read = () => view.get!(rig.sessionId)!;
  assert.deepEqual(read(), { builders: 0, pendingLaunches: 0, launches: 0 });
  const off = api().onBeforeLaunch(() => ({ block: "frozen" }));
  for (let i = 0; i < 3; i++) assert.equal((await rig.launch(composite)).res?.block, true);
  assert.deepEqual(read(), { builders: 0, pendingLaunches: 0, launches: 0 }, "nothing recorded by the blocked launches");
  off();
  const ok = await rig.launch({ agent: "builder", task: "go" });
  assert.equal(ok.res?.block, undefined);
  assert.deepEqual(read(), { builders: 1, pendingLaunches: 1, launches: 1 }, "the same counters do move for an allowed launch");
});

/** A spawner that answers the safe-ops script with `answer` and keeps what it was asked. */
function fakeOps(answer: () => Record<string, unknown>) {
  const asked: { op: string; args: Record<string, unknown> }[] = [];
  const base: Spawner = async (_cmd, args, o) => {
    if (!args.some((a) => a.endsWith("safe_ops.py"))) return { code: 1, stdout: "", stderr: "not faked", timedOut: false };
    const req = JSON.parse(o.input ?? "{}") as { op: string; args: Record<string, unknown> };
    asked.push({ op: req.op, args: req.args });
    return { code: 0, stdout: JSON.stringify(answer()) + "\n", stderr: "", timedOut: false };
  };
  return { asked, spawner: probeSpawner(base) };
}

test("prLabel runs the pr_label op with repo, number, label, on and host; a failing op gives ok false with its reason", async (t) => {
  let reply: Record<string, unknown> = { ok: true, changed: true };
  const ops = fakeOps(() => reply);
  const rig = await r11Rig(t, {}, { deps: { spawner: ops.spawner } });
  const input = { sessionId: rig.sessionId, cwd: rig.project, repo: "acme/app", number: 7, label: "ready", on: true, host: "ghe.example.com" };
  assert.deepEqual(await api().prLabel(input), { ok: true });
  const call = ops.asked.filter((a) => a.op === "pr_label");
  assert.equal(call.length, 1);
  assert.deepEqual(call[0].args, { number: 7, repo: "acme/app", host: "ghe.example.com", label: "ready", on: true });
  assert.deepEqual(await api().prLabel({ ...input, host: undefined, on: false }), { ok: true });
  assert.deepEqual(ops.asked.filter((a) => a.op === "pr_label")[1].args, { number: 7, repo: "acme/app", label: "ready", on: false });
  reply = { ok: false, message: "label missing" };
  assert.deepEqual(await api().prLabel(input), { ok: false, reason: "label missing" });
  reply = { ok: false, precondition: "pr_closed", message: "closed" };
  assert.deepEqual(await api().prLabel(input), { ok: false, reason: "pr_closed" });
});

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" }).trim();

test("reviewState gives a copy of the stored review record with head, checkout and risk; changing the copy leaves the state alone", async (t) => {
  const rig = await r11Rig(t, {}, { git: "real" });
  fs.rmSync(path.join(rig.project, ".git"), { recursive: true, force: true });
  git(rig.project, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(rig.project, ".gitignore"), ".workflow/\n");
  git(rig.project, "add", "-A");
  git(rig.project, "commit", "-q", "-m", "seed");
  const head = git(rig.project, "rev-parse", "HEAD");
  assert.equal(await api().reviewState({ sessionId: rig.sessionId, cwd: rig.project }), null, "no review yet");
  await rig.launch({ agent: "builder", task: "go", risk: ["guard"] });
  const input: { agent: string; task: string; risk: string[]; cwd?: string } = { agent: "reviewer", task: "[pre-pr] check it", risk: ["parser"] };
  const l = await rig.launch(input);
  assert.equal(l.res?.block, undefined, String(l.res?.reason));
  assert.ok(input.cwd, "the reviewer was assigned the builder's worktree");
  const cwd = fs.realpathSync.native(input.cwd);
  assert.notEqual(cwd, fs.realpathSync.native(rig.project));
  await rig.started(l.id, input, "run-rv1");
  assert.ok(rig.record("run-rv1", { verdict: "pass" }));
  rig.end({ runId: "run-rv1", agent: "reviewer", status: "completed", success: true, results: [{ agent: "reviewer", success: true, cwd, output: "Overall verdict: PASS" }] });
  let state = null as Awaited<ReturnType<AddonApi["reviewState"]>>;
  for (let i = 0; i < 100 && !state; i++) {
    state = await api().reviewState({ sessionId: rig.sessionId, cwd });
    if (!state) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(state, "the stored review record is read back");
  assert.equal(state.verdict, "pass");
  assert.equal(state.head, head);
  assert.equal(state.checkout, cwd);
  assert.deepEqual(state.risk, ["guard", "parser"]);
  state.risk.push("security");
  state.verdict = "fail";
  const again = await api().reviewState({ sessionId: rig.sessionId, cwd });
  assert.equal(again?.verdict, "pass");
  assert.deepEqual(again?.risk, ["guard", "parser"]);
});

test("the PR watch's head change reaches the event bus as foreman:pr_head_changed with session, repo, number, host, from and to", async (t) => {
  const K = { host: "github.com", repo: "acme/app", n: 7 };
  const snap = (head: string): WatchSnapshot => ({ state: "open", mergeable: "mergeable", head, base: "main", updatedAt: "t0", runs: [] });
  // the stored watch (taken from a PrWatches that armed it) knows head aaa; the tracker's store says bbb
  const persisted: WatchRecord[][] = [];
  const maker = new PrWatches({ storeEntry: async () => ({ kind: "waiting" }), cwd: () => "/work", persist: (x) => void persisted.push(x), send: () => undefined, idle: () => true, trace: () => undefined, intervalMs: () => 600_000, now: () => Date.now(), timers: { set: () => 0, clear: () => undefined } });
  maker.start(K, snap("a".repeat(40)));
  maker.clear();
  const branch: unknown[] = [];
  const rig = await r11Rig(t, {}, { config: { radar: { openPrs: { enabled: true } }, tools: { prGithubHosts: ["github.com"] } }, ctx: { sessionManager: { getSessionId: () => process.env.PI_INTERCOM_SESSION_ID ?? "", getSessionFile: () => undefined, getEntries: () => [], getBranch: () => branch } } });
  branch.push({ type: "custom", customType: PRWATCH_ENTRY, data: { v: 2, piSessionId: process.env.PI_INTERCOM_SESSION_ID, watches: JSON.parse(JSON.stringify(persisted[0])) } });
  const now = Date.now();
  const file = trackedStateFile(rig.agentDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ v: 1, trackedAt: now, prs: { [storeKey(K.repo, K.n, K.host)]: { snap: snap("b".repeat(40)), okAt: now } } }));
  await rig.restart();
  let got: { name: string; data: unknown }[] = [];
  for (let i = 0; i < 100 && got.length === 0; i++) {
    got = rig.emitted.filter((e) => e.name === HEAD_CHANGED_EVENT);
    if (got.length === 0) await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].data, { sessionId: rig.sessionId, repo: "acme/app", number: 7, host: "github.com", from: "a".repeat(40), to: "b".repeat(40) });
});

test("with allowWorkflow on, a workflow call and schedule.create reach the hooks; a block leaves nothing recorded; status is not hooked", async (t) => {
  const view: View3 = {};
  const rig = await r11Rig(t, {}, { config: { safety: { subagents: { allowWorkflow: true } } }, deps: { sessionView: view } });
  const read = () => view.get!(rig.sessionId)!;
  const seen: { workflow?: true; schedule?: string }[] = [];
  api().onBeforeLaunch((i) => { seen.push(i); return { block: "frozen" }; });
  assert.equal((await rig.launch({ workflowScript: "run()" })).res?.block, true);
  assert.equal((await rig.launch({ action: "schedule.create", agent: "builder", task: "x" })).res?.block, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].workflow, true);
  assert.equal(seen[1].schedule, "schedule.create");
  assert.deepEqual(read(), { builders: 0, pendingLaunches: 0, launches: 0 });
  await rig.launch({ action: "status" });
  assert.equal(seen.length, 2, "status is never hooked");
});
