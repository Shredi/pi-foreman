import assert from "node:assert/strict";
import { test } from "node:test";
import { end } from "./_hsrig.ts";
import { A, B, HIGH, LIMIT, MID, PLAN, SAFETY, call, finish, fixture, ranked, start } from "./_skiprig.ts";

test("safety stays reviewer-only; unrelated and abandoned child failures write no notes", async (t) => {
  const { a, file } = await fixture(t, { list: ["example/review", B] });
  for (const [error, extra] of [[SAFETY, {}], ["ECONNRESET", {}], [LIMIT, { timedOut: true }]] as const) for (const role of ["builder", "explorer"]) {
    finish(a, (await start(a, role, "example/review")).id, role, file, error, "example/review", extra);
  }
  const review = await start(a, "reviewer", "example/review");
  finish(a, review.id, "reviewer", file, SAFETY, "example/review");
  await start(a, "reviewer", "alternate/review");
  for (const role of ["builder", "explorer"]) assert.doesNotMatch((await start(a, role, "example/review")).receipt, /skipped|despite/);
  const limit = await start(a, "reviewer", "alternate/review");
  finish(a, limit.id, "reviewer", file, LIMIT, "alternate/review");
  const noted = await start(a, "explorer", B, { model: B });
  assert.match(noted.receipt, /picked alternate\/quick:low despite.*usage limit/);
});

test("handoff, review FAIL, claim retry, research, tasks and chain all use the same strong proposal", async (t) => {
  const { a, file, w } = await fixture(t, { list: ranked, repo: true });
  const claim = { occasion: "claim-check", task: `Check ${PLAN}.` };
  const built = await start(a, "builder", A);
  await end(a, built, "builder", "Built.");
  const review = await start(a, "reviewer", "example/review");
  await end(a, { ...review, task: "Inspect the change." }, "reviewer", "Overall verdict: FAIL\n1. A case was missed.", w.project);
  const stuck = "STATUS: stuck\nNeed another pass.";
  await a.endRunAs((await start(a, "explorer", A, claim)).id, "explorer", stuck, undefined, stuck);
  await a.endRunAs((await start(a, "explorer", A)).id, "explorer", stuck, undefined, stuck);
  const outage = await start(a, "builder", HIGH, { model: HIGH });
  finish(a, outage.id, "builder", file, LIMIT, HIGH);
  for (const r of [
    await start(a, "explorer", MID, claim),
    await start(a, "explorer", MID),
    await start(a, "builder", MID),
    await start(a, "explorer", MID, { task: "[research] Verify a source." }),
    await call(a, { tasks: [{ agent: "builder", task: "Fix the parser.", risk: ["parser"] }, { agent: "explorer", task: "[research] Verify a source." }] }, [MID, MID]),
    await call(a, { chain: [{ agent: "builder", task: "Fix the parser.", risk: ["parser"] }, { agent: "explorer", task: "[research] Verify a source." }] }, [MID, MID]),
  ]) assert.match(r.receipt, /skipped example\/deep:high \(usage limit\)/);
});
