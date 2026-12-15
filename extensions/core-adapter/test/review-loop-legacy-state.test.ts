import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCeremonyState, CEREMONY_ENTRY, latestCeremonyState } from "../planstate.ts";

test("a saved loop stop and the loop fields of the review records are restored and saved again (they still refuse a tier lowering)", () => {
  const stop = { rule: "repeat", kind: "code", sig: ["old"] };
  const legacy = { v: 1, tier: "standard", reviews: [{ role: "reviewer", verdict: "fail", head: null, kind: "code", sig: ["old"], state: "old tree", work: 1, seq: 2, chase: ["old"] }], loopStop: stop };
  const restored = latestCeremonyState([{ type: "custom", customType: CEREMONY_ENTRY, data: legacy }]);
  assert.ok(restored);
  assert.deepEqual(restored.loopStop, stop);
  assert.equal(restored.tier, "standard");
  assert.deepEqual(restored.reviews, [{ role: "reviewer", verdict: "fail", head: null, kind: "code", state: "old tree", sig: ["old"], work: 1, chase: ["old"], seq: 2 }]);
  const saved = buildCeremonyState({ plan: null, lineages: restored.lineages, planPhase: restored.planPhase, reviews: restored.reviews, tier: "standard", loopStop: restored.loopStop });
  assert.deepEqual(saved.loopStop, stop);
  assert.deepEqual(saved.reviews, restored.reviews);
});
