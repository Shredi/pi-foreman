import { test } from "node:test";
import assert from "node:assert/strict";
import { applyLaunchModels, applyLaunchTimeouts, mappedLaunchModel, splitLevel } from "../launchmodel.ts";

import { LadderState } from "../ladder.ts";
import { choose, listed, plan } from "./_listlaunch.ts";

const ROLES = {
  explorer: { model: "p1/small", thinking: "low" },
  builder: { model: "p1/mid", thinking: "medium" },
  reviewer: { model: "p1/big", thinking: null },
};

test("no foreman model: the mapped model and thinking are set", () => {
  const input: Record<string, unknown> = { agent: "explorer", task: "t" };
  applyLaunchModels(input, ROLES, "high", undefined);
  assert.equal(input.model, "p1/small:low");
});

test("a rung's configured thinking wins over the foreman's level (no thinking escalation)", () => {
  const input: Record<string, unknown> = { agent: "explorer", task: "t", model: ":medium" };
  applyLaunchModels(input, ROLES, "high", undefined);
  assert.equal(input.model, "p1/small:low");
  assert.equal(mappedLaunchModel("explorer", ROLES, "high", undefined, "p1/small:high"), "p1/small:low");
  assert.equal(mappedLaunchModel("reviewer", ROLES, "high", undefined, ":medium"), "p1/big:medium");
});

test("childMaxThinking caps every child level, strong entries included; unset caps nothing", () => {
  const roles = { builder: listed("p1/mid:max", "p1/big:xhigh"), reviewer: { model: "p1/big:max" } };
  assert.equal(mappedLaunchModel("builder", roles, "max", "high"), "p1/mid:high");
  const heavy: Record<string, unknown> = { agent: "builder" };
  plan(heavy, roles, new LadderState(), { tier: "heavy", maxThinking: "max", childMaxThinking: "high" });
  assert.equal(heavy.model, "p1/big:high");
  assert.equal(mappedLaunchModel("reviewer", ROLES, "max", "medium", ":max"), "p1/big:medium");
  assert.equal(mappedLaunchModel("builder", roles, "max", undefined), "p1/mid:max");
});

test("foreman level above maxThinking is clamped on a reviewer without mapped thinking", () => {
  assert.equal(mappedLaunchModel("reviewer", ROLES, "high", undefined, ":max"), "p1/big:high");
  assert.equal(mappedLaunchModel("reviewer", ROLES, undefined, undefined, ":xhigh"), "p1/big:xhigh");
});

test("an explicit listed level is capped at maxThinking", () => {
  const roles = { explorer: listed("p1/small:low", "p1/small:xhigh") };
  for (const maxThinking of ["high", undefined]) {
    const input = { agent: "explorer", model: "p1/small:xhigh" };
    plan(input, roles, new LadderState(), { maxThinking });
    assert.equal(input.model, `p1/small:${maxThinking ?? "xhigh"}`);
  }
});

test("a differing unlisted foreman model is refused, not silently replaced", () => {
  const input = { agent: "builder", task: "t", model: "p2/other:low" };
  const out = choose(input, ROLES, new LadderState());
  assert.ok("code" in out && out.code === "model_off_list");
  assert.equal(input.model, "p2/other:low");
});

test("an unmapped child list refuses single, tasks and chain picks without writing any unchecked model", () => {
  const roles = { ...ROLES, builder: { model: "p1/stale", entries: [] } };
  const caller = { agent: "builder", task: "Build", model: "p1/unlisted", reason: "Try it.", risk: ["parser"] };
  const { risk: _risk, ...stripped } = caller;
  for (const [input, expected] of [
    [structuredClone(caller), stripped],
    [{ tasks: [{ agent: "explorer" }, structuredClone(caller)] }, { tasks: [{ agent: "explorer" }, stripped] }],
    [{ chain: [{ parallel: [structuredClone(caller)] }] }, { chain: [{ parallel: [stripped] }] }],
    [{ agent: "builder" }, { agent: "builder" }],
  ]) {
    const out = choose(input, roles, new LadderState());
    assert.ok("text" in out);
    assert.equal(out.code, "model_off_list");
    assert.match(out.text, /role 'builder' has no model for provider 'p' and no fallback/);
    assert.deepEqual(input, expected); // Sizing still strips risk; no launch model is written.
  }
});

test("tasks and chain entries each get their role's model; top-level model is dropped", () => {
  const input: Record<string, unknown> = {
    model: "p2/x",
    tasks: [{ agent: "explorer", task: "a" }, { agent: "builder", task: "b" }],
  };
  applyLaunchModels(input, ROLES, "high", undefined);
  assert.deepEqual(input, { tasks: [{ agent: "explorer", task: "a", model: "p1/small:low" }, { agent: "builder", task: "b", model: "p1/mid:medium" }] });

  const chain: Record<string, unknown> = { chain: [{ agent: "explorer" }, { parallel: [{ agent: "reviewer", task: "x" }, { agent: "builder", task: "y" }] }] };
  applyLaunchModels(chain, ROLES, "high", undefined);
  assert.deepEqual(chain, {
    chain: [{ agent: "explorer", model: "p1/small:low" }, { parallel: [{ agent: "reviewer", task: "x", model: "p1/big" }, { agent: "builder", task: "y", model: "p1/mid:medium" }] }],
  });
});

test("thinking null gives no suffix; management calls are untouched", () => {
  assert.equal(mappedLaunchModel("reviewer", ROLES, "high", undefined), "p1/big");
  const mgmt: Record<string, unknown> = { action: "status", id: "r1", model: "p9/z" };
  applyLaunchModels(mgmt, ROLES, "high", undefined);
  assert.equal(mgmt.model, "p9/z");
});

