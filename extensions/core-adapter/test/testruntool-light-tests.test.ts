// Ledger 6 (D359): `tests` with `lane: "light"` is a light run of `node --test <files>`, so a few test files do not queue behind long targeted runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTestRun, wrapperArgs, type TestRunCall } from "../testruntool.ts";

const call = (input: unknown): TestRunCall => {
  const p = parseTestRun(input);
  assert.ok(p.ok, JSON.stringify(p));
  return p.ok ? p.call : (undefined as never);
};

test("tests with lane light validates and maps to --light --session-paths --node-test", () => {
  assert.deepEqual(wrapperArgs(call({ tests: ["a.test.ts"], lane: "light" })), ["--light", "--session-paths", "--node-test", "--", "node", "--test", "a.test.ts"]);
  assert.deepEqual(wrapperArgs(call({ tests: ["a.test.ts"], nodeArgs: ["--import", "./h.mjs"], lane: "light", detach: true })), ["--detach", "--light", "--session-paths", "--node-test", "--", "node", "--import", "./h.mjs", "--test", "a.test.ts"]);
});

test("tests keep the targeted lane by default and with lane targeted; exclusive is still refused", () => {
  assert.deepEqual(wrapperArgs(call({ tests: ["a.test.ts"] })), ["--targeted", "--session-paths", "--node-test", "--", "node", "--test", "a.test.ts"]);
  assert.deepEqual(wrapperArgs(call({ tests: ["a.test.ts"], lane: "targeted" })), ["--targeted", "--session-paths", "--node-test", "--", "node", "--test", "a.test.ts"]);
  const p = parseTestRun({ tests: ["a.test.ts"], lane: "exclusive" });
  assert.equal(p.ok, false);
  assert.match(p.ok ? "" : p.error, /field lane/);
});
