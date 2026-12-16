// Addendum 1 of D287: one retry per judge call (and per protected check) in total, shared by a timeout and an invalid verdict.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Classifier, ProtectedCache } from "../classifier.ts";
import type { ClassifierCtx, JudgeCall, ProtectedCall, ProtectedCheckCtx } from "../classifier.ts";
import { judgeReadScope } from "../judgereads.ts";
import type { JudgeReadScope } from "../judgereads.ts";
import type { ProtectedMatch } from "../protected.ts";

type Reply = string;
function fakeRegistry(replies: Reply[]) {
  const calls: string[] = [];
  const registry = {
    find: () => ({ id: "m" }),
    complete: async (_m: never, c: { messages: { content: string }[] }) => {
      calls.push(c.messages[0].content);
      const r = replies[Math.min(calls.length - 1, replies.length - 1)];
      if (r === "hang") return new Promise<never>(() => undefined);
      return { content: [{ type: "text", text: r }], stopReason: "stop", usage: { input: 1, output: 1 } };
    },
  };
  return { registry, calls };
}
const config = { providers: { fake: { roles: { review: { model: "fake/m" } } } } };
const CLEAR = JSON.stringify({ verdict: "clear", reason: "ok" });
const READ = JSON.stringify({ verdict: "read", paths: ["s.sh"], reason: "look" });
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-retry-shared-")));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const wt = path.join(base, "wt");
fs.mkdirSync(wt);
fs.writeFileSync(path.join(wt, "s.sh"), "echo hi\n");
const scope = judgeReadScope({ cwd: wt, worktree: wt, agentDir: path.join(base, "agent"), home: base, config: {} }) as JudgeReadScope;
const CALL: JudgeCall = { tool: "bash", payload: "bash s.sh", reason: "danger-inline-code: x", kind: "child", role: "builder", cwd: wt, worktree: wt, defaultBranch: "main", readScope: scope };
const entry = { id: "P2", kind: "host" as const, glob: "prod-*", note: "production", source: "user" };
const MATCH: ProtectedMatch = { entries: [entry], classes: ["read"], remoteClasses: [], opaque: false, remoteOpaque: false, kinds: ["host"] };
const PCALL: ProtectedCall = { tool: "bash", payload: "ls /srv/data", kind: "child", role: "builder", cwd: "/w", worktree: "/w", branch: "main", remotes: [] };
const PV = JSON.stringify({ verdict: "allow", effect: "read", confidence: "high", entry: null, reason: "lists files" });

function jctx(replies: Reply[], retries: string[] = []) {
  const reg = fakeRegistry(replies);
  const c: ClassifierCtx = { registry: reg.registry as never, config, provider: "fake", timeoutMs: 50, onRetry: (r: string) => retries.push(r) };
  return { c, reg };
}
function pctx(replies: Reply[], retries: string[] = []) {
  const reg = fakeRegistry(replies);
  const c: ProtectedCheckCtx = { registry: reg.registry as never, config, provider: "fake", timeoutMs: 50, match: MATCH, task: "", denyEntries: [], checkMode: "model", version: 1, away: false, onRetry: (r: string) => retries.push(r) };
  return { c, reg };
}
const cause = (r: object): unknown => ("cause" in r ? r.cause : null);

test("judge: invalid JSON, then a valid answer on the retry: the gate uses it (two calls, judge_retry invalid_verdict)", async () => {
  const retries: string[] = [];
  const a = jctx(["not json", CLEAR], retries);
  assert.equal((await new Classifier().judge(CALL, a.c)).clear, true);
  assert.equal(a.reg.calls.length, 2);
  assert.deepEqual(retries, ["invalid_verdict"]);
});

test("protected check: invalid JSON, then a valid answer on the retry: the gate uses it", async () => {
  const retries: string[] = [];
  const a = pctx(["not json", PV], retries);
  assert.equal((await new ProtectedCache().check(PCALL, a.c)).accepted, "allow");
  assert.equal(a.reg.calls.length, 2);
  assert.deepEqual(retries, ["invalid_verdict"]);
});

test("judge: a timeout, then an invalid verdict: asks the owner after two calls, cause invalid_verdict, reason says the retry was used", async () => {
  const retries: string[] = [];
  const a = jctx(["hang", "not json", CLEAR], retries);
  const r = await new Classifier().judge(CALL, a.c);
  assert.deepEqual([r.clear, cause(r), a.reg.calls.length], [false, "invalid_verdict", 2]);
  assert.match(r.reason, /one retry of this call was already used/);
  assert.deepEqual(retries, ["timeout"]);
});

test("judge: an invalid verdict, then a timeout: refused after two calls, cause timeout", async () => {
  const a = jctx(["not json", "hang", CLEAR]);
  const r = await new Classifier().judge(CALL, a.c);
  assert.deepEqual([r.clear, cause(r), a.reg.calls.length], [false, "timeout", 2]);
  assert.match(r.reason, /one retry of this call was already used/);
});

test("protected check: a timeout, then an invalid verdict: refused after two calls", async () => {
  const a = pctx(["hang", "not json", PV]);
  const r = await new ProtectedCache().check(PCALL, a.c);
  assert.deepEqual([r.accepted, r.cause, a.reg.calls.length], ["refuse", "invalid_verdict", 2]);
  assert.match(r.reason, /one retry of this call was already used/);
});

test("protected check: an invalid verdict, then a timeout: refused after two calls", async () => {
  const a = pctx(["not json", "hang", PV]);
  const r = await new ProtectedCache().check(PCALL, a.c);
  assert.deepEqual([r.accepted, r.cause, a.reg.calls.length], ["refuse", "timeout", 2]);
});

test("judge: an invalid verdict in round 1 (retried, then read), an invalid verdict in round 2: asks the owner, no third retry", async () => {
  const retries: string[] = [];
  const a = jctx(["not json", READ, "still not json", CLEAR], retries);
  const r = await new Classifier().judge(CALL, a.c);
  assert.deepEqual([r.clear, cause(r), a.reg.calls.length], [false, "invalid_verdict", 3]);
  assert.match(r.reason, /one retry of this call was already used/);
  assert.deepEqual(retries, ["invalid_verdict"]);
});

test("judge: an invalid verdict in round 1 (retried), a timeout in round 2: refused at once", async () => {
  const a = jctx(["not json", READ, "hang", CLEAR]);
  const r = await new Classifier().judge(CALL, a.c);
  assert.deepEqual([r.clear, cause(r), a.reg.calls.length], [false, "timeout", 3]);
});
