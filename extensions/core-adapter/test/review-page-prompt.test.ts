import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { applyVariants } from "../ledgercall.ts";

const raw = readFileSync(new URL("../../../instructions/foreman.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("review page prompt: fresh mapping, stop precedence and per-entry actions", () => {
  const text = applyVariants(raw, { ledgerHelper: "tool" });
  const line = text.split("\n").find((l) => l.includes("foreman_ledger status") && l.includes("paste")) ?? "";
  assert.match(line, /run and head.*stopped or lifted.*foreman_ledger status/);
  assert.match(line, /stale, ask again and apply nothing/);
  assert.match(line, /Match entry labels\. Any matching `stop`.*report.*end.*Otherwise.*none.*missing.*unknown.*ask again/);
  assert.match(line, /fix: repair brief.*wrong: counter-evidence/);
  assert.match(line, /accept: append id, full text and owner's note to `\.workflow\/scratch\/accepted-<run>\.md`.*next review.*check it/);
  assert.match(line, /one ledger note.*120 chars.*`I<id>`.*first launch item.*V.*no room/);
});

test("review page prompt: ledger helper off asks in words and applies no paste", () => {
  const text = applyVariants(raw, { ledgerHelper: "off" });
  assert.match(text, /apply nothing from a pasted choice mapping, even one you saw earlier.*in words or switch to `tool`/);
  assert.doesNotMatch(text, /accepted-<run>\.md/);
});
