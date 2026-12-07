// A misplaced `skill` (inside `options`, or `args` of a launch without `workflow`) moves to the top level of the launch, where pi-subagents and the skill hint read it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { liftSizing } from "../sizing.ts";

test("liftSizing: options.skill moves to the top level", () => {
  const input: Record<string, unknown> = { agent: "builder", task: "t", options: { skill: ["a-b"] } };
  assert.deepEqual(liftSizing(input), { from: ["options"], left: false });
  assert.deepEqual(input, { agent: "builder", task: "t", skill: ["a-b"] });
});

test("liftSizing: a top-level skill wins over the misplaced one", () => {
  const input: Record<string, unknown> = { agent: "builder", task: "t", skill: "c-d", options: { skill: ["a-b"] } };
  liftSizing(input);
  assert.equal(input.skill, "c-d");
  assert.equal("options" in input, false);
});

test("liftSizing: args.skill moves without a workflow and stays with one", () => {
  const plain: Record<string, unknown> = { agent: "builder", task: "t", args: { skill: false } };
  assert.deepEqual(liftSizing(plain), { from: ["args"], left: false });
  assert.equal(plain.skill, false);
  const flow: Record<string, unknown> = { workflow: "w", args: { skill: ["a-b"] } };
  assert.deepEqual(liftSizing(flow), { from: [], left: false });
  assert.deepEqual(flow.args, { skill: ["a-b"] }, "a workflow's own args keep their keys");
});
