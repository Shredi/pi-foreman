// D276: no builder, explorer or reviewer brief carries a protected-files line (no gate protects those paths).
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyLedgerItems } from "../ledgerblock.ts";

const LINE = "Protected files (";
const ledger = "- [ ] 1. do a thing\n";

test("d276 protected hint: no brief carries the protected-files line, with or without a cited protected path", () => {
  const brief = (agent: string, task: string) => {
    const input: Record<string, unknown> = { agent, task };
    applyLedgerItems(input, ledger);
    return input.task as string;
  };
  assert.ok(!brief("builder", "implement item 1").includes(LINE));
  assert.ok(!brief("builder", "implement item 1: bump package.json").includes(LINE));
  assert.ok(!brief("builder", "implement the thing").includes(LINE), "also without a cited item");
  assert.ok(!brief("explorer", "look at item 1").includes(LINE));
  assert.ok(!brief("reviewer", "review item 1").includes(LINE));
});
