import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { storeKey, trackedStateFile } from "../prstore.ts";
import { PR_MESSAGE_TYPE, PrWatches, realTimers, TRACKER_DOWN, type StoreRead, type WatchSnapshot } from "../prwatch.ts";
import { PRE_PR_SUITES_LINE_CI, PRE_PR_SUITES_LINE_LOCAL } from "../verdict.ts";
import { lightSpawner } from "./_light-spawner.ts";
import { world } from "./_r46world.ts";

const CONFIG = { tools: { pr: true, prGithubHosts: ["github.com"] }, radar: { openPrs: { enabled: true } } };
const PR = { host: "github.com", repo: "acme/app", number: 7 };
const LEDGER = "# Ledger: x\nTier: standard\n\n- [ ] 1. first\n- [ ] V. fresh-eyes verification passed\n";
const snap: WatchSnapshot = { state: "open", mergeable: "mergeable", head: "a".repeat(40), base: "main", updatedAt: "t1", runs: [] };
type Rig = Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>;
type ToolResult = { content: { text: string }[]; details: { decision: string } };

async function suitesLine(a: Rig) {
  await a.writeLedger(LEDGER);
  const pre = await a.reviewLaunch("[pre-pr] review the diff");
  assert.equal(pre.blocked, null, String(pre.blocked));
  const lines = pre.task.match(/^\[pi-foreman pre-pr suites\].*/gm);
  assert.equal(lines?.length, 1, pre.task);
  return lines[0];
}

async function watch(a: Rig, number = PR.number) {
  const r = await a.tool("pr_watch")!.execute(`watch-${number}`, { ...PR, number }, undefined, undefined, a.ctx) as ToolResult;
  assert.equal(r.details.decision, "watching", r.content[0].text);
  return r.content[0].text;
}

function setup(t: TestContext) {
  const sent: { message: { customType: string; content: string }; options: unknown }[] = [];
  const w = world(t, { ceremony: { default: "standard" }, config: CONFIG, sent });
  const ticks = new Set<() => void>();
  t.mock.method(realTimers, "set", (fn: () => void) => (ticks.add(fn), fn));
  t.mock.method(realTimers, "clear", (fn: () => void) => { ticks.delete(fn); });
  const poll = async () => {
    assert.ok(ticks.size > 0);
    for (const f of [...ticks]) {
      ticks.delete(f);
      f();
    }
    await new Promise((resolve) => setImmediate(resolve));
  };
  const notices = () => sent.filter(({ message }) => message.customType === PR_MESSAGE_TYPE && message.content.includes(TRACKER_DOWN)).length;
  const store = (kind: "entry" | "waiting" | "down", number: number) => {
    const now = Date.now();
    const prs = kind === "entry" ? { [storeKey(PR.repo, number, PR.host)]: { snap, okAt: now } } : {};
    const file = trackedStateFile(path.join(path.dirname(w.project), "agent"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ v: 1, trackedAt: now, off: kind === "down", prs }));
  };
  return { w, poll, notices, store };
}

test("pr_watch reports tracker down: immediate pre-pr uses full local; polls still send one outage notice", async (t) => {
  const { w, poll, notices } = setup(t);
  const a = await w.adapter("startup");
  assert.match(await watch(a), /no PR tracker running/);
  assert.equal(notices(), 0, "arming does not send a separate structured notice");
  const immediate = await suitesLine(a);
  assert.match(await watch(a, 8), /no PR tracker running/);
  await poll();
  assert.equal(notices(), 1, "the first poll sends one notice across watches");
  await poll();
  assert.equal(notices(), 1, "the next poll does not repeat the notice");
  assert.equal(immediate, PRE_PR_SUITES_LINE_LOCAL);
});

for (const kind of ["waiting", "entry"] as const) test(`pr_watch sees ${kind} after an outage: immediate pre-pr is CI-first`, async (t) => {
  const { w, poll, notices, store } = setup(t);
  const a = await w.adapter("startup");
  await watch(a);
  await poll();
  assert.equal(notices(), 1);
  store(kind, 8);
  assert.doesNotMatch(await watch(a, 8), /no PR tracker running/);
  const immediate = await suitesLine(a);
  store("down", 8);
  await poll();
  assert.deepEqual({ immediate, notices: notices() }, { immediate: PRE_PR_SUITES_LINE_CI, notices: 2 });
});

test("a poll records tracker recovery before waiting for head coverage", async () => {
  const key = { host: PR.host, repo: PR.repo, n: PR.number };
  const ticks: (() => void)[] = [];
  let read: StoreRead = { kind: "down" };
  let finishCover!: () => void;
  const covering = new Promise<void>((resolve) => { finishCover = resolve; });
  let inCover = false;
  const watches = new PrWatches({
    storeEntry: () => read, reviewedHeads: () => [], cover: () => { inCover = true; return covering; },
    send: () => {}, trace: () => {}, idle: () => true, now: () => 0, intervalMs: () => 60_000,
    timers: { set: (f) => ticks.push(f), clear: () => {} },
  });
  const poll = async () => {
    const fire = ticks.shift();
    assert.ok(fire);
    fire();
    await new Promise((resolve) => setImmediate(resolve));
  };
  watches.startPending(key);
  await poll();
  assert.equal(watches.trackerIsDown(), true);
  read = { kind: "entry", snap, okAt: 0 };
  await poll();
  try {
    assert.equal(inCover, true);
    assert.equal(watches.trackerIsDown(), false);
  } finally {
    finishCover();
  }
});

test("reload reads the tracker for a restored watch before pre-pr", async (t) => {
  const { w, notices } = setup(t);
  const a = await w.adapter("startup");
  await watch(a);
  await a.down("reload");
  const reloaded = await w.adapter("reload");
  assert.equal(await suitesLine(reloaded), PRE_PR_SUITES_LINE_LOCAL);
  assert.equal(notices(), 1, "the restore poll announces the outage");
});

test("pr_create arms with the tracker down: immediate pre-pr uses full local", async (t) => {
  const spawn = lightSpawner();
  const w = world(t, {
    ceremony: { default: "standard", reviewBeforePr: false }, config: CONFIG,
    spawner: async (command, args, opts) => {
      if (!args.some((arg) => arg.endsWith("safe_ops.py"))) return spawn(command, args, opts);
      assert.equal(JSON.parse(opts.input ?? "{}").op, "pr_create");
      return { code: 0, stdout: JSON.stringify({ ok: true, action: "pr_create", number: PR.number, url: `https://${PR.host}/${PR.repo}/pull/${PR.number}` }), stderr: "", timedOut: false };
    },
  });
  const a = await w.adapter("startup");
  const r = await a.tool("pr_create")!.execute("create", { title: "Change", body: "Summary" }, undefined, undefined, a.ctx) as ToolResult;
  assert.equal(r.details.decision, "ran", r.content[0].text);
  assert.match(r.content[0].text, /pr_watch: armed .*no PR tracker running/);
  assert.equal(await suitesLine(a), PRE_PR_SUITES_LINE_LOCAL);
});
