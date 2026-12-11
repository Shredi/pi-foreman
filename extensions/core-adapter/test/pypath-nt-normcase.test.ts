// The win32 branch of pypath's nt.normcase against Windows CPython's `ntpath.normcase` (LCMapStringEx, invariant locale, LCMAP_LOWERCASE).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { needPython } from "./_parity.ts";
import { pyPathFor } from "../pypath.ts";

test("the nt lowering keeps the characters Windows keeps (Kelvin sign, İ, Ohm sign) and lowers the rest", () => {
  const nt = pyPathFor("win32");
  // On a non-Windows host this is the str.lower() branch, so the Windows table is only reached through process.platform: assert the pure parts here.
  if (process.platform !== "win32") {
    assert.equal(nt.normcase("ABC/Ü"), "abc\\ü");
    return;
  }
  assert.equal(nt.normcase("KELVIN/ß"), "Kelvin\\ß");
  assert.equal(nt.normcase("İx"), "İx");
  assert.equal(nt.normcase("Ω"), "Ω");
  assert.equal(nt.normcase("ΑΣ"), "ας".replace("ς", "σ"));
});

test("win32 only: nt.normcase agrees with live ntpath.normcase on every BMP code point (the failure prints the whole diff list)", { skip: process.platform !== "win32" && "needs the Windows ntpath" }, async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const code = [
    "import sys, json, ntpath",
    "out = []",
    "for cp in range(0x10000):",
    "    if 0xD800 <= cp <= 0xDFFF: continue",
    "    c = chr(cp)",
    "    out.append([cp, ntpath.normcase(c)])",
    "sys.stdout.write(json.dumps(out))",
  ].join("\n");
  const r = spawnSync(py.executable, ["-I", "-c", code], { encoding: "utf8", maxBuffer: 1 << 26, env: { SystemRoot: process.env.SystemRoot ?? "" } });
  assert.equal(r.status, 0, r.stderr);
  const nt = pyPathFor("win32");
  const diffs: string[] = [];
  for (const [cp, want] of JSON.parse(r.stdout) as [number, string][]) {
    const got = nt.normcase(String.fromCodePoint(cp));
    if (got !== want) diffs.push(`U+${cp.toString(16).toUpperCase().padStart(4, "0")} port=${JSON.stringify(got)} python=${JSON.stringify(want)}`);
  }
  assert.deepEqual(diffs, [], `${diffs.length} code points differ:\n${diffs.join("\n")}`);
});
