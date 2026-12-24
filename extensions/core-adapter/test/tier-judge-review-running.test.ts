// Tier judge: a lowering is never a way around a review (review_running while a reviewer run is active, review_failed after its FAIL).
import { test } from "node:test";
import assert from "node:assert/strict";
import { world } from "./_r46world.ts";
import { commitIn, end as hsEnd, launch as hsLaunch, settle as hsSettle, setup as hsSetup, traces, type Rig } from "./_hsrig.ts";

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
  const w = world(t, { git: "real", ceremony: { default: "standard" } });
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

// A high-stakes reviewer FAIL after a same-message lowering to trivial raises the tier (the finish needs a reviewer).
const HS_FAIL = "1. FAIL src/x.ts:1 broken\nOverall verdict: FAIL";
const hsTriage = async (a: Rig, params: Record<string, unknown>) =>
  (await a.tool("foreman_triage")!.execute("tr", { reason: "probe", ...params }, undefined, undefined, a.ctx)) as { details: { decision?: string; tier?: string }; content: { text: string }[]; isError?: boolean };

async function hsBase(t: Parameters<typeof setup>[0]) {
  const { w, a } = await hsSetup(t, { noOwner: true });
  await hsTriage(a, { tier: "standard" });
  await a.writeLedger("# Ledger: x\nTier: standard\n\n- [ ] 1. item\n- [ ] V. verify\n");
  commitIn(w.project, "src/a/x.ts");
  const b = await hsLaunch(a, "builder", "build the widget");
  assert.equal(b.blocked, null, String(b.blocked));
  await hsEnd(a, b, "builder", "done");
  await hsEnd(a, await hsLaunch(a, "reviewer", "[pre-pr] review the branch"), "reviewer", "Overall verdict: PASS");
  return { w, a };
}

test("high-stakes control: a high-stakes FAIL at standard holds the finish", async (t) => {
  const { a } = await hsBase(t);
  const s = await hsLaunch(a, "reviewer", "[high-stakes] review the whole change");
  assert.equal(s.blocked, null, String(s.blocked));
  await hsEnd(a, s, "reviewer", HS_FAIL);
  await a.writeLedger("# Ledger: x\nTier: standard\n\n- [x] 1. item\n- [x] V. verify\n");
  const text = await hsSettle(a);
  assert.notEqual(text, "", "the finish is refused after the high-stakes FAIL");
});

test("high-stakes: high-stakes launch and lowering in one message, then FAIL: the finish must still be refused", async (t) => {
  const { w, a } = await hsBase(t);
  const id = "hspar";
  const task = "[high-stakes] review the whole change";
  const input = { agent: "reviewer", task };
  await a.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }, { type: "toolCall", id: "tr", name: "foreman_triage", arguments: { tier: "trivial", reason: "x", risk: [] } }] } });
  const blocked = (await a.fire("tool_call", { toolName: "subagent", toolCallId: id, input })) as { block?: boolean; reason?: string } | undefined;
  assert.equal(blocked?.block, undefined, String(blocked?.reason));
  const low = await hsTriage(a, { tier: "trivial", risk: [] });
  assert.equal(low.details.decision, "lowered", "the window exists (as in the builder's own probe A)");
  await a.fire("tool_result", { toolName: "subagent", toolCallId: id, input, details: { runId: `run-${id}` }, content: [{ type: "text", text: "started" }], isError: false });
  await hsEnd(a, { id, task }, "reviewer", HS_FAIL);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok((await traces(w, "triage_escalated")).some((e) => e.reason === "review_failed" && e.from === "trivial" && e.to === "standard"));
  await a.writeLedger("# Ledger: x\nTier: trivial\n\n- [x] 1. item\n");
  const text = await hsSettle(a);
  assert.notEqual(text, "", "I1: the finish is refused after the high-stakes FAIL");
});
