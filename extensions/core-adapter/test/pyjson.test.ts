// Unit and parity tests of pyjson.ts: json.loads with Python's error texts and value model, json.dumps, float repr, %g and the value-equality helpers.
// The fuzz targets json_loads, json_loads_quoted, json_dumps and json_dumps_str sweep loads and dumps too.
import { HELPERS_PY, pySourceFile } from "./_fuzz-py.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  JSONDecodeError,
  ValueError,
  pyEq,
  pyFloatRepr,
  pyFormatG,
  pyIn,
  pyJsonDumps,
  pyJsonParse,
  pyJsonReadFile,
  pyStr,
  pyTruthy,
  pyValueRepr,
  type PyValue,
} from "../pyjson.ts";
import { PyUncaught, PyUnicodeDecodeError } from "../pytext.ts";
import { needPython } from "./_parity.ts";
import { pyBatch } from "./_parity-fuzz.ts";
import { mulberry32 } from "./_prng.ts";

const HELPERS = pySourceFile("helpers", HELPERS_PY);
const loadsText = (s: string): string => {
  try {
    return `ok:${pyValueRepr(pyJsonParse(s))}`;
  } catch (e) {
    if (e instanceof JSONDecodeError) return `err:${e.message}`;
    throw e;
  }
};

test("loads: int and float differ, big ints are exact, NaN and Infinity parse", () => {
  const v = pyJsonParse("[1, 1.0, 12345678901234567890123, -0, -0.0, 1e2, NaN, Infinity, -Infinity]") as PyValue[];
  assert.equal(v[0], 1n);
  assert.equal(v[1], 1);
  assert.equal(v[2], 12345678901234567890123n);
  assert.equal(v[3], 0n);
  assert.ok(Object.is(v[4], -0));
  assert.equal(v[5], 100);
  assert.ok(Number.isNaN(v[6] as number));
  assert.equal(v[7], Infinity);
  assert.equal(v[8], -Infinity);
});

test("loads: dict order keeps integer-like keys in insertion order; a duplicate key keeps its first place and the last value", () => {
  const d = pyJsonParse('{"b": 1, "2": 2, "a": 3, "1": 4, "b": 5}') as Map<string, PyValue>;
  assert.deepEqual([...d], [["b", 5n], ["2", 2n], ["a", 3n], ["1", 4n]]);
  assert.equal(pyJsonDumps(d), '{"b": 5, "2": 2, "a": 3, "1": 4}');
});

test("loads: the exact JSONDecodeError texts (line, column and char in code points)", () => {
  const cases: [string, string][] = [
    ["", "Expecting value: line 1 column 1 (char 0)"],
    ["  ", "Expecting value: line 1 column 3 (char 2)"],
    ["[1,]", "Illegal trailing comma before end of array: line 1 column 3 (char 2)"],
    ['{"a":1,}', "Illegal trailing comma before end of object: line 1 column 7 (char 6)"],
    ["[1 2]", "Expecting ',' delimiter: line 1 column 4 (char 3)"],
    ["{1:2}", "Expecting property name enclosed in double quotes: line 1 column 2 (char 1)"],
    ['{"a" 1}', "Expecting ':' delimiter: line 1 column 6 (char 5)"],
    ['"abc', "Unterminated string starting at: line 1 column 1 (char 0)"],
    ['"a\tb"', "Invalid control character at: line 1 column 3 (char 2)"],
    ['"\\x"', "Invalid \\escape: line 1 column 2 (char 1)"],
    ['"\\u12"', "Invalid \\uXXXX escape: line 1 column 3 (char 2)"],
    ["1 2", "Extra data: line 1 column 3 (char 2)"],
    ["\ufeff1", "Unexpected UTF-8 BOM (decode using utf-8-sig): line 1 column 1 (char 0)"],
    ['[1,\n  2,\n"\ud83d\ude00" x]', "Expecting ',' delimiter: line 3 column 5 (char 13)"],
  ];
  for (const [text, msg] of cases) assert.throws(() => pyJsonParse(text), (e) => e instanceof JSONDecodeError && e.message === msg, JSON.stringify(text));
});

