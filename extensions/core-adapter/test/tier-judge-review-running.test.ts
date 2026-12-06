// Tier judge: a lowering is never a way around a review (review_running while a reviewer run is active, review_failed after its FAIL).
import { test } from "node:test";
import assert from "node:assert/strict";
import { world } from "./_r46world.ts";

type A = Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>;
const call = async (a: A, params: Record<string, unknown>) =>
  (await a.tool("foreman_triage")!.execute("tr", { reason: "test", ...params }, undefined, undefined, a.ctx)) as { details: { decision?: string; tier?: string }; content: { text: string }[]; isError?: boolean };

async function setup(t: Parameters<typeof world>[0]) {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await call(a, { tier: "standard" });
  await a.writeLedger("# x\n\nTier: standard\n\n- [ ] 1. work\n- [ ] V. verify\n");
  assert.equal(await a.launch("builder"), undefined);
  const r = await a.agentLaunch("reviewer", "review the widget");
  assert.equal(r.blocked, null, String(r.blocked));
  return { w, a, id: r.id };
}

test("adapter: a lowering is refused with review_running while a reviewer runs, and works after its PASS", async (t) => {
  const { w, a, id } = await setup(t);
  const no = await call(a, { tier: "trivial", risk: [] });
  assert.equal(no.isError, true);
  assert.match(no.content[0].text, /\[review_running\]/);
  assert.match(no.content[0].text, /Wait for the reviewer's verdict/);
  assert.ok((await w.traceEvents()).some((e) => e.event === "triage" && e.decision === "refused" && e.reason === "review_running"));
  await a.endRun(id, "Overall verdict: PASS");
  const ok = await call(a, { tier: "trivial", risk: [] });
  assert.equal(ok.details.decision, "lowered", ok.content[0].text);
  assert.equal(ok.details.tier, "trivial");
});

test("adapter: a lowering after the reviewer's FAIL landed is refused with review_failed", async (t) => {
  const { a, id } = await setup(t);
  assert.match((await call(a, { tier: "trivial", risk: [] })).content[0].text, /\[review_running\]/);
  await a.endRun(id, "Overall verdict: FAIL");
  const no = await call(a, { tier: "trivial", risk: [] });
  assert.equal(no.isError, true);
  assert.match(no.content[0].text, /\[review_failed\]/);
});

// ---- a FAIL recorded at trivial raises the tier to standard (state-based; closes the same-message and reload windows)
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" }).trim();
const settle = (a: A) => a.fire("agent_before_settle", { outcome: "completed", entries: [] }) as Promise<{ entries?: { content?: string }[] } | undefined>;
async function base(t: Parameters<typeof world>[0]) {
  const w = world(t, { ceremony: { default: "standard" } });
  fs.rmSync(path.join(w.project, ".git"), { recursive: true });
  git(w.project, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(w.project, ".gitignore"), ".workflow/\n");
  fs.writeFileSync(path.join(w.project, "a.txt"), "a\n");
  git(w.project, "add", "-A");
  git(w.project, "commit", "-q", "-m", "seed");
  const a = await w.adapter("startup");
  await call(a, { tier: "standard" });
  await a.writeLedger("# x\n\nTier: standard\n\n- [ ] 1. work\n- [ ] V. verify\n");
  const l = await a.agentLaunch("builder", "build the widget");
  assert.equal(l.blocked, null, String(l.blocked));
  await a.endRunAs(l.id, "builder", "done");
  await new Promise((res) => setTimeout(res, 50));
  return { w, a };
}
const finishText = async (a: A) => {
  await a.writeLedger("# x\n\nTier: trivial\n\n- [x] 1. work\n");
  return JSON.stringify(await settle(a));
};

test("adapter: probe A, reviewer launch and lowering in one assistant message, then FAIL: finish refused at standard", async (t) => {
  const { w, a } = await base(t);
  const id = "cpar";
  const input = { agent: "reviewer", task: "review the widget" };
  await a.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }, { type: "toolCall", id: "tr", name: "foreman_triage", arguments: { tier: "trivial", reason: "x", risk: [] } }] } });
  assert.equal(await a.fire("tool_call", { toolName: "subagent", toolCallId: id, input }), undefined);
  assert.equal((await call(a, { tier: "trivial", risk: [] })).details.tier, "trivial");
  await a.fire("tool_result", { toolName: "subagent", toolCallId: id, input, details: { runId: `run-${id}` }, content: [{ type: "text", text: "started" }], isError: false });
  await a.endRun(id, "Overall verdict: FAIL");
  await new Promise((res) => setTimeout(res, 100));
  assert.ok((await w.traceEvents()).some((e) => e.event === "triage_escalated" && e.reason === "review_failed"));
  assert.match(await finishText(a), /reviewer/);
});

test("adapter: a PASS after the lowering leaves trivial in place", async (t) => {
  const { w, a } = await base(t);
  const r0 = await a.agentLaunch("reviewer", "review the widget");
  await a.endRun(r0.id, "Overall verdict: PASS");
  await new Promise((res) => setTimeout(res, 100));
  assert.equal((await call(a, { tier: "trivial", risk: [] })).details.tier, "trivial");
  assert.ok(!(await w.traceEvents()).some((e) => e.event === "triage_escalated" && e.reason === "review_failed"));
});

test("adapter: a FAIL at standard without any lowering behaves as before (no escalation event)", async (t) => {
  const { w, a } = await base(t);
  const r0 = await a.agentLaunch("reviewer", "review the widget");
  await a.endRun(r0.id, "Overall verdict: FAIL");
  await new Promise((res) => setTimeout(res, 100));
  assert.ok(!(await w.traceEvents()).some((e) => e.event === "triage_escalated"));
});
