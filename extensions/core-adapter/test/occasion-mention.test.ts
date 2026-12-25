// A review tag or shadow marker later in a task text is a mention: it names no review kind and launches no shadow.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LAUNCH_OCCASIONS, launchOccasion, occasionOf } from "../occasion.ts";
import { parseShadowMarker, shadowLaunch } from "../panel.ts";

const REPORT = "Check items 1. The earlier review ran as [pre-pr] on this branch.";

test("a mid-text tag of each kind without a launch field is an item review", () => {
  for (const kind of LAUNCH_OCCASIONS) {
    for (const task of [`review the branch, the [${kind}] kind`, `review\n[${kind}] later`, `(see the plan) [${kind}] check`]) {
      assert.deepEqual(launchOccasion({ agent: "reviewer", task }, undefined), { occasion: "item", prepend: false }, task);
      assert.equal(occasionOf(task), "item", task);
    }
  }
  assert.deepEqual(launchOccasion({ agent: "reviewer", task: REPORT }, undefined), { occasion: "item", prepend: false });
});

test("a mid-text or backticked panel shadow marker is no shadow launch", () => {
  for (const task of ["review the change; the last shadow was [panel-shadow:p/m-a]", "review the `[panel-shadow:p/m-a]` marker", "`[panel-shadow:p/m-a]` is the marker"]) {
    assert.equal(parseShadowMarker(task), null, task);
    assert.deepEqual(shadowLaunch({ agent: "reviewer", task }, [], { config: {}, isChild: false, maxThinking: null, childMaxThinking: null }), { kind: "none" }, task);
  }
});

test("the head run still names the shadow model among other tokens", () => {
  assert.equal(parseShadowMarker("[pre-pr] [panel-shadow:p/m-a] review"), "p/m-a");
  assert.equal(parseShadowMarker("[[panel-shadow:p/m-a]] review"), "p/m-a");
});
