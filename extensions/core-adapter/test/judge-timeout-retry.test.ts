// D287: one retry after a judge timeout (judge call and protected check). D270: a call on another machine may read local files.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Classifier, NO_READS, ProtectedCache, WITHHELD, judgeSystemPrompt } from "../classifier.ts";
import type { ClassifierCtx, JudgeCall, ProtectedCall, ProtectedCheckCtx } from "../classifier.ts";
import { declaredFor } from "../judgedeclared.ts";
import { judgeReadScope } from "../judgereads.ts";
import { DEFAULT_REVIEW_TIMEOUT_MS } from "../review.ts";
import type { ProtectedMatch } from "../protected.ts";

type Reply = string | "hang";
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
const CALL: JudgeCall = { tool: "bash", payload: "bash s.sh", reason: "danger-inline-code: x", kind: "child", role: "builder", cwd: "/w", worktree: "/w", defaultBranch: "main" };
const entry = { id: "P2", kind: "host" as const, glob: "prod-*", note: "production", source: "user" };
const MATCH: ProtectedMatch = { entries: [entry], classes: ["read"], remoteClasses: [], opaque: false, remoteOpaque: false, kinds: ["host"] };
const PCALL: ProtectedCall = { tool: "bash", payload: "ls /srv/data", kind: "child", role: "builder", cwd: "/w", worktree: "/w", branch: "main", remotes: [] };
const PV = JSON.stringify({ verdict: "allow", effect: "read", confidence: "high", entry: null, reason: "lists files" });

function jctx(replies: Reply[], retries?: string[]) {
  const reg = fakeRegistry(replies);
  const c: ClassifierCtx = { registry: reg.registry as never, config, provider: "fake", timeoutMs: 50, ...(retries ? { onRetry: (r: string) => retries.push(r) } : {}) };
  return { c, reg };
}
function pctx(replies: Reply[]) {
  const reg = fakeRegistry(replies);
  const c: ProtectedCheckCtx = { registry: reg.registry as never, config, provider: "fake", timeoutMs: 50, match: MATCH, task: "", denyEntries: [], checkMode: "model", version: 1, away: false };
  return { c, reg };
}

test("the shipped default timeout is 60 s", () => {
  assert.equal(DEFAULT_REVIEW_TIMEOUT_MS, 60_000);
  const cfg = JSON.parse(fs.readFileSync(new URL("../../../config/foreman.defaults.json", import.meta.url), "utf8")) as { gate: { reviewTimeoutMs: number } };
  assert.equal(cfg.gate.reviewTimeoutMs, 60_000);
});

test("judge: a timeout once then an answer gives the answer (two calls, one judge_retry)", async () => {
  const retries: string[] = [];
  const a = jctx(["hang", CLEAR], retries);
  assert.equal((await new Classifier().judge(CALL, a.c)).clear, true);
  assert.equal(a.reg.calls.length, 2);
  assert.deepEqual(retries, ["timeout"]);
});

test("judge: two timeouts give judge:timeout after exactly two calls", async () => {
  const a = jctx(["hang"]);
  const r = await new Classifier().judge(CALL, a.c);
  assert.deepEqual([r.clear, "cause" in r ? r.cause : null, a.reg.calls.length], [false, "timeout", 2]);
});

test("protected check: a timeout once then an answer allows; twice refuses after exactly two calls", async () => {
  const a = pctx(["hang", PV]);
  assert.equal((await new ProtectedCache().check(PCALL, a.c)).accepted, "allow");
  assert.equal(a.reg.calls.length, 2);
  const b = pctx(["hang"]);
  const r = await new ProtectedCache().check(PCALL, b.c);
  assert.deepEqual([r.accepted, r.cause, b.reg.calls.length], ["refuse", "timeout", 2]);
});

test("NO_READS is the withheld labels only; a danger-remote call gets a read scope", () => {
  assert.deepEqual([...NO_READS].sort(), [...WITHHELD].sort());
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-nr-")));
  try {
    const wt = path.join(base, "wt");
    fs.mkdirSync(wt);
    const make = () => judgeReadScope({ cwd: wt, worktree: wt, agentDir: path.join(base, "agent"), home: base, config: {} });
    for (const labels of [["danger-remote"], ["danger-remote-command"], ["danger-inline-code", "danger-remote"]]) assert.ok(declaredFor(labels, false, make, wt).readScope, labels.join());
    assert.equal(declaredFor(["danger-delete-unknown-target"], false, make, wt).readScope, undefined);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("judge prompt: the local-copy sentence for remote and container calls, and reads allowed but never required", () => {
  for (const reads of [false, true]) assert.match(judgeSystemPrompt(reads), /a read shows the local copy, and the file there can differ unless the command mounts that local path/);
  assert.doesNotMatch(judgeSystemPrompt(true), /Do not ask to read local files/);
  assert.match(judgeSystemPrompt(true), /Reads are allowed, never required: when the command is clear, decide without them/);
});
