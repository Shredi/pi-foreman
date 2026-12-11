// scripts/foreman_test_run.mjs genericArgs: the argv the test_run tool gives for `tests` in the light lane is a light exec run (ledger 6).
import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const { genericArgs } = await import(pathToFileURL(path.join(ROOT, "scripts", "foreman_test_run.mjs")).href);

test("genericArgs: --light -- node --test x is a light exec run", () => {
  assert.deepEqual(genericArgs(["--light", "--", "node", "--test", "x"]), ["--light", "--exec", "--", "node", "--test", "x"]);
});
