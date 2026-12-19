import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

const root = path.join(import.meta.dirname, "..", "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

test("AGENTS.md carries the settings-freeze rule and names the pin test (settings freeze, ledger 1)", () => {
  const text = read("AGENTS.md");
  assert.ok(text.includes("Settings are frozen: add no new config key or switch; change the existing behaviour instead."));
  assert.ok(text.includes("the old behaviour goes (pre-1.0: no compatibility switch, no migration path)"));
  assert.ok(text.includes("A new key needs the owner's explicit approval, named in the same PR"));
  assert.ok(text.includes("extensions/core-adapter/test/fixtures/config-keys.pin.json"));
  assert.ok(text.includes("config-key-pin.test.ts"));
});

test("reviewer role fails a new config key unless the owner's approval is named (settings freeze, ledger 2)", () => {
  const text = read("agents/reviewer.md");
  assert.ok(text.includes("Settings are frozen, so a diff that adds a config key (a defaults or schema leaf)"));
  assert.ok(text.includes("an environment variable users set to steer the harness, a permission-file key"));
  assert.ok(text.includes("a new option value that keeps an old behaviour selectable is FAIL unless the task text or a ledger item names the owner's approval"));
});

test("ceremony doc lists the config-key reviewer rule (settings freeze, ledger 2)", () => {
  const text = read("docs/ceremony.md");
  assert.ok(text.includes("A diff that adds a config key (a defaults or schema leaf), an environment variable users set to steer the harness"));
  assert.ok(text.includes("is also a FAIL, unless the task text or a ledger item names the owner's approval"));
});

test("development doc names the pin test and how to update the pin (settings freeze, ledger 4)", () => {
  const text = read("docs/development.md");
  assert.ok(text.includes("`extensions/core-adapter/test/config-key-pin.test.ts`"));
  assert.ok(text.includes("Update the pin in the same PR"));
});
