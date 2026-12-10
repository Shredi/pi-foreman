// Sweep of the decimal digit table (DECIMAL_DIGIT_RUNS in pytext.ts) against real Python: for every code point, `int(chr)` and `float(chr)` accept exactly what pyIntParse and
// pyFloat accept, with the same value. The table is CPython 3.13's (Unicode 15.1.0); another unidata_version skips the sweep.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { pyFloat } from "../pyjson.ts";
import { DECIMAL_DIGIT_RUNS, pyIntParse } from "../pytext.ts";
import { needPython } from "./_parity.ts";

const PROBE = [
  "import sys,json,unicodedata",
  "ints=[];floats=[]",
  "for c in range(0x110000):",
  "  if 0xD800<=c<=0xDFFF: continue",
  "  ch=chr(c)",
  "  try: ints.append([c,int(ch)])",
  "  except ValueError: pass",
  "  try: floats.append([c,float(ch)])",
  "  except ValueError: pass",
  "print(json.dumps({'ver':unicodedata.unidata_version,'ints':ints,'floats':floats}))",
].join("\n");

describe("decimal digit table", () => {
  test("680 digits in 64 runs of whole sets of ten (CPython 3.13, Unicode 15.1.0)", () => {
    assert.equal(DECIMAL_DIGIT_RUNS.reduce((n, [a, b]) => n + b - a + 1, 0), 680);
    for (const [a, b] of DECIMAL_DIGIT_RUNS) assert.equal((b - a + 1) % 10, 0);
    assert.equal(pyIntParse("\u{11BF1}"), null);
    assert.equal(pyIntParse("\u{11BF2}\u{11BF2}"), null);
    assert.throws(() => pyFloat("\u{11BF1}"));
  });

  test("every code point: int() and float() of the single character answer as pyIntParse and pyFloat", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const r = spawnSync(py.executable, ["-X", "utf8", "-I", "-c", PROBE], { encoding: "utf8", maxBuffer: 1 << 28 });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { ver: string; ints: [number, number][]; floats: [number, number][] };
    if (out.ver !== "15.1.0") {
      t.skip(`the interpreter's unicodedata.unidata_version is ${out.ver}, the table is Unicode 15.1.0 (CPython 3.13)`);
      return;
    }
    const wantInt = new Map(out.ints);
    const wantFloat = new Map(out.floats);
    const diffs: string[] = [];
    for (let c = 0; c < 0x110000; c++) {
      const ch = String.fromCodePoint(c);
      const i = c >= 0xd800 && c <= 0xdfff ? null : pyIntParse(ch);
      const w = wantInt.get(c);
      if ((i === null) !== (w === undefined) || (i !== null && Number(i) !== w)) diffs.push(`int U+${c.toString(16)}: ${i} vs ${w}`);
      let f: number | null = null;
      try {
        f = pyFloat(ch);
      } catch {
        f = null;
      }
      const wf = wantFloat.get(c);
      if ((f === null) !== (wf === undefined) || (f !== null && !Object.is(f, wf) && !(Number.isNaN(f) && wf === undefined))) diffs.push(`float U+${c.toString(16)}: ${f} vs ${wf}`);
    }
    assert.deepEqual(diffs.slice(0, 20), []);
  });
});
