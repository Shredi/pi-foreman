import assert from "node:assert/strict";
import { test } from "node:test";
import { REPEAT_REFUSAL_ERROR } from "../launchwait.ts";
import { writeWork } from "../worktool.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";
import { bindingOf } from "./_verdict-rig.ts";

type Rig = Awaited<ReturnType<typeof r11Rig>>;
const setup = (t: Parameters<typeof r11Rig>[0]) => r11Rig(t, { default: "standard" }, { ...reviewAllowOpts(), config: { providers: { fake: { roles: {
  builder: { model: "fake/builder", strong: { model: "fake/strong", thinking: "high" } },
  explorer: { model: "fake/explorer" }, reviewer: { model: "fake/reviewer" },
} } } } });

async function run(a: Rig, runId: string, input: Record<string, unknown>, summary: string, extra?: Record<string, unknown>) {
  const hasParts = input.parts !== undefined;
  const { id, res } = await a.launch(input);
  assert.equal(res, undefined);
  await a.started(id, input, runId);
  if (hasParts) {
    const b = bindingOf(input) as { workDir: string; launchId: string } | null;
    assert.ok(b?.workDir);
    writeWork(b.workDir, b.launchId, { parts: [{ n: 1, status: "done" }, { n: 2, status: "not-done" }] });
  }
  a.end({ runId, agent: input.agent, success: !extra, status: extra ? "failed" : "completed", summary, ...extra });
}

test("stuck is traced for both normal and strong builder run IDs, without tracing a clean run", async (t) => {
  const a = await setup(t);
  await run(a, "normal", { agent: "builder", task: "ordinary change" }, "STATUS: stuck");
  await run(a, "strong", { agent: "builder", task: "larger change", risk: ["guard"] }, "STATUS: stuck");
  await run(a, "clean", { agent: "builder", task: "ordinary change" }, "finished");
  assert.deepEqual(a.events("launch_sizing").map((r) => r.model), ["fake/builder", "fake/strong:high", "fake/builder"]);
  assert.deepEqual(a.events("role_result").map((r) => [r.runId, r.cause]), [["normal", "stuck"], ["strong", "stuck"], ["clean", undefined]]);
  assert.ok(!Object.hasOwn(a.events("role_result")[2], "cause"));
});

test("role_result traces open parts and all climb causes for builders only, except stopped policy or repeat-refusal runs", async (t) => {
  const a = await setup(t);
  await run(a, "parts", { agent: "builder", task: "two parts", parts: 2 }, "finished");
  await run(a, "context", { agent: "builder", task: "ordinary change" }, "RUNG_UP: context");
  await run(a, "turns", { agent: "builder", task: "ordinary change" }, "RUNG_UP: turns");
  await run(a, "checks", { agent: "builder", task: "ordinary change" }, "own checks failed");
  await run(a, "policy", { agent: "builder", task: "ordinary change" }, "STATUS: stuck", { error: "Usage Policy refusal" });
  await run(a, "repeat", { agent: "builder", task: "ordinary change" }, "STATUS: stuck", { error: REPEAT_REFUSAL_ERROR });
  await run(a, "explorer", { agent: "explorer", task: "look around" }, "STATUS: stuck");
  assert.deepEqual(a.events("parts_not_done").map((r) => [r.runId, r.open]), [["parts", "2"]]);
  assert.equal(a.events("child_policy_block")[0]?.runId, "policy");
  assert.equal(a.events("child_repeat_refusal")[0]?.runId, "repeat");
  assert.deepEqual(a.events("role_result").map((r) => [r.runId, r.cause]), [
    ["parts", "stuck"], ["context", "context"], ["turns", "turns"], ["checks", "checks_failed"],
    ["policy", undefined], ["repeat", undefined], ["explorer", undefined],
  ]);
});
