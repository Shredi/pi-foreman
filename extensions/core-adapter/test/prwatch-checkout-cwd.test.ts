// D93: a PR watch runs its git/gh ops in the checkout the PR came from (pr_create's cwd), not in the session's cwd; an old record without it keeps loading.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { registerPrPack } from "../gitpack.ts";
import type { PrPackSession } from "../gitpack.ts";
import { PrWatches, latestWatches, PRWATCH_ENTRY } from "../prwatch.ts";
import type { StoreRead, Timers, WatchRecord, WatchSnapshot } from "../prwatch.ts";
import type { PrKey } from "../prhost.ts";
import type { SafeOpOutcome } from "../safeops.ts";
import type { Spawner } from "../spawn.ts";
import { trackedTmp } from "./_tmpbase.ts";

const K: PrKey = { host: "github.com", repo: "acme/app", n: 5 };
const A = "a".repeat(40);
const git = (cwd: string, ...a: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" });
const flush = () => new Promise((r) => setImmediate(r));
const snap = (o: Partial<WatchSnapshot> = {}): WatchSnapshot => ({ state: "open", mergeable: "mergeable", head: A, base: "main", updatedAt: "t1", runs: [{ id: "1", name: "ci", bucket: "passed", url: "u" }], comments: [], draft: true, mergeState: "draft", ...o });

/** A repository with a linked worktree, and a directory that is no repository at all. */
function layout() {
  const root = trackedTmp("prwatch-cwd-");
  const main = path.join(root, "main");
  const wt = path.join(root, "wt");
  const outside = path.join(root, "outside");
  fs.mkdirSync(main);
  fs.mkdirSync(outside);
  git(main, "init", "-q", "-b", "main");
  git(main, "commit", "-q", "--allow-empty", "-m", "i");
  git(main, "worktree", "add", "-q", "-b", "feature", wt);
  return { main, wt, outside };
}

test("pr_create from a linked worktree with the session cwd outside any repo: the watch stores the worktree, and the undraft runs there with no not_a_git_repo", async () => {
  const { wt, outside } = layout();
  const fns: (() => void)[] = [];
  const timers: Timers = { set: (fn) => (fns.push(fn), fns.length), clear: () => {} };
  const h = { read: { kind: "entry", snap: snap(), okAt: 1000 } as StoreRead };
  const draftCwds: string[] = [];
  const stored: WatchRecord[][] = [];
  const watches = new PrWatches({
    storeEntry: () => h.read,
    githubHosts: () => ({ hosts: ["github.com"] }),
    reviewFacts: () => "ok",
    draftFlow: () => true,
    draft: async (_k, cwd): Promise<SafeOpOutcome> => {
      draftCwds.push(cwd);
      try {
        git(cwd, "rev-parse", "--show-toplevel");
      } catch {
        return { kind: "refused", decision: "not_a_git_repo", error: "not_a_git_repo" } as unknown as SafeOpOutcome;
      }
      return { kind: "ran", result: { ok: true } };
    },
    readyLabel: () => "",
    persist: (w) => void stored.push(w),
    cwd: () => outside, // the session's cwd: no repository
    child: () => false,
    send: () => undefined,
    idle: () => true,
    trace: () => undefined,
    intervalMs: () => 60_000,
    settleMs: () => 0,
    now: () => 0,
    timers,
  });
  const spawner: Spawner = async (_c, _a, i) => {
    const op = JSON.parse(i.input ?? "{}").op as string;
    if (op === "pr_create") return { code: 0, stdout: JSON.stringify({ ok: true, action: "pr_create", number: 5, url: "https://github.com/acme/app/pull/5" }) + "\n", stderr: "", timedOut: false };
    throw new Error(`unexpected op ${op}`);
  };
  const session: PrPackSession = { python: "/py", isChild: false, packOn: true, config: {}, gateOn: false, reviewed: async () => [], draftFlow: () => true, watches, trace: () => undefined, tracker: { hostAllowed: async () => true, repoFor: async () => ({ host: "github.com", repo: "acme/app" }) }, track: async () => "added" as const };
  const tools = new Map<string, { execute: (...a: unknown[]) => Promise<unknown> }>();
  registerPrPack({ registerTool: (t: { name: string }) => void tools.set(t.name, t as never) } as never, { isChild: false, session: async () => session, script: "/s.py", spawner, env: () => ({}), pushRefusal: async () => null, preflight: async () => undefined } as never);
  await tools.get("pr_create")!.execute("id", { title: "t", body: "b", cwd: wt }, undefined, undefined, { cwd: outside });
  assert.equal(stored.at(-1)?.[0]?.cwd, wt, "the record keeps the checkout the PR was created from");
  // the tracker's answer: the PR is a draft whose checks passed; the owned watch takes it out of draft
  h.read = { kind: "entry", snap: snap({ updatedAt: "t2" }), okAt: 2000 };
  fns.shift()?.();
  await flush();
  await flush();
  assert.ok(draftCwds.length > 0, "the watch tried the undraft");
  assert.ok(draftCwds.every((c) => c === wt), `draft ran in ${draftCwds.join(",")}`);
});

test("start and startPending store the given checkout; without one the session cwd stays the fallback; an old record keeps its cwd", () => {
  const mk = () => new PrWatches({ storeEntry: () => ({ kind: "none" }) as never, send: () => undefined, idle: () => true, trace: () => undefined, intervalMs: () => 60_000, now: () => 0, timers: { set: () => 1, clear: () => {} }, cwd: () => "/session", persist: () => undefined });
  const w = mk();
  w.start(K, snap(), null, false, false, undefined, false, false, "/checkout");
  w.startPending({ ...K, n: 6 }, undefined, undefined, false, false, undefined, false, false, "/checkout2");
  w.startPending({ ...K, n: 7 });
  const rec = (n: number) => (w as unknown as { records(): WatchRecord[] }).records().find((r) => r.key.n === n)!.cwd;
  assert.deepEqual([rec(5), rec(6), rec(7)], ["/checkout", "/checkout2", "/session"]);
  const old = { type: "custom", customType: PRWATCH_ENTRY, data: { v: 2, piSessionId: "s1", watches: [{ key: K, cwd: "/old", startedAt: 1, state: (w as unknown as { records(): WatchRecord[] }).records()[0].state }] } };
  const r = latestWatches([old], "s1");
  assert.equal(r.status === "ok" && r.watches[0].cwd, "/old");
});
