// A revision after FAIL uses the current list. With a model named it can select any strong entry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LadderState } from "../ladder.ts";
import { choose, listed, plan } from "./_listlaunch.ts";

const roles = { builder: listed("p/haiku:medium", "p/opus:high", "p/sonnet:high") };
const ranks = new Map([["p", [{ match: "opus", tier: 0 }, { match: "sonnet", tier: 1 }, { match: "haiku", tier: 2 }]]]);
const opts = { reviewFailed: true, ranks };

test("ladder_review_fail_opus_stays_opus when explicitly selected; the proposal is the current last entry", () => {
  const l = new LadderState();
  l.live.set("builder", "p/opus:high");
  const input = { agent: "builder", task: "fix", model: "p/opus" };
  assert.deepEqual(l.apply("build", plan(input, roles, l, opts).climbs, () => []), [{ event: "rung_top", role: "builder", model: "p/opus:high", reason: "review_fail" }]);
  assert.equal(input.model, "p/opus:high");
  const rev: Record<string, unknown> = { agent: "builder", task: "fix" };
  assert.deepEqual(l.apply("revision", plan(rev, roles, l, opts).climbs, () => []), [{ event: "rung_top", role: "builder", model: "p/sonnet:high", reason: "review_fail" }]);
  assert.equal(rev.model, "p/sonnet:high");
});

test("a weaker Sonnet pick needs a reason; the proposal rises from live Sonnet to Opus", () => {
  const l = new LadderState();
  l.live.set("builder", "p/sonnet:high");
  const map = { builder: listed("p/haiku:medium", "p/sonnet:high", "p/opus:high") };
  const denial = choose({ agent: "builder", model: "p/sonnet" }, map, l, opts);
  assert.ok("code" in denial && denial.code === "model_below_floor");
  const input: Record<string, unknown> = { agent: "builder", task: "fix" };
  assert.deepEqual(l.apply("build", plan(input, map, l, opts).climbs, () => []), [{ event: "rung_up", role: "builder", from: "p/sonnet:high", to: "p/opus:high", reason: "review_fail" }]);
  assert.equal(input.model, "p/opus:high");
});

test("review_fail without ranks still proposes the last entry", () => {
  const l = new LadderState();
  l.live.set("builder", "p/opus:high");
  const p = plan({ agent: "builder", task: "fix" }, roles, l, { reviewFailed: true });
  assert.deepEqual(l.apply("revision", p.climbs, () => []), [{ event: "rung_up", role: "builder", from: "p/opus:high", to: "p/sonnet:high", reason: "review_fail" }]);
});
