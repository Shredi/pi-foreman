import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import type { HsRun } from "../highstakes.ts";
import type { ReviewRecord } from "../reviews.ts";
import { readConsumed, VERDICT_FILE } from "../verdict.ts";
import { build, commitIn, git, launch, persisted, settle, setup, type Rig, type World } from "./_hsrig.ts";
import { bindingOf, PASS_SPEC, writeSpec } from "./_verdict-rig.ts";

const latest = (w: World) => w.ceremonyEntries().at(-1)?.data as { reviews?: ReviewRecord[]; highStakes?: { runs?: HsRun[] } } | undefined;
const resume = (a: Rig, id: string) => launch(a, "reviewer", "Continue", { action: "resume", id });
const result = (runId: string, cwd: string, success: boolean, envelope = {}, child = {}) => ({
  runId, agent: "reviewer", success, state: success ? "complete" : "failed", ...envelope,
  results: [{ agent: "reviewer", cwd, success, status: success ? "completed" : "failed", ...child }],
});

for (const [occasion, task] of [["item", "Review item 1"], ["pre-PR", "[pre-pr] Review"], ["high-stakes", "[high-stakes] Review"]] as const) {
  for (const reload of [false, true]) {
    test(`${occasion}: failed run${reload ? " after reload" : ""}, resume without a new verdict gives no credit`, async (t) => {
      const { w, a } = await setup(t, { ceremony: { reviewPerRevision: false } });
      const hs = occasion === "high-stakes";
      if (hs) await build(a, {}, w.project);
      const first = await launch(a, "reviewer", task);
      assert.equal(first.blocked, null);
      const old = `run-${first.id}`;
      assert.ok(writeSpec(first.input, PASS_SPEC));
      if (reload) await a.down("reload");
      const b = reload ? await w.adapter("reload") : a;
      b.endEvent(result(old, w.project, false));
      if (hs) await persisted(w, (s) => s?.incomplete?.runId === old);
      else commitIn(w.project, "new-head.txt");
      const head = git(w.project, "rev-parse", "HEAD");
      const resumed = await resume(b, old);
      assert.equal(resumed.blocked, null);
      const next = `run-${resumed.id}`;
      b.endEvent(result(next, w.project, true));
      if (hs) {
        await persisted(w, (s) => s?.runs?.length === 1 || s?.incomplete?.runId === next);
        assert.equal(latest(w)?.highStakes?.runs?.length, 0, `no high-stakes slot spent at ${head}`);
      } else {
        await settle(b); // waits for any queued review credit to be persisted
        assert.deepEqual(latest(w)?.reviews?.filter((r) => r.run === old || r.run === next) ?? [], [], `no credit at ${head}`);
      }
    });
  }
}

for (const [label, reload, envelope, child] of [
  ["timeout", false, { timedOut: true }, { timedOut: true }],
  ["stop", true, { state: "stopped", stopped: true }, { status: "stopped", stopped: true }],
  ["provider abort", true, { state: "aborted" }, { error: "Provider aborted" }],
] as const) {
  test(`${label} retires the record at run end and readConsumed cannot recover it after reload`, async (t) => {
    const { w, a } = await setup(t);
    const first = await launch(a, "reviewer", "Review item 1");
    assert.equal(first.blocked, null);
    const old = `run-${first.id}`;
    const binding = bindingOf(first.input);
    assert.ok(binding?.verdictDir);
    assert.ok(writeSpec(first.input, PASS_SPEC));
    if (reload) await a.down("reload");
    const b = reload ? await w.adapter("reload") : a;
    b.endEvent(result(old, w.project, false, envelope, child));
    assert.equal(fs.existsSync(path.join(binding.verdictDir, VERDICT_FILE)), false, "not live before any resume");
    await b.down("reload");
    await w.adapter("reload");
    assert.equal(readConsumed(binding.verdictDir, old, binding.launchId, []), null, "not recoverable as that run's verdict");
  });
}

test("resume after reload retires a live record whose run-end event never arrived", async (t) => {
  const { w, a } = await setup(t, { ceremony: { reviewPerRevision: false } });
  const first = await launch(a, "reviewer", "Review item 1");
  assert.equal(first.blocked, null);
  const old = `run-${first.id}`;
  const binding = bindingOf(first.input);
  assert.ok(binding?.verdictDir);
  assert.ok(writeSpec(first.input, PASS_SPEC));
  await a.down("reload");
  const b = await w.adapter("reload");
  commitIn(w.project, "new-head.txt");
  const resumed = await resume(b, old);
  assert.equal(resumed.blocked, null);
  assert.equal(fs.existsSync(path.join(binding.verdictDir, VERDICT_FILE)), false, "the resumed child still owes a verdict");
  assert.equal(readConsumed(binding.verdictDir, old, binding.launchId, []), null);
  const next = `run-${resumed.id}`;
  b.endEvent(result(next, w.project, true));
  await settle(b);
  assert.deepEqual(latest(w)?.reviews?.filter((r) => r.run === old || r.run === next) ?? [], []);
});

test("a refused resume attempt does not retire the verdict of a review still running", async (t) => {
  const { w, a } = await setup(t);
  const first = await launch(a, "reviewer", "Review item 1");
  assert.equal(first.blocked, null);
  const old = `run-${first.id}`;
  assert.ok(writeSpec(first.input, PASS_SPEC));
  // The tool itself refuses to revive a live child; simulate that result after Pi's hook.
  const call = { toolName: "subagent", toolCallId: "live-resume", input: { action: "resume", id: old, message: "Continue" } };
  await a.fire("tool_call", call);
  await a.fire("tool_result", { ...call, isError: true, details: {}, content: [{ type: "text", text: "Still running" }] });
  a.endEvent(result(old, w.project, true));
  await settle(a);
  assert.equal(latest(w)?.reviews?.find((r) => r.run === old)?.verdict, "pass");
});

for (const late of [false, true]) test(`a fresh verdict from a resumed pre-PR review counts only for the resume's head${late ? " with a late original end event" : ""}`, async (t) => {
  const { w, a, seed } = await setup(t, { ceremony: { reviewPerRevision: false } });
  const first = await launch(a, "reviewer", "[pre-pr] Review");
  assert.equal(first.blocked, null);
  const old = `run-${first.id}`;
  assert.ok(writeSpec(first.input, PASS_SPEC));
  await a.down("reload");
  const b = await w.adapter("reload");
  if (!late) b.endEvent(result(old, w.project, false));
  commitIn(w.project, "new-head.txt");
  const head = git(w.project, "rev-parse", "HEAD");
  assert.notEqual(head, seed);
  const resumed = await resume(b, old);
  assert.equal(resumed.blocked, null);
  const next = `run-${resumed.id}`;
  assert.ok(writeSpec(first.input, PASS_SPEC), "the resumed child writes to the original binding");
  if (late) b.endEvent(result(old, w.project, false));
  b.endEvent(result(next, w.project, true));
  await settle(b);
  assert.deepEqual(latest(w)?.reviews?.map(({ run, verdict, head, occasion }) => ({ run, verdict, head, occasion })), [
    { run: next, verdict: "pass", head, occasion: "pre-pr" },
  ]);
});