test("loads: a 4301-digit int is a ValueError, 9998 nested lists pass and 9999 raise RecursionError (limit 10000)", () => {
  assert.throws(() => pyJsonParse("1".repeat(4301)), (e) => e instanceof ValueError && !(e instanceof JSONDecodeError) && /Exceeds the limit \(4300 digits\)/.test(e.message));
  assert.equal(pyJsonParse("1".repeat(4300)), BigInt("1".repeat(4300)));
  assert.ok(pyJsonParse("[".repeat(9998) + "]".repeat(9998), 10000));
  assert.throws(() => pyJsonParse("[".repeat(9999) + "]".repeat(9999), 10000), (e) => e instanceof PyUncaught && e.type === "RecursionError");
});

test("readFile: strict UTF-8, universal newlines, a BOM stays", () => {
  assert.equal(pyJsonReadFile(Buffer.from('{"a":\r\n1}')) instanceof Map, true);
  assert.throws(() => pyJsonReadFile(Buffer.from('{"a":\r\n1,}')), (e) => e instanceof JSONDecodeError && e.message === "Illegal trailing comma before end of object: line 2 column 2 (char 7)");
  assert.throws(() => pyJsonReadFile(Buffer.from([0x22, 0xff, 0x22])), PyUnicodeDecodeError);
  assert.throws(() => pyJsonReadFile(Buffer.from("\ufeff{}")), (e) => e instanceof JSONDecodeError && /BOM/.test(e.message));
});

test("dumps: default and indent=2, ensure_ascii with surrogate pairs, empty containers", () => {
  const v = pyJsonParse('{"k": [1, 2.5, {}, [], "é\\ud83d\\ude00\\u007f\\n\\"", null, true]}');
  assert.equal(pyJsonDumps(v), '{"k": [1, 2.5, {}, [], "\\u00e9\\ud83d\\ude00\\u007f\\n\\"", null, true]}');
  assert.equal(pyJsonDumps(v, { indent: 2 }), '{\n  "k": [\n    1,\n    2.5,\n    {},\n    [],\n    "\\u00e9\\ud83d\\ude00\\u007f\\n\\"",\n    null,\n    true\n  ]\n}');
  assert.equal(pyJsonDumps(pyJsonParse("[NaN, -Infinity, 1e16, 1e-5, 100.0]")), "[NaN, -Infinity, 1e+16, 1e-05, 100.0]");
});

test("float repr and %g", () => {
  for (const [x, r] of [[1e16, "1e+16"], [1e15, "1000000000000000.0"], [0.0001, "0.0001"], [0.00001, "1e-05"], [1.5e300, "1.5e+300"], [-0, "-0.0"], [123456789.125, "123456789.125"]] as const) {
    assert.equal(pyFloatRepr(x), r);
  }
  assert.equal(pyFormatG(1234565n), "1.23456e+06");
  assert.equal(pyFormatG(0.5), "0.5");
  assert.equal(pyFormatG(100000), "100000");
  assert.equal(pyFormatG(1000000), "1e+06");
  assert.equal(pyFormatG(0.0001), "0.0001");
  assert.equal(pyFormatG(0.00001234), "1.234e-05");
  assert.equal(pyFormatG(2.5, 1), "2");
  assert.equal(pyFormatG(3.5, 1), "4");
  assert.equal(pyFormatG(999999.5), "1e+06");
});

test("equality, membership, truthiness, str and repr follow Python", () => {
  assert.equal(pyEq(true, 1n), true);
  assert.equal(pyEq(1n, 1), true);
  assert.equal(pyEq(true, 1), true);
  assert.equal(pyEq(1n, 1.5), false);
  assert.equal(pyEq(2n ** 80n, 2 ** 80), true);
  assert.equal(pyEq(2n ** 80n + 1n, 2 ** 80), false);
  assert.equal(pyEq("1", 1n), false);
  assert.equal(pyEq(null, false), false);
  assert.equal(pyEq(Number.NaN, Number.NaN), false);
  assert.equal(pyEq([Number.NaN], [Number.NaN]), true);
  assert.equal(pyEq(pyJsonParse('{"a": 1, "b": [true]}'), pyJsonParse('{"b": [1.0], "a": true}')), true);
  assert.equal(pyIn(1.0, [true]), true);
  assert.equal(pyIn("a", ["b", 1n]), false);
  assert.deepEqual([null, false, 0n, 0, "", [], new Map()].map(pyTruthy), [false, false, false, false, false, false, false]);
  assert.deepEqual([true, 1n, 0.1, Number.NaN, "0", [null], new Map([["a", null]])].map(pyTruthy), [true, true, true, true, true, true, true]);
  assert.equal(pyStr(true), "True");
  assert.equal(pyStr(null), "None");
  assert.equal(pyStr(1.0), "1.0");
  assert.equal(pyStr("it's"), "it's");
  assert.equal(pyValueRepr(["it's", 'q"', pyJsonParse('{"k": [NaN, 1e22]}')]), "[\"it's\", 'q\"', {'k': [nan, 1e+22]}]");
});

