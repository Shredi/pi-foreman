import { test } from "node:test";
import assert from "node:assert/strict";
import { ALPHABET, FUZZ_CLASSES, genInputs, shrinkInput, type FuzzClass } from "./_fuzz-gen.ts";

const EXPECTED: FuzzClass[] = [
  "quotes", "nesting", "empty", "long", "crlf", "loneCr", "tab", "combining", "wide", "nel", "lineSep", "paraSep", "digits", "casefold",
  "shellOps", "spacePaths", "backslash", "drive", "unc", "control", "json",
];

test("ALPHABET has exactly the classes of the plan", () => {
  assert.deepEqual(Object.keys(ALPHABET).sort(), [...EXPECTED].sort());
  assert.deepEqual([...FUZZ_CLASSES].sort(), [...EXPECTED].sort());
  for (const c of EXPECTED) assert.ok(ALPHABET[c].length > 0, c);
});

test("class contents match their names", () => {
  assert.ok(ALPHABET.long.every((t) => t.length >= 4096));
  assert.deepEqual(ALPHABET.nel, ["\u0085"]);
  assert.deepEqual(ALPHABET.lineSep, ["\u2028"]);
  assert.deepEqual(ALPHABET.paraSep, ["\u2029"]);
  assert.ok(ALPHABET.control.includes("\u0000") && ALPHABET.control.includes("\u007f"));
  assert.ok(ALPHABET.drive.includes("C:\\") && ALPHABET.drive.includes("c:/"));
  assert.ok(ALPHABET.unc.includes("\\\\server\\share") && ALPHABET.unc.includes("\\\\?\\C:\\x"));
  assert.ok(ALPHABET.casefold.includes("\u00df") && ALPHABET.casefold.includes("\u0130") && ALPHABET.casefold.includes("\ufb01"));
  for (const k of ["null", "NaN", "1e309", "-0", "{}", "[]", '""']) assert.ok(ALPHABET.json.includes(k), k);
  for (const k of ["'", '"', "`", "\u201c"]) assert.ok(ALPHABET.quotes.includes(k), k);
  for (const k of [";", "|", "||", "&&", "&", ">", ">>", "<", "2>&1", "\n"]) assert.ok(ALPHABET.shellOps.includes(k), k);
});

test("no token belongs to two classes", () => {
  const seen = new Map<string, string>();
  for (const c of EXPECTED) for (const t of ALPHABET[c]) {
    assert.equal(seen.get(t), undefined, `${JSON.stringify(t.slice(0, 20))} in ${seen.get(t)} and ${c}`);
    seen.set(t, c);
  }
});

test("genInputs is deterministic and seed-dependent", () => {
  assert.deepEqual(genInputs(1, 50), genInputs(1, 50));
  assert.notDeepEqual(genInputs(1, 50), genInputs(2, 50));
  for (const i of genInputs(3, 20)) assert.equal(i.tokens.join(""), i.text);
});

test("every class appears within 400 inputs of seed 1", () => {
  const inputs = genInputs(1, 400);
  for (const c of EXPECTED) {
    const set = new Set(ALPHABET[c]);
    assert.ok(inputs.some((i) => i.tokens.some((t) => set.has(t))), `class ${c} never drawn`);
  }
});

test("maxTokens caps the token count and classes limits the alphabet", () => {
  const inputs = genInputs(4, 100, { maxTokens: 2, classes: ["tab", "crlf"] });
  assert.ok(inputs.every((i) => i.tokens.length >= 1 && i.tokens.length <= 2));
  assert.ok(inputs.every((i) => i.tokens.every((t) => t === "\t" || t === "\r\n")));
  assert.ok(genInputs(4, 30, { maxTokens: 1, classes: ["long"] }).every((i) => i.tokens.length === 1 && i.text.length >= 4096));
});

test("shrinkInput drops tokens down to the failing core", () => {
  const input = { tokens: ["a", ";", "b", "\u2028", "c"], text: "a;b\u2028c" };
  const small = shrinkInput(input, (t) => t.includes("\u2028"));
  assert.deepEqual(small.tokens, ["\u2028"]);
  assert.equal(small.text, "\u2028");
});
