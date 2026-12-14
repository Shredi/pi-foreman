import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCeremonyState, CEREMONY_ENTRY, latestCeremonyState } from "../planstate.ts";

test("legacy loop stop is ignored without losing review and tier state", () => {
  const legacy = { v: 1, tier: "standard", reviews: [{ role: "reviewer", verdict: "fail", head: null, kind: "code", sig: ["old"], state: "old tree", work: 1, seq: 2, chase: ["old"] }], loopStop: { rule: "repeat", kind: "code", sig: ["old"] } };
  const restored = latestCeremonyState([{ type: "custom", customType: CEREMONY_ENTRY, data: legacy }]);
  assert.ok(restored);
  assert.equal("loopStop" in restored, false);
  assert.equal(restored.tier, "standard");
  assert.deepEqual(restored.reviews, [{ role: "reviewer", verdict: "fail", head: null, kind: "code" }]);
  const saved = buildCeremonyState({ plan: null, lineages: restored.lineages, planPhase: restored.planPhase, reviews: restored.reviews, tier: "standard" });
  assert.equal("loopStop" in saved, false);
  assert.deepEqual(saved.reviews, restored.reviews);
});
