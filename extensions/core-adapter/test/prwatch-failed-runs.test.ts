// The watch keeps the failed workflow run ids of its head for the judge's session facts (prwatch.ts failedRuns): set per tick of an open
// snapshot before settle, replaced each tick, bound to the head, gone when the watch ends or a fresh watcher starts (a reload).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checksOf, latestWatches, PRWATCH_ENTRY, PrWatches, settledOf } from "../prwatch.ts";
import { addTracked, readStoreEntry, trackedStateFile } from "../prstore.ts";
import { pollPrs } from "../prs-cli.ts";
import { reviewGitFacts } from "../gate.ts";
import { ownsBlockText } from "../classifier.ts";
import { sessionOwns } from "../sessionowns.ts";
import { resolvePython } from "../python.ts";
import { defaultSpawner } from "../spawn.ts";
import type { MergedConfig } from "../config.ts";
import type { TestContext } from "node:test";
import type { Run, StoreRead, Timers, WatchSnapshot } from "../prwatch.ts";
import type { PrKey } from "../prhost.ts";

const K: PrKey = { host: "github.com", repo: "acme/app", n: 7 };
const A = "a".repeat(40);
const B = "b".repeat(40);
const flush = () => new Promise((r) => setImmediate(r));
const run = (id: string, bucket: Run["bucket"], runId?: string): Run => ({ id, name: `c${id}`, bucket, url: `https://h.invalid/${id}`, ...(runId ? { workflowRunId: runId } : {}) });
const snap = (runs: Run[], o: Partial<WatchSnapshot> = {}): WatchSnapshot => ({ state: "open", mergeable: "mergeable", head: A, base: "main", updatedAt: "t1", runs, comments: [], ...o });

function rig() {
  const fns: (() => void)[] = [];
  const timers: Timers = { set: (fn) => (fns.push(fn), fns.length), clear: () => {} };
  const h = { read: { kind: "entry", snap: snap([run("1", "pending")]), okAt: 1000 } as StoreRead, n: 0 };
  const watches = new PrWatches({
    storeEntry: () => h.read,
    githubHosts: () => ({ hosts: ["github.com"] }),
    persist: () => {},
    cwd: () => "/work",
    send: () => {},
    idle: () => true,
    trace: () => {},
    intervalMs: () => 60_000,
    settleMs: () => 0,
    now: () => 0,
    timers,
  });
  const tick = async () => {
    fns.shift()?.();
    await flush();
    await flush();
  };
  const set = (s: WatchSnapshot, kind: "entry" = "entry") => {
    h.n += 1000;
    h.read = { kind, snap: { ...s, updatedAt: `t${h.n}` }, okAt: 1000 + h.n };
  };
  watches.start(K, snap([run("1", "pending")]), null, false, true, undefined, false);
  return { watches, tick, set, h };
}

test("failed workflow run ids: deduplicated, only failed with an id, replaced per tick", async () => {
  const r = rig();
  assert.deepEqual(r.watches.failedRuns(K, A), [], "no tick yet");
  r.set(snap([run("1", "failed", "900"), run("2", "failed", "900"), run("3", "failed"), run("4", "passed", "901"), run("5", "failed", "902")]));
  await r.tick();
  assert.deepEqual(r.watches.failedRuns(K, A), ["900", "902"]);
  r.set(snap([run("1", "failed", "903")]));
  await r.tick();
  assert.deepEqual(r.watches.failedRuns(K, A), ["903"], "replaced, not merged");
});

test("failed workflow run ids: at most 8", async () => {
  const r = rig();
  r.set(snap(Array.from({ length: 12 }, (_, i) => run(String(i), "failed", String(100 + i)))));
  await r.tick();
  assert.equal(r.watches.failedRuns(K, A).length, 8);
});

test("failed workflow run ids: a different head gives none", async () => {
  const r = rig();
  r.set(snap([run("1", "failed", "900")]));
  await r.tick();
  assert.deepEqual(r.watches.failedRuns(K, B), []);
  assert.deepEqual(r.watches.failedRuns(K, ""), []);
});

test("failed workflow run ids: a non-entry read leaves the map as it was; a merged snapshot ends the watch and clears it", async () => {
  const r = rig();
  r.set(snap([run("1", "failed", "900")]));
  await r.tick();
  r.h.read = { kind: "down" };
  await r.tick();
  assert.deepEqual(r.watches.failedRuns(K, A), ["900"]);
  r.set(snap([run("1", "failed", "900")], { state: "merged" }));
  await r.tick();
  assert.deepEqual(r.watches.failedRuns(K, A), [], "ended watch is gone");
  assert.equal(r.watches.records().length, 0);
});

