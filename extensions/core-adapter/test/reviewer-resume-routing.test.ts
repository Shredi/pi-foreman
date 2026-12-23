import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewRouteOf } from "../reviewerlaunch.ts";
import { readConsumed } from "../verdict.ts";
import { launch, setup, settle, tick, traces } from "./_hsrig.ts";
import { bindingOf, writeSpec } from "./_verdict-rig.ts";

test("a persisted review route ignores obsolete reviewer metadata", () => {
  const review = { launch: "launch-1", items: [1], occasion: "item", shadow: false };
  assert.deepEqual(reviewRouteOf({ ...review, reviewer: { model: "fake/reviewer" } }), review);
});

for (const task of ["Review item 1", "[pre-pr] Review the branch"]) for (const endFirst of [true, false]) {
  test(`${task}: reload refuses resume; original verdict marks once (${endFirst ? "late end event first" : "completion notice first"})`, async (t) => {
    const { w, a } = await setup(t, { noOwner: true });
    await a.writeLedger("# Ledger: x\nTier: standard\n\n- [ ] 1. first\n- [ ] 2. second\n- [ ] V. verify\n");
    const first = await launch(a, "reviewer", task, { items: [1] });
    assert.equal(first.blocked, null);
    const id = `run-${first.id}`;
    const binding = bindingOf(first.input);
    assert.ok(binding?.verdictDir);
    assert.ok(writeSpec(first.input, { verdict: "pass", items: [{ id: 1, result: "pass" }] }));
    const route = w.entries.find((e) => e.customType === "pi-foreman-ledger-route" && (e.data as { run?: string }).run === id)?.data as { review?: Record<string, unknown> } | undefined;
    assert.ok(route?.review);
    assert.equal(route.review.reviewer, undefined, "new routes omit reviewer metadata");
    route.review.reviewer = { model: "fake/reviewer", checkout: w.project }; // already-persisted route
    const result = { runId: id, agent: "reviewer", state: "complete", success: true, results: [{ agent: "reviewer", cwd: w.project, success: true, status: "completed" }] };
    await a.down("reload");
    const b = await w.adapter("reload");
    if (endFirst) b.endEvent(result);
    const resumed = await launch(b, "reviewer", "Continue", { action: "resume", id });
    assert.equal(resumed.blocked, `pi-foreman: resume blocked: run '${id}' was not launched by this session; launch a fresh <role> instead.`);
    const message = { role: "custom", customType: "subagent-notify", content: `Background task completed: **reviewer**\n\nReport\n\nRetention-managed async directory: /fixture/async/${id}\n` };
    await b.fire("message_end", { message });
    if (!endFirst) b.endEvent(result);
    await b.fire("message_end", { message });
    await settle(b);
    const until = Date.now() + 8_000;
    while (Date.now() < until && !(await traces(w, "ledger_mark_by_review")).length) await tick(50);
    assert.deepEqual((await traces(w, "ledger_mark_by_review")).map((event) => event.items), ["1"]);
    const consumed = readConsumed(binding.verdictDir, id, binding.launchId, [1]);
    assert.ok(consumed && "record" in consumed);
    assert.equal(consumed.record.verdict, "pass");
  });
}
