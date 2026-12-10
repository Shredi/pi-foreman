// The two hook ports of step 05 (ledger-guard-write.ts, ledger-bind.ts) beyond live parity: the io-only check (no fs, child process or network reach but `io`),
// that every file look goes through `io.fs.realpath` / `io.fs.isFile` (a wrapped root counts the calls), the latency of the guard on a large ledger against Python
// and the 5 s guard timeout, and the Python value model (pyjson, pypath) against Python.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { main as bindMain } from "../ledger-bind.ts";
import { main as guardMain } from "../ledger-guard-write.ts";
import { pyFloatRepr, pyJsonDumps, pyJsonLoadExact } from "../pyjson.ts";
import { pyPathFor } from "../pypath.ts";
import { GUARD_TIMEOUT_MS } from "../runguard.ts";
import { checkPortFile, createFileRoot, guardedIo, needPython, throwingSpawner, type FileRoot } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const PORT_FILES = ["ledger-guard-write.ts", "ledger-bind.ts", "hookio.ts", "pyjson.ts", "pypath.ts", "pyshlex.ts"].map((f) => path.resolve(import.meta.dirname, "..", f));
const SCRIPTS = path.resolve(import.meta.dirname, "..", "..", "..", "core", "scripts");

function sandbox() {
  const base = fs.realpathSync.native(mkTestTmp("hooks-"));
  fs.mkdirSync(path.join(base, ".workflow"));
  fs.mkdirSync(path.join(base, "tmp"));
  fs.writeFileSync(path.join(base, ".workflow", "LEDGER-a.md"), "- [ ] 1. a\n");
  return { base, done: () => rmTestTmp(base) };
}

describe("io-only (the ports reach the outside only through io)", () => {
  test("the port files import no fs, child_process or network module and call no global fetch (kit: checkPortFile)", () => {
    for (const file of PORT_FILES) assert.deepEqual(checkPortFile(file), [], file);
  });
  test("spawn and fetch of the io the tests hand a port throw", async () => {
    const f = sandbox();
    try {
      const io = guardedIo(f.base);
      await assert.rejects(io.spawn("echo", [], {} as never), /spawn outside io/);
      await assert.rejects(io.fetch("http://example.invalid"), /fetch outside io/);
      assert.equal(typeof throwingSpawner, "function");
    } finally {
      f.done();
    }
  });
  test("a run with a ledger path outside the sandbox root never touches it: the guard fails closed (denies), the file is not read", async () => {
    const f = sandbox();
    try {
      const outside = fs.realpathSync.native(mkTestTmp("hooks-out-"));
      fs.mkdirSync(path.join(outside, ".workflow"));
      const target = path.join(outside, ".workflow", "LEDGER-z.md");
      fs.writeFileSync(target, "- [ ] 1. z\n");
      try {
        const stdin = JSON.stringify({ session_id: "s", tool_name: "Write", tool_input: { file_path: target, content: "x" } });
        const r = await guardMain([], { ...guardedIo(f.base), stdin, env: { TMPDIR: path.join(f.base, "tmp") } });
        assert.equal(r.exit, 0);
        assert.match(r.stdout, /"permissionDecision": "deny".*outside the root the harness can read/);
        assert.equal(fs.readFileSync(target, "utf8"), "- [ ] 1. z\n");
      } finally {
        rmTestTmp(outside);
      }
    } finally {
      f.done();
    }
  });
  test("both ports look at files through io.fs.realpath and io.fs.isFile (a wrapped root sees the calls)", async () => {
    const f = sandbox();
    try {
      const real = createFileRoot(f.base, { cwd: f.base });
      const calls: string[] = [];
      const root: FileRoot = {
        ...real,
        realpath(p) {
          calls.push(`realpath ${path.basename(p)}`);
          return real.realpath(p);
        },
        isFile(p) {
          calls.push(`isFile ${path.basename(p)}`);
          return real.isFile(p);
        },
      };
      const env = { TMPDIR: path.join(f.base, "tmp") };
      const stdin = JSON.stringify({ session_id: "s", tool_name: "Write", tool_input: { file_path: ".workflow/LEDGER-a.md", content: "x" } });
      await guardMain([], { ...guardedIo(f.base), fs: root, stdin, env });
      assert.ok(calls.some((c) => c.startsWith("realpath LEDGER-a")), calls.join(","));
      assert.ok(calls.some((c) => c.startsWith("isFile LEDGER-a")), calls.join(","));
      calls.length = 0;
      await bindMain([], { ...guardedIo(f.base), fs: root, stdin, env: { ...env, FABLE_ORCH_SESSION_BINDING: "1" } });
      assert.ok(calls.some((c) => c.startsWith("realpath LEDGER-a")) && calls.some((c) => c.startsWith("isFile LEDGER-a")), calls.join(","));
    } finally {
      f.done();
    }
  });
});