const STRONG = { ...ROLES, builder: listed("p1/mid:medium", "p1/big:high") };

test("the builder proposes its strong entry on heavy and FAIL; the explorer is not affected by builder tier", () => {
  for (const [agent, opts, expected] of [
    ["builder", { tier: "standard" }, "p1/mid:medium"],
    ["builder", { tier: "heavy" }, "p1/big:high"],
    ["builder", { reviewFailed: true }, "p1/big:high"],
    ["explorer", { tier: "heavy" }, "p1/small:low"],
  ] as const) {
    const input: Record<string, unknown> = { agent };
    plan(input, STRONG, new LadderState(), opts);
    assert.equal(input.model, expected);
  }
  const weak = { agent: "builder", model: "p1/mid:medium", reason: "One line." };
  plan(weak, STRONG, new LadderState(), { tier: "heavy" });
  assert.equal(weak.model, "p1/mid:medium");
});

test("an unlisted model on a heavy tier is refused, not silently promoted", () => {
  const input = { agent: "builder", task: "t", model: "p2/other" };
  const out = choose(input, STRONG, new LadderState(), { tier: "heavy" });
  assert.ok("code" in out && out.code === "model_off_list");
  assert.equal(input.model, "p2/other");
});

test("timeouts: the role limit is written, a lower foreman value kept, a higher one kept up to the 120-minute cap", () => {
  const cfg = { explorer: { timeoutMinutes: 20 }, builder: { timeoutMinutes: 60 }, reviewer: { timeoutMinutes: 30 } };
  const single: Record<string, unknown> = { agent: "builder", task: "t" };
  applyLaunchTimeouts(single, cfg);
  assert.equal(single.timeoutMs, 3_600_000);
  const lower: Record<string, unknown> = { agent: "explorer", task: "t", timeoutMs: 60_000 };
  applyLaunchTimeouts(lower, cfg);
  assert.equal(lower.timeoutMs, 60_000);
  const higher: Record<string, unknown> = { agent: "explorer", task: "t", maxRuntimeMs: 9_999_999 };
  applyLaunchTimeouts(higher, cfg);
  assert.deepEqual(higher, { agent: "explorer", task: "t", timeoutMs: 7_200_000 });
  const tasks: Record<string, unknown> = { tasks: [{ agent: "explorer", task: "a" }, { agent: "reviewer", task: "b" }] };
  applyLaunchTimeouts(tasks, cfg);
  assert.equal(tasks.timeoutMs, 1_800_000);
  const chain: Record<string, unknown> = { chain: [{ agent: "builder" }, { parallel: [{ agent: "explorer", task: "x" }, { agent: "reviewer", task: "y" }] }] };
  applyLaunchTimeouts(chain, cfg);
  assert.equal(chain.timeoutMs, 5_400_000);
  const mgmt: Record<string, unknown> = { action: "status", id: "r1" };
  applyLaunchTimeouts(mgmt, cfg);
  assert.equal(mgmt.timeoutMs, undefined);
});

test("timeouts: a foreman value on a call without a role limit is clamped to the largest role limit", () => {
  const cfg = { explorer: { timeoutMinutes: 20 }, builder: { timeoutMinutes: 60 }, overlay: {} };
  const noAgent: Record<string, unknown> = { chain: [{ agent: "builder", task: "x" }, { task: "y" }], timeoutMs: 999_999_999 };
  applyLaunchTimeouts(noAgent, cfg);
  assert.equal(noAgent.timeoutMs, 3_600_000);
  const emptyParallel: Record<string, unknown> = { chain: [{ agent: "explorer" }, { parallel: [] }], maxRuntimeMs: 999_999_999 };
  applyLaunchTimeouts(emptyParallel, cfg);
  assert.deepEqual(emptyParallel, { chain: [{ agent: "explorer" }, { parallel: [] }], timeoutMs: 3_600_000 });
  const lower: Record<string, unknown> = { tasks: [{ agent: "overlay", task: "a" }], timeoutMs: 60_000 };
  applyLaunchTimeouts(lower, cfg);
  assert.equal(lower.timeoutMs, 60_000);
  const none: Record<string, unknown> = { agent: "overlay", task: "t" };
  applyLaunchTimeouts(none, cfg);
  assert.equal(none.timeoutMs, undefined);
});

test("splitLevel on an astra model: no suffix, :off and :high keep the base id and the level as written", () => {
  assert.deepEqual(splitLevel("openai-codex/gpt-6.3-astra"), { base: "openai-codex/gpt-6.3-astra", level: null });
  assert.deepEqual(splitLevel("openai-codex/gpt-6.3-astra:off"), { base: "openai-codex/gpt-6.3-astra", level: "off" });
  assert.deepEqual(splitLevel("openai-codex/gpt-6.3-astra:high"), { base: "openai-codex/gpt-6.3-astra", level: "high" });
});

test("a role map naming an astra model with :off or no thinking launches it as written (Pi raises an unsupported level itself)", () => {
  const roles = { reviewer: { model: "openai-codex/gpt-6.3-astra", thinking: "off" }, builder: { model: "openai-codex/gpt-6.3-astra", thinking: null } };
  assert.equal(mappedLaunchModel("reviewer", roles, "high", undefined), "openai-codex/gpt-6.3-astra:off");
  assert.equal(mappedLaunchModel("builder", roles, "high", undefined), "openai-codex/gpt-6.3-astra");
});
