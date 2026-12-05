// scripts/foreman_test_run.mjs: the default run cap (60 min for a full `npm run test:ci`, 30 otherwise, env override wins).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const { runCapMinutes } = await import(pathToFileURL(path.join(ROOT, "scripts", "foreman_test_run.mjs")).href);

test("the run cap defaults to 60 min for npm run test:ci and 30 for any other run", () => {
  assert.equal(runCapMinutes({ env: {}, cmd: "npm", args: ["run", "test:ci"] }), 60);
  assert.equal(runCapMinutes({ env: {}, cmd: "npm", args: ["run", "test:node"] }), 30);
  assert.equal(runCapMinutes({ env: {}, cmd: "npm", args: ["run", "test:ci", "--", "x"] }), 30);
  assert.equal(runCapMinutes({ env: {}, cmd: "node", args: ["--test", "a.test.mjs"] }), 30);
});

test("FOREMAN_TEST_LOCK_MAX_MINUTES overrides the default, an invalid value does not", () => {
  assert.equal(runCapMinutes({ env: { FOREMAN_TEST_LOCK_MAX_MINUTES: "5" }, cmd: "npm", args: ["run", "test:ci"] }), 5);
  assert.equal(runCapMinutes({ env: { FOREMAN_TEST_LOCK_MAX_MINUTES: "0.5" }, cmd: "node", args: [] }), 0.5);
  assert.equal(runCapMinutes({ env: { FOREMAN_TEST_LOCK_MAX_MINUTES: "x" }, cmd: "npm", args: ["run", "test:ci"] }), 60);
});
