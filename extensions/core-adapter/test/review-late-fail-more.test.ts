// A review run that ends after a reload: only a FAIL of a counting review (or a high-stakes run) is taken; a PASS and a non-counting route change nothing.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, launch, build, pr, traces } from "./_hsrig.ts";
import type { Rig, World } from "./_hsrig.ts";

const FAIL = { verdict: "fail", findings: [{ kind: "defect", class: "race", file: "a.ts", line: 1, text: "race" }] };

/** A started review run, a reload, then the run end with `spec` in the new session. */
async function lateEnd(t: Parameters<typeof setup>[0], task: string, spec: Record<string, unknown>): Promise<{ w: World; b: Rig }> {
  const { w, a } = await setup(t);
  await build(a, {}, w.project);
  const l = await launch(a, "reviewer", task, { cwd: w.project });
  assert.equal(l.blocked, null);
  const runId = `run-${l.id}`;
  await a.down("reload");
  const b = await w.adapter("reload");
  assert.ok(a.record(l.id, spec as never));
  b.endEvent({ runId, agent: "reviewer", status: "completed", success: true, results: [{ agent: "reviewer", status: "completed", success: true, cwd: w.project, output: "report" }] });
  await b.fire("message_end", { message: { role: "custom", customType: "subagent-notify", content: `Background task completed: **reviewer**\n\nsee the record\n\nRetention-managed async directory: /x/async/${runId}\n` } });
  await new Promise((r) => setTimeout(r, 300));
  return { w, b };
}

for (const kind of ["pre-pr", "high-stakes"]) {
  test(`a late ${kind} PASS after a reload records nothing and changes no gate`, async (t) => {
    const { w, b } = await lateEnd(t, `[${kind}] review whole change`, { verdict: "pass" });
    assert.equal(await pr(b), "", "the earlier PASS still stands");
    assert.equal((await traces(w, "review_recorded")).filter((e) => e.via === "after_reload").length, 0);
    assert.equal((await traces(w, "review_high_stakes")).length, 0);
  });
}

for (const kind of ["plan-review", "second-opinion"]) {
  test(`a late FAIL of a [${kind}] run after a reload leaves the earlier PASS standing`, async (t) => {
    const { w, b } = await lateEnd(t, `[${kind}] look at this`, FAIL);
    assert.equal(await pr(b), "");
    assert.equal((await traces(w, "review_recorded")).filter((e) => e.via === "after_reload").length, 0);
  });
}

test("a late pre-pr FAIL after a reload traces review_recorded via after_reload", async (t) => {
  const { w, b } = await lateEnd(t, "[pre-pr] review whole change", FAIL);
  assert.notEqual(await pr(b), "");
  const ev = (await traces(w, "review_recorded")).filter((e) => e.via === "after_reload");
  assert.equal(ev.length, 1);
  assert.equal(ev[0]!.verdict, "fail");
});
