import assert from "node:assert/strict";
import { test } from "node:test";
import { mappedModels } from "../modelcheck.ts";
import { autoReviewTarget } from "../review.ts";
import { occasionThinking } from "../reviewerpick.ts";

const roles = {
  builder: { model: "p/builder" },
  reviewer: { model: ["p/unranked", "p/reviewer:high"], thinking: "low" },
};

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
