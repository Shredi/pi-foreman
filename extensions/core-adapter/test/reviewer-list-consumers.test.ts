import assert from "node:assert/strict";
import { test } from "node:test";
import { launchModel } from "../launchmodel.ts";
import { mappedModels } from "../modelcheck.ts";
import { topRoleEntry } from "../ranks.ts";
import { autoReviewTarget } from "../review.ts";
import { occasionThinking } from "../reviewerpick.ts";

const roles = {
  builder: { model: "p/builder" },
  reviewer: { model: ["p/unranked", "p/reviewer:high"], thinking: "low" },
};

test("top checks every reviewer entry and ignores unranked entries", () => {
  const config = (ranks: { match: string; tier: number }[]) => ({ providers: { p: { ranks } } });
  const by = (builder: number, reviewer: number) => config([{ match: "builder", tier: builder }, { match: "reviewer", tier: reviewer }]);
  assert.deepEqual(topRoleEntry(by(1, 0), roles), { model: "p/reviewer:high", thinking: "high" });
  assert.deepEqual(topRoleEntry(by(0, 1), roles), { model: "p/builder" });
  assert.equal(topRoleEntry(config([{ match: "builder", tier: 0 }]), roles)?.model, "p/builder");
  assert.equal(topRoleEntry({}, roles), null);
});

test("steward top explorer caps the chosen reviewer entry's suffix at maxThinking", () => {
  const config = { maxThinking: "low", providers: { p: { ranks: [{ match: "reviewer", tier: 0 }] } } };
  const mapped = { ...roles, explorer: { model: "p/explorer" } };
  const top = topRoleEntry(config, mapped);
  assert.equal(launchModel("explorer", mapped, "top", config.maxThinking, { top, childMaxThinking: "high" })?.model, "p/reviewer:low");
});

test("occasion thinking ignores invalid overrides and does not apply to a different or absent occasion", () => {
  const config = { ceremony: { reviewByOccasion: { plan: { thinking: "high" }, item: { thinking: "max" }, "pre-pr": "high" } } };
  assert.equal(occasionThinking(config, "item", "max", "max"), null);
  assert.equal(occasionThinking(config, "pre-pr", "high", "high"), null);
  assert.equal(occasionThinking(config, "plan-review", "high", "high"), null);
  assert.equal(occasionThinking(config, undefined, "high", "high"), null);
});

test("doctor model inventory and the permission judge both see later list entries", () => {
  const config = { providers: { p: { roles } } };
  assert.deepEqual(mappedModels(config, "p").map(({ id }) => id), ["builder", "unranked", "reviewer"]);
  const inputCost: Record<string, number> = { builder: 10, unranked: 20, reviewer: 1 };
  const registry = {
    find: (_provider: string, id: string) => inputCost[id] === undefined ? undefined : { cost: { input: inputCost[id] } },
    complete: () => Promise.resolve({}),
  };
  assert.equal(autoReviewTarget(config, "p", registry)?.modelId, "reviewer");
});
