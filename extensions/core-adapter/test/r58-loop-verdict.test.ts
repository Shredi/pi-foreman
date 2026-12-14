import { test } from "node:test";
import assert from "node:assert/strict";
import { compareReview, type ReviewSamples } from "../reviewloop.ts";

const fail = { verdict: "fail", findings: [{ kind: "defect", text: "an open fault" }], items: [] } as const;

test("transient evidence is capped at 32 scopes across code and plans and a gap only clears its own kind", () => {
  const code: ReviewSamples = new Map(), plan: ReviewSamples = new Map();
  const result = { ...fail, findings: [...fail.findings], items: [] };
  for (let i = 0; i < 32; i++) assert.equal(compareReview(code, plan, `r${i}`, `scope${i}`, result), null);
  assert.equal(compareReview(plan, code, "plan", "plan-1", result), null);
  assert.equal(code.size + plan.size, 32);
  assert.equal(code.has("scope0"), false);
  assert.equal(compareReview(code, plan, "gap", null), null);
  assert.equal(plan.size, 1);
  assert.equal(compareReview(code, plan, "next", "scope2", result), null);
  assert.equal(compareReview(code, plan, "pair", "scope2", result)?.prior.run, "next");
});
