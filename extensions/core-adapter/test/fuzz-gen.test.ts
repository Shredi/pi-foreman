import { test } from "node:test";
import assert from "node:assert/strict";
import { ALPHABET, FUZZ_CLASSES, genInputs, shrinkInput, type FuzzClass } from "./_fuzz-gen.ts";
import { TARGETS } from "./parity-fuzz-targets.ts";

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

test("draws without accept match the original pinned seed", () => {
  const tokens = [
    ["//server/share", "\\\\.\\pipe\\n", "//server/share", "\u2028", "\t", "\\\\server\\share"],
    ["\u2028", "\t", "\t", "\u2028", "\t", "\t"],
    ["\\\\.\\pipe\\n", "\\\\server\\share"],
    ["\t"],
  ];
  assert.deepEqual(genInputs(2, 4, { classes: ["tab", "lineSep", "unc"] }), tokens.map((t) => ({ tokens: t, text: t.join("") })));
});

test("derive_key accept redraws UNC and device roots without reducing the count", () => {
  const target = TARGETS.find((t) => t.name === "derive_key")!;
  const accept = target.accept;
  assert.ok(accept);
  for (const text of [String.raw`\\server\share`, String.raw`\\.\pipe\n`, String.raw`\\?\C:\x`, "//server/share", "/\\server/share", "\\\\\x01\\\\.\\pipe\\n\x1f"]) {
    assert.equal(accept(text), false, JSON.stringify(text));
  }
  for (const text of ["", "/path", "C:/path", "./server/share", String.raw`local\\.\pipe\n`]) assert.equal(accept(text), true, JSON.stringify(text));
  const original = genInputs(2, 100, { classes: target.classes });
  const inputs = genInputs(2, 100, { classes: target.classes, accept });
  assert.ok(original.some(({ text }) => !accept(text)));
  assert.equal(inputs.length, 100);
  assert.deepEqual(inputs.slice(0, original.filter(({ text }) => accept(text)).length), original.filter(({ text }) => accept(text)));
  assert.ok(inputs.every(({ text }) => accept(text)));
});

test("genInputs errors at the redraw bound when nothing is accepted", () => {
  let draws = 0;
  assert.throws(() => genInputs(1, 1, { accept: () => { draws++; return false; } }), /redraw limit/);
  assert.ok(draws > 1 && draws <= 1000, String(draws));
});

test("shrinkInput never tries the predicate on a device path formed by deletion", () => {
  const device = String.raw`\\.\pipe\n`;
  const input = { tokens: ["local", device], text: `local${device}` };
  const seen: string[] = [];
  const small = shrinkInput(input, (text) => { seen.push(text); return true; }, (text) => text !== device);
  assert.deepEqual(seen, ["local"]);
  assert.deepEqual(small, { tokens: ["local"], text: "local" });
});
