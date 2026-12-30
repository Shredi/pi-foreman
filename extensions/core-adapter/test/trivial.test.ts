// Trivial builder path (frugal-roles D6): the escalation decision at finish, the effective required
// steps, and the launch rules at trivial.
import { test } from "node:test";
import assert from "node:assert/strict";
import { beforeSpawn, userOverride, initialCeremony } from "../ceremony.ts";
import { diffFiles, effectiveRequired, isSchemaPath, trivialBuilderPath, trivialFacts, trivialVerdict } from "../trivial.ts";
import { world } from "./_r46world.ts";

const diff = (file: string, removed: string[], added: string[], extra = ""): string =>
  `diff --git a/${file} b/${file}\n${extra}--- a/${file}\n+++ b/${file}\n@@ -1,${removed.length} +1,${added.length} @@\n${removed.map((l) => `-${l}`).join("\n")}\n${added.map((l) => `+${l}`).join("\n")}\n`;
const verdict = (d: string, untracked: string[] = []) => trivialVerdict(trivialFacts(d, untracked));

const BODY = diff("calc.py", ["    return a - b"], ["    return a + b"]);

test("the harness no longer measures size: many files, lines, a test file or a signature change stay trivial", () => {
  const many = Array.from({ length: 60 }, (_, i) => `    x${i} = ${i}`);
  const big = diff("calc.py", many, many.map((l) => `${l} + 1`)) + diff("util.py", ["x = 1"], ["x = 2"]) + diff("other.py", ["y = 1"], ["y = 2"]);
  assert.equal(verdict(big, ["extra.py"]), null);
  assert.equal(verdict(BODY + diff("test_calc.py", ["a"], ["b"])), null);
  assert.equal(verdict(diff("calc.py", ["def add(a, b):"], ["def add(a, b, c=0):"])), null);
  assert.equal(verdict(diff("calc.py", [], ["x = 1"], "new file mode 100644\n")), null);
});

test("a schema, migration or wire-format file in the work diff is the one remaining raise", () => {
  assert.equal(verdict(BODY), null);
  assert.equal(verdict(diff("db/schema.sql", ["a int"], ["a bigint"]))?.reason, "schema");
  assert.equal(verdict(BODY, ["db/migrations/001.py"])?.reason, "schema", "an untracked file counts");
  assert.equal(verdict(diff(".workflow/schema.sql", ["a"], ["b"])), null, ".workflow/ is not work");
  assert.equal(isSchemaPath("api/v1.proto"), true);
  assert.deepEqual(diffFiles(BODY + diff(".workflow/LEDGER-x.md", ["- [ ] 1. x"], ["- [x] 1. x"])), ["calc.py"]);
});

test("required steps at trivial: builder path only with a ledger, builder dropped in bounded mode", () => {
  assert.equal(trivialBuilderPath({ trivial: ["builder"] }), true);
  assert.equal(trivialBuilderPath({ trivial: [] }), false);
  assert.deepEqual(effectiveRequired(["builder"], "trivial", { bounded: false, ledger: true }), ["builder"]);
  assert.deepEqual(effectiveRequired(["builder"], "trivial", { bounded: false, ledger: false }), []);
  assert.deepEqual(effectiveRequired(["builder"], "trivial", { bounded: true, ledger: true }), []);
  assert.deepEqual(effectiveRequired(["builder", "reviewer"], "standard", { bounded: true, ledger: false }), ["builder", "reviewer"]);
});

test("at trivial on the builder path a builder launch stays trivial", () => {
  const t = userOverride(initialCeremony("standard"), "trivial");
  const b = beforeSpawn(t, ["builder"], true);
  assert.equal(b.tier, "trivial");
  assert.equal(b.trivialBuilder, true);
  assert.equal(beforeSpawn(t, ["builder"]).tier, "standard", "earlier trivial: any non-explorer launch escalates");
  assert.equal(beforeSpawn(t, ["reviewer"], true).tier, "standard");
});

test("a context handoff proposes a strong builder without leaving trivial", async (t) => {
  const w = world(t, { ceremony: { default: "trivial", required: { trivial: ["builder"] } }, config: {
    providers: { fake: { roles: { builder: { model: ["fake/builder:low", "fake/strong:high"] } } } },
  } });
  const a = await w.adapter("startup");
  await a.writeLedger("# Ledger\nTier: trivial\n\n- [ ] 1. Build the item.\n");
  await a.command("ceremony", "trivial");
  const tier = () => (w.ceremonyEntries().at(-1)?.data as { tier: string } | undefined)?.tier;
  const first = await a.agentLaunch("builder", "Build item 1.");
  assert.equal(first.blocked, null, String(first.blocked));
  assert.equal(a.inputOf(first.id)?.model, "fake/builder:low");
  assert.equal(tier(), "trivial");
  const report = "RUNG_UP: context\nDone: implementation. Remaining: tests.";
  await a.endRunAs(first.id, "builder", report, undefined, report);

  const retry = await a.agentLaunch("builder", "Continue item 1.");
  assert.equal(retry.blocked, null, String(retry.blocked));
  assert.equal(a.inputOf(retry.id)?.model, "fake/strong:high");
  assert.match(String(a.inputOf(retry.id)?.task), /Remaining: tests\./);
  assert.equal(tier(), "trivial");
});
