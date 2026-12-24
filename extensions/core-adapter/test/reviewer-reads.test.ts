import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { wholeChangeFileCount } from "../diffscan.ts";
import { BINDING_NS } from "../usage.ts";
import { end, git, launch, setup, type Rig } from "./_hsrig.ts";

function files(dir: string, count: number, prefix = "change") {
  for (let i = 0; i < count; i++) fs.writeFileSync(path.join(dir, `${prefix}-${i}.txt`), "content\n");
}

async function reads(a: Rig, task: string, extra?: Record<string, unknown>, expected?: number) {
  const r = await launch(a, "reviewer", task, extra);
  assert.equal(r.blocked, null);
  const binding = (r.input.extensionBindings as Record<string, { reads?: number }>)[BINDING_NS];
  assert.equal(binding.reads, expected);
  return r;
}

test("pre-pr scales on tracked and untracked paths, excluding .workflow", async (t) => {
  const { w, a } = await setup(t);
  files(w.project, 15);
  git(w.project, "add", "-A");
  git(w.project, "commit", "-qm", "tracked change");
  files(w.project, 3, "untracked");
  files(path.join(w.project, ".workflow"), 4);
  git(w.project, "add", "-f", ".workflow/change-0.txt");
  await reads(a, "Review the changes", { occasion: "pre-pr" }, 60);
});

test("high-stakes scales against its review base", async (t) => {
  const { w, a } = await setup(t);
  files(w.project, 18);
  await end(a, await launch(a, "reviewer", "[pre-pr] Review the changes"), "reviewer", "Overall verdict: PASS", w.project);
  await reads(a, "[high-stakes] Review the changes", {}, 60);
});

test("pre-pr uses the merge-base on a clean committed branch after reload", async (t) => {
  const { w, a } = await setup(t);
  files(w.project, 18);
  git(w.project, "add", "-A");
  git(w.project, "commit", "-qm", "whole change");
  await a.down();
  await reads(await w.adapter("reload"), "[pre-pr] Review the changes", {}, 60);
});

test("whole-change counts supersede declared size; item reviews keep the old rules", async (t) => {
  const { w, a } = await setup(t);
  files(w.project, 5);
  const size = { files: Array.from({ length: 10 }, (_, i) => `declared/${i}.txt`) };
  await reads(a, "Review the changes", {});
  await reads(a, "Review the changes", { size }, 44);
  await reads(a, "[pre-pr] Review the changes", { size }, 34);
});

test("explicit reads wins and the configured maximum caps an automatic whole-change allowance", async (t) => {
  const { w, a } = await setup(t, { ceremony: { childReads: { reviewer: { deny: 25, warn: 10, perFile: 5, max: 45 } } } });
  files(w.project, 10);
  await reads(a, "[pre-pr] Review the changes", { reads: 35 }, 35);
  await reads(a, "[pre-pr] Review the changes", { reads: 100 }, 45);
  await reads(a, "[pre-pr] Review the changes", {}, 45);
});

test("automatic whole-change reads use configured deny, warn and perFile in the receipt and binding", async (t) => {
  const { w, a } = await setup(t, { ceremony: { childReads: { reviewer: { deny: 25, warn: 10, perFile: 5, max: 45 } } } });
  files(w.project, 5);
  const id = "review-with-read-receipt";
  const input: Record<string, unknown> = { agent: "reviewer", task: "[pre-pr] Review the changes" };
  await a.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } });
  const call = { toolName: "subagent", toolCallId: id, input };
  const blocked = await a.fire("tool_call", call);
  assert.ok(!(blocked as { block?: boolean } | undefined)?.block, JSON.stringify(blocked));
  const binding = (input.extensionBindings as Record<string, { reads?: number }>)[BINDING_NS];
  assert.equal(binding.reads, 35);
  const result = await a.fire("tool_result", { ...call, details: { runId: `run-${id}` }, content: [{ type: "text", text: "started" }], isError: false }) as { content?: { text?: string }[] } | undefined;
  assert.match(result?.content?.map((row) => row.text).join("\n") ?? "", /reads: 35 \(warn at 20\)/);
});

test("a failed Git path listing does not scale from the other listing alone", async (t) => {
  const { w } = await setup(t);
  files(w.project, 5);
  assert.equal(await wholeChangeFileCount(w.project, "unresolvable-base"), undefined);
});

test("no review base keeps the base limit even with declared size and changed paths", async (t) => {
  const { w, a } = await setup(t, { cfg: { safety: { ops: { baseBranch: "missing" } } } });
  files(w.project, 10);
  await reads(a, "[pre-pr] Review the changes", { size: { files: ["a", "b", "c", "d"] } });
});