// ---------------------------------------------------------------------------------------------------------------------------------- against Python

const MALFORMED = [
  "", " ", "[", "{", "[ ", "[1", "[1,", "[1,]", "{\"a\"", "{\"a\":", "{\"a\":1", "{\"a\":1,}", "{\"a\":1,\n  }", "\"abc", "\"\\u12\"", "\"\\ud800\\u12\"", "nul", "01", "-",
  "1e", "1.e5", "[1 2]", "\ufeff1", "\"a\tb\"", "{1:2}", "\"\\x\"", "\"\\u00zz\"", "\"\\ud800\\uzzzz\"", "[1,\n  2,]", "\"\\u1234", "\"\\", "[\"a\"", "tru", "-I", "-Infinit",
  "NaN1", "Infinity", "-Infinity", "-NaN", "{\"a\":NaN}", "[1.5e]", "[1.5e+]", "[1e+5]", "[0.]", "[.5]", "[+1]", "{\"a\":1 \"b\":2}", "[]]", "{}}", "\"\\ud800\\udc00\"",
  "\"\\ud800\"", "\"\\udc00\\ud800\"", "[1,\n  2,\n\"\ud83d\ude00\" x]", "\"\\ud83d\\ude00x\"", "\u00a01", "\u000b1", "1\u2028", "[1,\r\n2\r\n3]", "{\"a\":\"\ud83d\ude00\",\n\"b\" x}",
];

test("loads agrees with Python on malformed and edge texts (value repr or exact error text)", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const answers = pyBatch(py, { file: HELPERS, func: "json_loads_text", inputs: MALFORMED });
  // CPython fixed an off-by-one of its C scanner (a `\uXXXX` escape or surrogate pair that ends exactly at the end of the text is "Unterminated string", not
  // "Invalid \uXXXX escape"): 3.15 and the 3.13 patch releases after it (CI's 3.13.17) answer the first, older patch releases the second. The port follows the
  // fixed scanner; a live Python of the older kind is compared without the texts that end that way.
  const legacy = pyBatch(py, { file: HELPERS, func: "json_loads_text", inputs: ['"\\u1234'] })[0] as { ok: string };
  const skip = (s: string): boolean => legacy.ok.startsWith("err:Invalid") && /\\u[0-9a-fA-F]{4}$/.test(s);
  const keep = MALFORMED.map((s, i) => i).filter((i) => !skip(MALFORMED[i]!));
  assert.deepEqual(keep.map((i) => answers[i]), keep.map((i) => ({ ok: loadsText(MALFORMED[i]!) })));
  assert.equal(loadsText('"\\u1234'), "err:Unterminated string starting at: line 1 column 1 (char 0)");
  assert.equal(loadsText('"\\ud800\\udc00'), "err:Unterminated string starting at: line 1 column 1 (char 0)");
  assert.equal(loadsText('"\\u123'), "err:Invalid \\uXXXX escape: line 1 column 3 (char 2)");
});

