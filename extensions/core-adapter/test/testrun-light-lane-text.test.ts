// The test_run description and lane text tell a child that a command without a lane waits exclusive and short checks use the light lane.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TEST_RUN_DESCRIPTION, TEST_RUN_PARAMS } from "../testruntool.ts";

test("test_run description and lane param name the light lane for short checks and the exclusive wait without a lane", () => {
  assert.match(TEST_RUN_DESCRIPTION, /without `lane` waits for the exclusive lock behind full suites/);
  assert.match(TEST_RUN_DESCRIPTION, /lane: \\?"light\\?"/);
  const lane = (TEST_RUN_PARAMS.properties.lane as { description: string }).description;
  assert.match(lane, /exclusive \(default: waits behind full suites\)/);
  assert.match(lane, /light \(short checks such as lint, typecheck/);
});

test("test_run preload guidance uses a plain apostrophe in the description and nodeArgs", () => {
  assert.match(TEST_RUN_DESCRIPTION, /repository's development doc/);
  assert.match(TEST_RUN_PARAMS.properties.nodeArgs.description ?? "", /repository's development doc/);
});