describe("latency: the guard on a large ledger stays far below the 5 s guard timeout", () => {
  test("20000-line ledger: TS main in well under the timeout; Python's time recorded for comparison", async (t) => {
    const f = sandbox();
    try {
      const lines: string[] = [];
      for (let i = 1; i <= 20000; i++) lines.push(`- [ ] ${i}. ${"item text ".repeat(20)}`);
      const old = lines.join("\n") + "\n";
      fs.writeFileSync(path.join(f.base, ".workflow", "LEDGER-a.md"), old);
      fs.writeFileSync(path.join(f.base, "tmp", "fable-orch-model-s.json"), JSON.stringify({ ledger: "other.md" }));
      const stdin = JSON.stringify({ session_id: "s", tool_name: "Write", tool_input: { file_path: ".workflow/LEDGER-a.md", content: old + `- [ ] 20001. ${"y".repeat(1200)}\n` } });
      const env = { TMPDIR: path.join(f.base, "tmp"), FABLE_ORCH_METRICS: "0" };
      const t0 = performance.now();
      const r = await guardMain([], { ...guardedIo(f.base), stdin, env });
      const tsMs = performance.now() - t0;
      assert.match(r.stdout, /item 20001 would be/);
      assert.ok(tsMs < GUARD_TIMEOUT_MS / 2, // the contract is the 5 s guard timeout; a clear margin under it holds up under parallel test load (302 ms alone, 1103 ms loaded)
         `TS guard took ${tsMs.toFixed(0)} ms`);
      const py = await needPython(t);
      if (!py) return;
      const p0 = performance.now();
      const pr = spawnSync(py.executable, ["-I", path.join(SCRIPTS, "ledger_guard_write.py")], { input: stdin, env: { ...env, PATH: process.env.PATH ?? "" }, cwd: f.base, encoding: "utf8" });
      const pyMs = performance.now() - p0;
      assert.equal(pr.stdout, r.stdout.replace(new RegExp(f.base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"), f.base));
      console.log(`guard latency, 20000-line ledger: ts ${tsMs.toFixed(0)} ms, python ${pyMs.toFixed(0)} ms (timeout ${GUARD_TIMEOUT_MS} ms)`);
    } finally {
      f.done();
    }
  });
});

describe("pyjson and pypath against Python", () => {
  const VALUES = ['{"a": 1}', "[1, 2.5, 1e22, 1e-7, 0.1, -0.0, 123456789012345678901234567890, null, true, false]", '{"é": "日😀\\u0000\\u007f\\ud800"}', "[1e16, 1e15, 123456.789e3, 5e-324, 1.7976931348623157e308, 0.0001, 0.00001]", "[NaN, Infinity, -Infinity]", '{"a": {"b": [[], {}, [[]]]}}'];
  test("json.dumps(json.loads(x)) agrees", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const r = spawnSync(py.executable, ["-I", "-c", "import sys, json\nsys.stdout.write(json.dumps([json.dumps(json.loads(x)) for x in json.load(sys.stdin)]))"], { input: JSON.stringify(VALUES), encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const expected = JSON.parse(r.stdout) as string[];
    VALUES.forEach((v, i) => assert.equal(pyJsonDumps(pyJsonLoadExact(v)), expected[i], v));
  });
  test("repr(float) agrees", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const xs = [0.1, 1, 100, 1e15, 1e16, 1.5e16, 123456789.123, 1e-4, 1e-5, 1.2345e-7, 5e-324, 1.7976931348623157e308, 2 ** 53, 0.30000000000000004, 1 / 3];
    const r = spawnSync(py.executable, ["-I", "-c", "import sys, json\nsys.stdout.write(json.dumps([repr(float(x)) for x in json.load(sys.stdin)]))"], { input: JSON.stringify(xs), encoding: "utf8" });
    const expected = JSON.parse(r.stdout) as string[];
    xs.forEach((x, i) => assert.equal(pyFloatRepr(x), expected[i], String(x)));
  });
  test("os.path.basename, dirname, isabs, join, normcase, expanduser of posixpath and ntpath agree", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const inputs = ["", "a", "/", "//", "a/b", "a/b/", "/a//b", "C:\\x\\y", "C:x", "c:/X/Y.md", "\\\\srv\\sh\\f", "a\\b/c", "~", "~/x", "~\\x", ".workflow/LEDGER-a.md", "/tmp/.WorkFlow/", "é/ü", "İx\\Y", "\u212AELVIN/ß", "ΑΣ", "~x"];
    const code = [
      "import sys, json, posixpath, ntpath",
      "out = {}",
      "xs = json.load(sys.stdin)",
      "for name, m in (('posix', posixpath), ('nt', ntpath)):",
      "    out[name] = [[m.basename(x), m.dirname(x), m.isabs(x), m.join(x, 'z'), m.join('q', x), m.normcase(x), m.expanduser(x)] for x in xs]",
      "sys.stdout.write(json.dumps(out))",
    ].join("\n");
    // the live Python of the host is the oracle: on a Windows host ntpath.normcase is the LCMapStringEx branch (no table made on another OS stands in for it)
    const env = { HOME: "/h/me", USERPROFILE: "C:\\Users\\me", USERNAME: "me", ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot ?? "" } : {}) };
    const r = spawnSync(py.executable, ["-I", "-c", code], { input: JSON.stringify(inputs), encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    const expected = JSON.parse(r.stdout) as Record<string, unknown[][]>;
    for (const [name, platform] of [["posix", "linux"], ["nt", "win32"]] as const) {
      const px = pyPathFor(platform);
      inputs.forEach((x, i) => assert.deepEqual([px.basename(x), px.dirname(x), px.isabs(x), px.join(x, "z"), px.join("q", x), px.normcase(x), px.expanduser(x, env)], expected[name]![i], `${name} ${JSON.stringify(x)}`));
    }
  });
});