/** Compact JSON text of a random tree: random doubles of every magnitude, big ints, integer-like and duplicate keys, escapes and non-BMP text. */
function randomText(rnd: () => number, depth: number): string {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const scalar = (): string => {
    switch (Math.floor(rnd() * 8)) {
      case 0: {
        const b = new DataView(new ArrayBuffer(8));
        b.setUint32(0, Math.floor(rnd() * 2 ** 32));
        b.setUint32(4, Math.floor(rnd() * 2 ** 32));
        const x = b.getFloat64(0);
        return Number.isFinite(x) ? String(x) : "0.5";
      }
      case 1: return String(Math.floor((rnd() - 0.5) * 2 ** 40));
      case 2: return `${rnd() < 0.5 ? "-" : ""}${Math.floor(rnd() * 9) + 1}${"0123456789".repeat(1 + Math.floor(rnd() * 4))}`;
      case 3: return pick(["1.0", "1e2", "1E+2", "-0.0", "0.1", "1e-7", "123456789012345678", "1.7976931348623157e308", "5e-324", "1e999", "NaN", "Infinity", "-Infinity", "1e16", "1e15"]);
      case 4: return pick(["true", "false", "null"]);
      case 5: return `"${pick(["", "a", "é", "\\u00e9", "\\ud83d\\ude00", "😀", "\\n\\t\\\\\\\"\\/", "\\u0000\\u001f\\u007f", "中文", "\\ud800", "\\udc00x", "a\\u0020b"])}"`;
      case 6: return pick(["0", "-1", "7"]);
      default: return pick(["2", "10", "0.5", "-3.25"]);
    }
  };
  const gen = (d: number): string => {
    if (d >= depth || rnd() < 0.35) return scalar();
    const n = Math.floor(rnd() * 4);
    if (rnd() < 0.5) return `[${Array.from({ length: n }, () => gen(d + 1)).join(",")}]`;
    return `{${Array.from({ length: n }, () => `${pick(['"a"', '"b"', '"2"', '"1"', '"é"', '"😀"', '"a"', '"10"', '"\\u00e9"'])}:${gen(d + 1)}`).join(",")}}`;
  };
  return gen(0);
}

test("loads, dumps and repr agree with Python on 600 random trees", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const rnd = mulberry32(8);
  const texts = Array.from({ length: 600 }, () => randomText(rnd, 3));
  const loaded = pyBatch(py, { file: HELPERS, func: "json_loads_text", inputs: texts });
  assert.deepEqual(loaded, texts.map((s) => ({ ok: loadsText(s) })));
  const dumped = pyBatch(py, { file: HELPERS, func: "json_dumps_loaded", inputs: texts });
  assert.deepEqual(
    dumped,
    texts.map((s) => {
      const v = pyJsonParse(`[${s}]`);
      return { ok: `${pyJsonDumps(v)}\n${pyJsonDumps(v, { indent: 2 })}` };
    }),
  );
  assert.ok(loaded.filter((a) => "ok" in a && !String(a.ok).startsWith("err:")).length > 500, "most random trees are valid");
});

test("%g agrees with Python on random floats, ints and precisions", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const rnd = mulberry32(80);
  const inputs: string[] = [];
  const mine: string[] = [];
  const add = (text: string, v: bigint | number, p: number | null): void => {
    inputs.push(p === null ? text : `${text}|${p}`);
    mine.push(pyFormatG(v, p ?? 6));
  };
  for (let k = 0; k < 400; k++) {
    const b = new DataView(new ArrayBuffer(8));
    b.setUint32(0, Math.floor(rnd() * 2 ** 32));
    b.setUint32(4, Math.floor(rnd() * 2 ** 32));
    const x = b.getFloat64(0);
    if (!Number.isFinite(x)) continue;
    add(String(x), x, rnd() < 0.5 ? null : 1 + Math.floor(rnd() * 12));
    const small = (Math.round((rnd() - 0.5) * 10 ** Math.floor(rnd() * 9)) / 10 ** Math.floor(rnd() * 5)) || 0;
    add(String(small), small, 1 + Math.floor(rnd() * 8));
  }
  for (const [text, v] of [["1234565", 1234565n], ["2.5", 2.5], ["0.5", 0.5], ["999999.5", 999999.5], ["9.9999995", 9.9999995], ["1000000", 1000000n]] as const) {
    add(text, v, null);
    add(text, v, 1);
    add(text, v, 3);
  }
  const answers = pyBatch(py, { file: HELPERS, func: "format_g_text", inputs });
  assert.deepEqual(answers, mine.map((m) => ({ ok: m })));
});