test("failed workflow run ids: a fresh watcher (reload) knows none until its first tick", async () => {
  const r = rig();
  r.set(snap([run("1", "failed", "900")]));
  await r.tick();
  const fresh = rig();
  assert.deepEqual(fresh.watches.failedRuns(K, A), []);
});

const PKG = fileURLToPath(new URL("../../../", import.meta.url));
const TOPIC = "topic";
const PENDING = { ...run("1", "pending", "900"), headBranch: TOPIC };
const HOST_BATCH = `
import json, sys
from unittest.mock import patch
sys.path.insert(0, 'scripts')
import pr_ops
from safe_ops import handle
request, data, reject = json.load(sys.stdin)
def fake(argv, root, subst):
    with open(argv[argv.index('--input') + 1], encoding='utf-8') as f:
        query = json.load(f)['query']
    if reject and 'branch { name }' in query:
        return 1, json.dumps({'errors': [{'type': 'undefinedField', 'message': "Field 'branch' doesn't exist on type 'CheckSuite'"}]}), ''
    return 0, json.dumps(data), ''
with patch.object(pr_ops, 'run_host', fake):
    print(json.dumps(handle(request)))
`;

function ownCiRig(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pf-own-ci-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const cwd = path.join(base, "repo");
  const agentDir = path.join(base, "agent");
  fs.mkdirSync(cwd);
  fs.mkdirSync(agentDir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", TOPIC);
  git("-c", "user.name=Tests", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial", "--allow-empty");
  git("remote", "add", "origin", `https://${K.host}/${K.repo}.git`);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const facts = reviewGitFacts(cwd);
  const ownSnap = (runs: Run[] = [PENDING]) => snap(runs, { head: facts.head! });
  let now = 1000;
  const write = (runs: Run[], { key = K, head = facts.head, headRefName = TOPIC, headRepo = K.repo, state = "open", off = false } = {}) => {
    const file = trackedStateFile(agentDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const k = key.host === "github.com" ? `${key.repo}#${key.n}` : `${key.host}/${key.repo}#${key.n}`;
    fs.writeFileSync(file, JSON.stringify({ v: 1, trackedAt: ++now, off, prs: { [k]: { okAt: now, snap: { ...ownSnap(runs), head, state }, meta: { headRefName, headRepo } } } }));
  };
  const notices: string[] = [];
  const reruns: string[][] = [];
  function fresh() {
    const fns: (() => void)[] = [];
    const watches = new PrWatches({ storeEntry: (key) => readStoreEntry(agentDir, key, now, true, { hosts: ["github.com", "other.example"] }), githubHosts: () => ({ hosts: ["github.com", "other.example"] }), cwd: () => cwd, child: () => true, rerunOn: () => true, rerun: async (_key, _cwd, _head, ids) => { reruns.push(ids); return { kind: "ran", result: { rerun: ids } }; }, send: (msg) => void notices.push(msg.content), idle: () => true, trace: () => {}, intervalMs: () => 60_000, now: () => now, timers: { set: (f) => (fns.push(f), fns.length), clear: () => {} } });
    const block = async (gitFacts = facts, protectedBranches: string[] = []) => ownsBlockText({ owns: await sessionOwns({ piSessionId: "s", foremanSession: "s", intercomId: "s", cwd, agentDir, env: {}, watches: watches.records(), failedRuns: (key, head) => watches.failedRuns(key, head), cancellableRuns: () => watches.cancellableRuns(cwd, gitFacts, protectedBranches) }) });
    return { watches, block, tick: async () => { fns.shift()?.(); await flush(); } };
  }
  return { agentDir, facts, ownSnap, write, fresh, notices, reruns, advance: (ms: number) => { now += ms; }, now: () => now };
}

function cancellableIds(body: string): string[] {
  const lines = body.split("\n");
  const heading = lines.indexOf("cancellable runs:");
  const ids: string[] = [];
  if (heading >= 0) {
    for (let i = heading + 1; lines[i]?.startsWith("- "); i++) ids.push(lines[i].slice(2));
  }
  return ids;
}

test("W3 cancellation fails closed on attribution, branch, checkout, store and tracker conditions", async (t) => {
  const x = ownCiRig(t);
  const otherHost = { ...K, host: "other.example" };
  const otherRepo = { ...K, repo: "acme/other" };
  for (const [name, opt] of Object.entries({
    created: { expected: true },
    byNumber: { named: true },
    otherBranch: { headRefName: "other" },
    fork: { headRepo: "other/app" },
    otherHost: { key: otherHost },
    otherRepo: { key: otherRepo, headRepo: otherRepo.repo },
    oldHead: { head: B },
    finished: { runs: [{ ...PENDING, bucket: "passed" as const }] },
    sameCommitTwoBranches: { runs: [PENDING, { ...PENDING, id: "2", workflowRunId: "901", headBranch: "other" }], expected: true },
    runWithoutBranch: { runs: [run("1", "pending", "900")] },
    idMissing: { runs: [{ ...PENDING, workflowRunId: undefined }] },
    oldMetaNoBranch: { headRefName: "" },
    oldMetaNoHeadRepo: { headRepo: "" },
    trackerOff: { off: true },
    noDefaultBranch: { overrides: { defaultBranch: null } },
    defaultBranch: { overrides: { defaultBranch: TOPIC } },
    protectedPattern: { protectedBranches: ["top*"] },
  }) as [string, { expected?: boolean; named?: boolean; runs?: Run[]; overrides?: Partial<typeof x.facts>; protectedBranches?: string[] } & NonNullable<Parameters<typeof x.write>[1]>][]) {
    await t.test(name, async () => {
      const a = x.fresh();
      x.write(opt.runs ?? [PENDING], opt);
      a.watches.start(opt.key ?? K, x.ownSnap(), null, false, !opt.named, undefined, false, opt.named);
      await a.tick();
      const body = await a.block({ ...x.facts, ...opt.overrides }, opt.protectedBranches);
      if (opt.expected) assert.deepEqual(cancellableIds(body), ["900"]);
      else assert.doesNotMatch(body, /cancellable runs/);
    });
  }
});

test("unwatch and re-arm a created PR: the merge is remembered but pending runs never return", async (t) => {
  const x = ownCiRig(t);
  const a = x.fresh();
  x.write([PENDING]);
  a.watches.start(K, x.ownSnap(), null, false, true);
  await a.tick();
  assert.deepEqual(cancellableIds(await a.block()), ["900"]);
  assert.equal(a.watches.unwatch(K.n), 1);
  a.watches.start(K, x.ownSnap(), null, false, false, undefined, false, true);
  await a.tick();
  assert.equal(a.watches.records()[0].created, undefined);
  assert.doesNotMatch(await a.block(), /cancellable runs/);
  x.write([], { state: "merged" });
  await a.tick();
  assert.deepEqual(a.watches.mergedCreatedPrs(), [K]);
  assert.equal(a.watches.mergedOwn(K.n), true);
  assert.doesNotMatch(await a.block(), /cancellable runs/);
});

test("W3 cancellation is in-memory: reload, resume of same session, fork, new conversation and tracker down", async (t) => {
  const x = ownCiRig(t);
  x.write([PENDING]);
  const a = x.fresh();
  a.watches.start(K, x.ownSnap(), null, false, true);
  await a.tick();
  assert.deepEqual(cancellableIds(await a.block()), ["900"]);
  const records = a.watches.records();
  const entries = [{ type: "custom", customType: PRWATCH_ENTRY, data: { v: 2, piSessionId: "s", watches: records } }];
  const reload = x.fresh();
  assert.doesNotMatch(await reload.block(), /cancellable runs/);
  reload.watches.restore(latestWatches(entries, "s"));
  assert.doesNotMatch(await reload.block(), /cancellable runs/, "resume has no run facts before the first tick");
  await flush();
  assert.deepEqual(cancellableIds(await reload.block()), ["900"], "same session resume reads current tracker facts");
  const fork = x.fresh();
  fork.watches.restore(latestWatches(entries, "fork"));
  await flush();
  assert.doesNotMatch(await fork.block(), /cancellable runs/);
  const next = x.fresh();
  next.watches.restore(latestWatches([], "new"));
  assert.doesNotMatch(await next.block(), /cancellable runs/);
  x.advance(600_001);
  assert.doesNotMatch(await a.block(), /cancellable runs/, "an expired tracker contributes nothing even before the next tick");
  await a.tick();
  assert.doesNotMatch(await a.block(), /cancellable runs/);
});

test("W3 host batch through Python, poll store and tick: same-branch pending id only; branch rejection keeps CI and rerun facts", async (t) => {
  const x = ownCiRig(t);
  const py = await resolvePython({ configPath: null, envPath: process.env.PI_FOREMAN_PYTHON, platform: process.platform, spawner: defaultSpawner });
  assert.ok(py.ok, "Python >= 3.13 is needed for the real batch path");
  const ck = (name: string, branch: string, id: number, status = "IN_PROGRESS") => ({ __typename: "CheckRun", databaseId: id, name, status, conclusion: status === "COMPLETED" ? "CANCELLED" : null, checkSuite: { app: { slug: "github-actions" }, workflowRun: { databaseId: id, event: "push" }, branch: { name: branch } } });
  const roll = (nodes: unknown[]) => ({ nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }] });
  const response = (nodes: unknown[], required: string[]) => ({ data: { r0: { pullRequest: { number: K.n, state: "OPEN", mergeable: "MERGEABLE", headRefName: TOPIC, headRefOid: x.facts.head, headRepository: { nameWithOwner: K.repo }, baseRefName: "main", baseRef: { branchProtectionRule: { requiredStatusCheckContexts: required }, rules: { nodes: [] } }, updatedAt: "t1", commits: roll(nodes) }, merged: { nodes: [{ baseRefName: "main", mergedAt: "2026-01-02T00:00:00Z", commits: roll([{ ...ck("required later", "main", 111), startedAt: "2026-01-01T22:00:00Z" }]) }] } } } });
  const a = x.fresh();
  const poll = async (nodes: (Omit<ReturnType<typeof ck>, "checkSuite"> & { checkSuite?: ReturnType<typeof ck>["checkSuite"]; detailsUrl?: string })[], reject = false, required: string[] = []) => {
    await addTracked(x.agentDir, K.repo, K.n);
    const batch = response(nodes.map((nd) => reject && nd.checkSuite ? { ...nd, checkSuite: { ...nd.checkSuite, branch: undefined } } : nd), required);
    const result = await pollPrs({ agentDir: x.agentDir, pkgRoot: PKG, now: x.now, resolve: async () => py, loadConfig: async () => ({ config: {}, warnings: [], errors: [], safetyFallback: false, roles: {}, source: "cli" }) as MergedConfig, runOp: () => async (op, args) => {
      if (op === "pr_comments") return { kind: "ran", result: { comments: [] } };
      assert.equal(op, "pr_batch");
      const out = JSON.parse(execFileSync(py.info.executable, ["-c", HOST_BATCH], { cwd: PKG, encoding: "utf8", input: JSON.stringify([{ op, args, cwd: x.agentDir, config: { prHost: "gh" } }, batch, reject]) }));
      assert.equal(out.ok, true, JSON.stringify(out));
      return { kind: "ran", result: out };
    }, refresh: async () => "refreshed" });
    assert.equal(result.error, undefined);
    const stored = readStoreEntry(x.agentDir, K, x.now(), true);
    assert.equal(stored.kind, "entry");
    return stored.snap;
  };
  const stored = await poll([ck("own", TOPIC, 900), ck("foreign", "other", 901)]);
  assert.equal(stored.runs.find((r) => r.workflowRunId === "900")?.headBranch, TOPIC);
  assert.equal(settledOf(stored.runs, stored.required).settled, false);
  a.watches.start(K, stored, null, false, true);
  await a.tick();
  assert.deepEqual(cancellableIds(await a.block()), ["900"]);
  // The rejection must not drop the baseline veto even when every reported check has passed.
  const passed = { ...ck("test", TOPIC, 902), status: "COMPLETED", conclusion: "SUCCESS" };
  x.advance(600_001);
  const rejected = await poll([passed], true);
  await a.tick();
  assert.equal(rejected.runs.find((r) => r.workflowRunId === "902")?.expected, true);
  assert.deepEqual(rejected.expect?.missing, ["required later"]);
  assert.equal(checksOf(a.watches.records()[0].state, rejected, x.now(), 0), "running");
  assert.doesNotMatch(await a.block(), /cancellable runs/);
  x.advance(600_001);
  await poll([passed, ck("failed", TOPIC, 903, "COMPLETED")], true);
  await a.tick();
  assert.deepEqual(a.watches.failedRuns(K, x.facts.head!), ["903"]);
  assert.deepEqual(x.reruns, [["903"]]);

  // 41 required passes plus a pending check fit without its branch; do not make a green PR out of them.
  x.advance(600_001);
  const passes = Array.from({ length: 41 }, (_, i) => ({ ...passed, name: `required-${String(i).padStart(2, "0")}`, checkSuite: undefined, databaseId: 100 + i, detailsUrl: "y".repeat(216) }));
  const required = passes.map((r) => r.name);
  const full = await poll([...passes, { ...ck("pending", `topic/${"x".repeat(190)}`, 904), detailsUrl: "x".repeat(120) }], false, required);
  await a.tick();
  assert.equal(full.runs.length, 42);
  assert.deepEqual(full.required, required);
  assert.equal(full.runs.find((r) => r.bucket === "pending")?.workflowRunId, "904");
  assert.equal(full.runs.find((r) => r.bucket === "pending")?.headBranch, undefined);
  assert.equal(checksOf(a.watches.records()[0].state, full, x.now(), 0), "running");
  assert.doesNotMatch(x.notices.join("\n"), /ready to merge|checks passed/);
  assert.doesNotMatch(await a.block(), /cancellable runs/);
});
