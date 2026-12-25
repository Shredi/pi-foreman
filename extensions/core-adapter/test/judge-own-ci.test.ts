import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Classifier, judgeSystemPrompt } from "../classifier.ts";
import type { JudgeCall } from "../classifier.ts";
import { judgeReadScope, MAX_READ_ROUNDS } from "../judgereads.ts";
import { r11Rig } from "./_r11rig.ts";

function checkRules(system: string): void {
  const owner = system.split("\n").find((line) => line.startsWith("owner only"))!;
  const start = owner.slice(owner.indexOf("gh workflow run"), owner.indexOf("gh run cancel"));
  for (const word of ["ref", "current branch", "default", "protected", "read", "in this check", "reusable workflow", "local action", "deploy", "release", "publish", "package upload", "production environment"]) assert.ok(start.includes(word), word);
  assert.match(owner, /gh run cancel[^;]*exactly one[^;]*cancellable runs[^;]*SESSION OWNS/);
  for (const text of ["session's worktree", "-R", "--repo", "GH_REPO", "GH_HOST", "other cwd", "outbound"]) assert.ok(owner.includes(text), text);
  assert.match(owner, /both exceptions[^;]*session's worktree[^;]*-R[^;]*--repo[^;]*GH_REPO[^;]*GH_HOST[^;]*other cwd/);
}

for (const sentences of [false, true]) {
  test(`start and cancel have branch, evidence and repository limits only with reads (sentences=${sentences})`, () => {
    checkRules(judgeSystemPrompt(true, sentences));
    const plain = judgeSystemPrompt(false, sentences);
    assert.match(plain, /starting a new run \(gh workflow run, a dispatch\), a release and a publish stay outbound/);
    assert.doesNotMatch(plain, /cancellable runs|gh run cancel/);
  });

  test(`the final decision can use only files already shown; helpers get no CI exceptions (sentences=${sentences})`, async (t) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "judge-own-ci-"));
    t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
    const readScope = judgeReadScope({ cwd, worktree: cwd, agentDir: path.join(cwd, "agent"), config: {} })!;
    const config = { providers: { fake: { roles: { review: { model: "fake/m" } } } } };
    const allow = sentences ? [{ id: "A1", text: "Allowed", hash: "12345678" }] : undefined;
    for (const kind of ["owner", "child"] as const) {
      const systems: string[] = [];
      const registry = { find: () => ({ id: "m" }), complete: async (_m: unknown, req: { systemPrompt: string }) => {
        const answer = systems.length < MAX_READ_ROUNDS ? { verdict: "read", reason: "need evidence", paths: [`missing${systems.length}`] } : { verdict: "owner", class: "outbound", reason: "missing evidence" };
        systems.push(req.systemPrompt);
        return { content: [{ type: "text", text: JSON.stringify(answer) }], stopReason: "stop" };
      } };
      const call: JudgeCall = { tool: "bash", payload: "gh workflow run test.yml --ref topic", reason: "danger-unclassified: unknown", kind, role: kind === "child" ? "builder" : "foreman", cwd, worktree: cwd, defaultBranch: "main", readScope, allow };
      const result = await new Classifier().judge(call, { config, registry: registry as never, provider: "fake", timeoutMs: 200 });
      assert.equal(result.clear, false);
      assert.equal(systems.length, MAX_READ_ROUNDS + 1);
      const final = systems.at(-1)!;
      assert.doesNotMatch(final, /"verdict":"read"/);
      assert.match(final, /unread portions of evidence remain unseen/);
      if (kind === "owner") { checkRules(systems[0]); checkRules(final); }
      else for (const system of systems) assert.doesNotMatch(system, /cancellable runs|gh run cancel/);
    }
  });
}

test("the live gate advertises own CI only with reads, not for a helper or inherited repository override", async (t) => {
  const env = ["GH_REPO", "GH_HOST"] as const;
  const restore = env.map((k) => process.env[k]);
  t.after(() => env.forEach((k, i) => { if (restore[i] === undefined) delete process.env[k]; else process.env[k] = restore[i]; }));
  for (const [name, child, reads, override] of [["owner", false, true], ["without reads", false, false], ["helper", true, true], ["repository override", false, true, "GH_REPO"], ["host override", false, true, "GH_HOST"]] as const) {
    await t.test(name, async (sub) => {
      for (const k of env) delete process.env[k];
      if (override) process.env[override] = "elsewhere.example";
      const systems: string[] = [];
      const registry = { find: () => ({ id: "m" }), getProviderAuthStatus: () => ({ configured: false }), complete: async (_m: unknown, req: { systemPrompt: string }) => {
        systems.push(req.systemPrompt);
        return { content: [{ type: "text", text: '{"verdict":"owner","class":"outbound","reason":"no workflow was read"}' }], stopReason: "stop" };
      } };
      const r = await r11Rig(sub, {}, { child, ctx: { hasUI: false, modelRegistry: registry }, config: { gate: { judgeReads: reads }, providers: { fake: { review: { model: "m" }, roles: { builder: { model: "fake/b" }, reviewer: { model: "fake/r" }, explorer: { model: "fake/e" } } } }, presence: { enabled: false } } });
      await r.call("bash", { command: "gh workflow run ci.yml --ref topic" });
      assert.equal(systems.length, 1);
      if (child || !reads || override) assert.doesNotMatch(systems[0], /gh run cancel/);
      else checkRules(systems[0]);
      assert.equal(systems[0].includes('"verdict":"read"'), reads, "only the exceptions are hidden for helpers and overrides");
    });
  }
});

test("a cached clear from own CI is not reused when reads are disabled or the GitHub target is overridden", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "judge-own-ci-cache-"));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  const readScope = judgeReadScope({ cwd, worktree: cwd, agentDir: path.join(cwd, "agent"), config: {} })!;
  const config = { providers: { fake: { roles: { review: { model: "fake/m" } } } } };
  const call: JudgeCall = { tool: "bash", payload: "gh run cancel 900", reason: "danger-unclassified: unknown", kind: "owner", role: "foreman", cwd, worktree: cwd, defaultBranch: "main", readScope, owns: { prs: [], children: [], terminals: [], worktrees: [], tests: [], cancellableRuns: ["900"] } };
  let calls = 0;
  const registry = { find: () => ({ id: "m" }), complete: async (_m: unknown, req: { systemPrompt: string }) => {
    calls++;
    const answer = req.systemPrompt.includes("cancellable runs") ? { reason: "listed", verdict: "clear" } : { reason: "not proven", verdict: "owner", class: "outbound" };
    return { content: [{ type: "text", text: JSON.stringify(answer) }], stopReason: "stop" };
  } };
  const ctx = { config, registry: registry as never, provider: "fake", timeoutMs: 200 };
  const judge = new Classifier();
  assert.equal((await judge.judge(call, ctx)).clear, true);
  assert.equal((await judge.judge({ ...call, readScope: undefined }, ctx)).clear, false);
  assert.equal((await judge.judge({ ...call, ownCi: false }, ctx)).clear, false);
  assert.equal(calls, 3);
});

test("W3 permissions and gate inventory record only the narrow CI exceptions", () => {
  const doc = (name: string) => fs.readFileSync(new URL(`../../../docs/${name}.md`, import.meta.url), "utf8");
  assert.match(doc("permissions"), /`gh workflow run`[^\n]*`gh run cancel`[^\n]*cancellable runs/);
  assert.match(doc("gates"), /^\| `judge:model`[^\n]*`gh workflow run`[^\n]*`gh run cancel`/m);
});
