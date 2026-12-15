// A reviewer launched before a reload that ends with a valid FAIL withdraws the earlier PASS: no PR on it.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, launch, build, pr } from "./_hsrig.ts";

for (const kind of ["pre-pr", "high-stakes"]) {
  test(`a late ${kind} FAIL after a reload prevents a PR on the earlier PASS`, async (t) => {
    const { w, a } = await setup(t);
    await build(a, {}, w.project);
    const l = await launch(a, "reviewer", `[${kind}] review whole change`, { cwd: w.project });
    assert.equal(l.blocked, null);
    const runId = `run-${l.id}`;
    assert.ok(w.entries.find((e) => e.customType === "pi-foreman-ledger-route" && (e.data as { run: string; review: { occasion: string } }).run === runId && (e.data as { review: { occasion: string } }).review.occasion === kind));
    await a.down("reload");
    const b = await w.adapter("reload");
    assert.ok(a.record(l.id, { verdict: "fail", findings: [{ kind: "defect", class: "race", file: "a.ts", line: 1, text: "race" }] }));
    b.endEvent({ runId, agent: "reviewer", status: "completed", success: true, results: [{ agent: "reviewer", status: "completed", success: true, cwd: w.project, output: "report" }] });
    await b.fire("message_end", { message: { role: "custom", customType: "subagent-notify", content: `Background task completed: **reviewer**\n\nsee the record\n\nRetention-managed async directory: /x/async/${runId}\n` } });
    assert.notEqual(await pr(b), "", "a late negative review must invalidate the previous PASS");
  });
}
