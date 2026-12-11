// D347+: roleReadMax gives the highest read allowance a role's launch can ask for (the top-level `reads` key clamps to it). The deny text reads it
// through ChildLimits.max, which index.ts sets; childReadLimits never sets it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_MAX_READS, childReadLimits, roleReadMax } from "../childreads.ts";

test("roleReadMax: the role's configured max, the default max when the role has no max, undefined when the role has no budget", () => {
  const config = { ceremony: { childReads: { builder: { warn: 20, deny: 40, max: 60 }, explorer: { warn: 10, deny: 20 } } } };
  assert.equal(roleReadMax(config, "builder"), 60);
  assert.equal(roleReadMax(config, "explorer"), DEFAULT_MAX_READS);
  assert.equal(roleReadMax(config, "stranger"), undefined);
});

test("roleReadMax: with no childReads in the config the reviewer keeps its coded budget and its max", () => {
  assert.equal(roleReadMax({}, "reviewer"), DEFAULT_MAX_READS);
  assert.equal(roleReadMax({}, "builder"), undefined, "a builder has no budget unless configured");
});

test("childReadLimits does not set max: the caller adds it", () => {
  const limits = childReadLimits({}, "reviewer");
  assert.ok(limits);
  assert.equal("max" in limits, false);
});
