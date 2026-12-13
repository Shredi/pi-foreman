import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { needPython } from "./_parity.ts";
import { pyBatch } from "./_parity-fuzz.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const MODULE = [
  "import helper_mod",
  "def echo(s):",
  "    return s",
  "def pair(s):",
  "    return (s, len(s))",
  "def boom(s):",
  "    if s == 'v': raise ValueError('x')",
  "    if s == 'k': raise KeyError(s)",
  "    print('noise on stdout')",
  "    return {1, 2} if s == 's' else (float('nan') if s == 'n' else helper_mod.TWICE * len(s))",
].join("\n");

const REPO = path.resolve(import.meta.dirname, "..", "..", "..");

test("pyBatch returns values, lists for tuples, repr for non-JSON values and exception types", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = mkTestTmp("pf-bridge-");
  t.after(() => rmTestTmp(dir));
  fs.writeFileSync(path.join(dir, "helper_mod.py"), "TWICE = 2\n");
  const file = path.join(dir, "target_mod.py");
  fs.writeFileSync(file, MODULE);
  const inputs = ["a\r\nb", " \u0000", "", "\ud800x"];
  assert.deepEqual(pyBatch(py, { file, func: "echo", inputs }), inputs.map((s) => ({ ok: s })));
  assert.deepEqual(pyBatch(py, { file, func: "pair", inputs: ["ab"] }), [{ ok: ["ab", 2] }]);
  assert.deepEqual(pyBatch(py, { file, func: "boom", inputs: ["v", "k", "s", "n", "abc"] }), [{ exc: "ValueError" }, { exc: "KeyError" }, { repr: "{1, 2}" }, { repr: "nan" }, { ok: 6 }]);
});

test("pyBatch throws on a missing function", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = mkTestTmp("pf-bridge-");
  t.after(() => rmTestTmp(dir));
  const file = path.join(dir, "m.py");
  fs.writeFileSync(file, "x = 1\n");
  assert.throws(() => pyBatch(py, { file, func: "nope", inputs: ["a"] }), /python exited/);
});

test("without the key no cover dir is created; with it a cover file names the module's hit lines", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = mkTestTmp("pf-bridge-cover-");
  const key = path.join(dir, "cover");
  const outside = process.env.PI_FOREMAN_PARITY_COVER;
  t.after(() => {
    rmTestTmp(dir);
    if (outside === undefined) delete process.env.PI_FOREMAN_PARITY_COVER;
    else process.env.PI_FOREMAN_PARITY_COVER = outside;
  });
  const file = path.join(REPO, "scripts", "safe_ops.py");
  const inputs = ["token=ghp_" + "a".repeat(20), "https://user:pw@host/x", "plain"];
  delete process.env.PI_FOREMAN_PARITY_COVER;
  const plain = pyBatch(py, { file, func: "redact", inputs });
  assert.equal(fs.existsSync(key), false);
  process.env.PI_FOREMAN_PARITY_COVER = key;
  const covered = pyBatch(py, { file, func: "redact", inputs });
  assert.deepEqual(covered, plain);
  assert.deepEqual(plain, [{ ok: "token=***" }, { ok: "https://***@host/x" }, { ok: "plain" }]);
  const files = fs.readdirSync(key).filter((n) => /^\d+-\d+\.json$/.test(n));
  assert.equal(files.length, 1);
  const data = JSON.parse(fs.readFileSync(path.join(key, files[0]), "utf8")) as Record<string, number[]>;
  assert.deepEqual(Object.keys(data), [fs.realpathSync(file)], "only the target module is counted, not the bridge file");
  const lines = Object.values(data)[0]!;
  assert.ok(lines.length > 0);
  const src = fs.readFileSync(file, "utf8").split("\n");
  const redactLine = src.findIndex((l) => l.startsWith("def redact(")) + 1;
  assert.ok(lines.includes(redactLine + 2), "the loop body of redact ran");
});

test("pyBatch retries once after a timeout and names the timeout when the retry stalls too", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = mkTestTmp("pf-bridge-retry-");
  t.after(() => rmTestTmp(dir));
  const marker = path.join(dir, "stalled");
  // the module stalls on its first load only (a marker file), like a runner that hangs one process
  const once = path.join(dir, "once_mod.py");
  fs.writeFileSync(once, `import os, time\nm = ${JSON.stringify(marker)}\nif not os.path.exists(m):\n    open(m, 'w').close()\n    time.sleep(60)\ndef echo(s):\n    return s\n`);
  assert.deepEqual(pyBatch(py, { file: once, func: "echo", inputs: ["a"], timeoutMs: 4000 }), [{ ok: "a" }]);
  const always = path.join(dir, "always_mod.py");
  fs.writeFileSync(always, "import time\ntime.sleep(60)\ndef echo(s):\n    return s\n");
  assert.throws(() => pyBatch(py, { file: always, func: "echo", inputs: ["a"], timeoutMs: 1500 }), /timed out twice \(timeout 1500 ms each\)/);
});
