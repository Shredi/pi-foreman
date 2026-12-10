// Unit and parity tests of pyshlex.ts (shlex.split posix). The fuzz target shlex_split sweeps the same code.
import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { ValueError } from "../pyjson.ts";
import { pyShlexSplit } from "../pyshlex.ts";
import { needPython } from "./_parity.ts";
import { pyBatch } from "./_parity-fuzz.ts";

const REPO = path.resolve(import.meta.dirname, "..", "..", "..");

test("shlex.split: words, quotes, escapes, empty quoted words", () => {
  assert.deepEqual(pyShlexSplit(""), []);
  assert.deepEqual(pyShlexSplit("  a   b\tc\n"), ["a", "b", "c"]);
  assert.deepEqual(pyShlexSplit("a 'b  c' \"d e\""), ["a", "b  c", "d e"]);
  assert.deepEqual(pyShlexSplit("''"), [""]);
  assert.deepEqual(pyShlexSplit("a'b'\"c\"d"), ["abcd"]);
  assert.deepEqual(pyShlexSplit("a\\ b"), ["a b"]);
  assert.deepEqual(pyShlexSplit('"a\\"b\\c\\\\"'), ['a"b\\c\\']);
  assert.deepEqual(pyShlexSplit("'a\\b'"), ["a\\b"]);
  assert.deepEqual(pyShlexSplit("a#b ;|&"), ["a#b", ";|&"]);
});

test("shlex.split: the two ValueError texts", () => {
  for (const [input, text] of [["'x", "No closing quotation"], ['"x\\', "No escaped character"], ["a\\", "No escaped character"], ['"a\\"', "No closing quotation"]] as const) {
    assert.throws(() => pyShlexSplit(input), (e) => e instanceof ValueError && e.message === text, input);
  }
});

test("shlex.split agrees with Python on a fixed list", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const inputs = ["a b", "'a b'c", '"a\\$b"', "x\\\ny", "é ß 'ÿ'", "a b", "a b", "'", "\\", "''''", '"\\\\"', "a\\'b", "\x00 a", '"x\\', '"a\\"'];
  const answers = pyBatch(py, { file: path.join(REPO, "tests", "test_parity_fuzz_helpers.py"), func: "shlex_split_text", inputs });
  const mine = inputs.map((i) => {
    try {
      return { ok: pyShlexSplit(i) };
    } catch (e) {
      return { ok: `err:${(e as Error).message}` };
    }
  });
  assert.deepEqual(answers, mine);
});
