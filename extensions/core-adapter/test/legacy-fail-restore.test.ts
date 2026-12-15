// A ceremony-state entry from before the saved gate: its newest code FAIL restores as a failed review, so a lowering stays refused.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { world } from "./_r46world.ts";
import { CEREMONY_ENTRY } from "../planstate.ts";

for (const gate of [false, true]) {
  test(`legacy code FAIL with loopStop (saved gate=${gate}) keeps lowering refused`, async (t) => {
    const w = world(t, { ceremony: { default: "standard" } });
    const review = { role: "reviewer", verdict: "fail", kind: "code", head: null, sig: ["item:2"] };
    const data: Record<string, unknown> = { v: 1, tier: "standard", tierSource: "foreman", reviews: [review, review], loopStop: { rule: "repeat", kind: "code", sig: ["item:2"] } };
    if (gate) data.gate = { steps: { builder: 1, reviewer: 2 }, reviewGate: { last: "fail", revised: false }, passMark: null };
    w.entries.push({ type: "custom", customType: CEREMONY_ENTRY, data });
    const a = await w.adapter("reload");
    await a.writeLedger("# Legacy\n\nTier: standard\n\n- [ ] 2. fix bug\n- [ ] V. verify\n");
    const result = (await a.tool("foreman_triage")!.execute("tr", { tier: "trivial", risk: [], reason: "test" }, undefined, undefined, a.ctx)) as { content: { text: string }[] };
    assert.match(result.content[0]!.text, /review_failed/);
  });
}
