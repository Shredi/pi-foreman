import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import * as compat from "../fsroot-compat.ts";
import * as hookio from "../hookio.ts";
import * as args from "../ledgerargs.ts";
import { createFileRoot, throwingFetch, throwingSpawner } from "../paritykit.ts";
import { defaultSpawner } from "../spawn.ts";
import { needPython, runLive } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const intParser = (): args.Parser => {
  const p = new args.Parser("probe");
  p.addOption(["--count"], { kind: "store", dest: "count", nargs: null, default: 10n, type: args.pyIntArg });
  p.addPositional("value", null).type = args.pyIntArg;
  return p;
};

test("defaultSpawner omits signal on normal exit", async () => {
  const res = await defaultSpawner(process.execPath, ["-e", "process.exit(3)"], { timeoutMs: 5000 });
  assert.equal(res.code, 3);
  assert.equal("signal" in res, false);
});

test("defaultSpawner preserves SIGKILL on close", { skip: process.platform === "win32" }, async () => {
  const res = await defaultSpawner(process.execPath, ["-e", "process.kill(process.pid, 'SIGKILL')"], { timeoutMs: 5000 });
  assert.equal(res.code, null);
  assert.equal(res.signal, "SIGKILL");
});

test("typed argparse values preserve Python integers through 4300 decimal digits", () => {
  const p = intParser();
  const digits400 = "8".repeat(400);
  const digits4300 = "9".repeat(4300);
  assert.deepEqual([...p.parseArgs(["--count", "-12", "٣_٤"])], [["count", -12n], ["value", 34n]]);
  assert.deepEqual([...p.parseArgs([`--count=${digits400}`, digits4300])], [["count", BigInt(digits400)], ["value", BigInt(digits4300)]]);
});

test("invalid typed argparse values and help use LF-only ArgExit", () => {
  const p = intParser();
  const tooLong = "9".repeat(4301);
  for (const [argv, action, repr] of [
    [["--count", "1.5", "1"], "--count", "'1.5'"],
    [["x'y\nz\t"], "value", `"x'y\\nz\\t"`],
    [[tooLong], "value", `'${tooLong}'`],
  ] as const) {
    assert.throws(() => p.parseArgs([...argv]), (e: unknown) => {
      assert.ok(e instanceof args.ArgExit);
      assert.equal(e.code, 2);
      assert.equal(e.stdout, "");
      assert.equal(e.stderr, `usage: probe [-h] [--count COUNT] value\nprobe: error: argument ${action}: invalid int value: ${repr}\n`);
      return true;
    });
  }
  assert.throws(() => p.parseArgs(["--help"]), (e: unknown) => {
    assert.ok(e instanceof args.ArgExit);
    assert.equal(e.code, 0);
    assert.equal(e.stderr, "");
    assert.ok(e.stdout.endsWith("\n") && !e.stdout.includes("\r"));
    return true;
  });
});

test("typed argparse errors match CPython repr and usage", async (t) => {
  const python = await needPython(t);
  if (!python) return;
  const raw = "x'y\nz\t";
  const py = spawnSync(python.executable, ["-I", "-c", "import argparse\np = argparse.ArgumentParser(prog='probe')\np.add_argument('--count', type=int)\np.add_argument('value', type=int)\np.parse_args()", raw], { encoding: "utf8" });
  assert.equal(py.status, 2, py.stderr);
  assert.throws(() => intParser().parseArgs([raw]), (e: unknown) => {
    assert.ok(e instanceof args.ArgExit);
    assert.equal(e.stderr, py.stderr.replace(/\r\n/g, "\n"));
    return true;
  });
});

test("pyTextLines translates every LF at the Windows text boundary", () => {
  const input = "first\r\nsecond\nlast\r";
  assert.equal(hookio.pyTextLines(input, "win32"), "first\r\r\nsecond\r\nlast\r");
  assert.equal(hookio.pyTextLines(input, "linux"), input);
  assert.equal(hookio.pyTextLines(input, "darwin"), input);
});

test("envGet prefers exact keys and falls back to the first folded key on Windows", () => {
  const env = { Path: "first", path: "second", PATH: "", Pathext: ".EXE", ComSpec: "cmd.exe" };
  assert.equal(hookio.envGet(env, "PATH", "win32"), "");
  assert.equal(hookio.envGet(env, "pAtH", "win32"), "first");
  assert.equal(hookio.envGet(env, "PATHEXT", "win32"), ".EXE");
  assert.equal(hookio.envGet(env, "COMSPEC", "win32"), "cmd.exe");
  assert.equal(hookio.envGet(env, "Path", "linux"), "first");
  assert.equal(hookio.envGet(env, "PATHEXT", "linux"), undefined);
  assert.equal(hookio.envGet(env, "COMSPEC", "darwin"), undefined);
});

test("runLive injects fetch, spawn and packageRoot only when supplied", async (t) => {
  const python = await needPython(t);
  if (!python) return;
  const fetchStub: typeof fetch = async () => new Response("http");
  const spawnStub = async () => ({ code: 0, stdout: "child", stderr: "", timedOut: false });
  const [overridden] = await runLive(python, {
    python: { code: "import sys; sys.stdout.write('http child package')" },
    fetch: fetchStub,
    spawn: spawnStub,
    packageRoot: "package",
    files: { "package/marker": "package" },
    async main(_argv, io) {
      const http = await (await io.fetch("http://localhost/")).text();
      const child = await io.spawn("stub", [], { timeoutMs: 100 });
      const marker = io.fs.readFile(`${io.packageRoot}/marker`).toString("utf8");
      return { exit: 0, stdout: `${http} ${child.stdout} ${marker}`, stderr: "" };
    },
  });
  assert.deepEqual(overridden?.ts.stdout, "http child package");
  const [plain] = await runLive(python, {
    python: { code: "pass" },
    async main(_argv, io) {
      assert.equal(io.fetch, throwingFetch);
      assert.equal(io.spawn, throwingSpawner);
      assert.equal("packageRoot" in io, false);
      return { exit: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(plain?.ts.exit, 0, plain?.ts.stderr);
});

test("compat helpers delegate, and missing members validate paths before falling back", (t) => {
  const dir = mkTestTmp("pf-step12-compat-");
  t.after(() => rmTestTmp(dir));
  const root = createFileRoot(dir);
  const delegated = {
    ...root,
    mode: (p: string) => p === "." ? 0o700 : null,
    chmod: t.mock.fn(),
    statfs: (p: string) => p === "." ? { bavail: 20, bsize: 4 } : null,
    isExecutable: (p: string) => p === "tool",
    symlink: t.mock.fn(),
  };
  assert.equal(compat.mode(delegated, "."), 0o700);
  compat.chmod(delegated, ".", 0o755);
  assert.deepEqual(delegated.chmod.mock.calls[0]?.arguments, [".", 0o755]);
  assert.deepEqual(compat.statfs(delegated, "."), { bavail: 20, bsize: 4 });
  assert.equal(compat.isExecutable(delegated, "tool"), true);
  compat.symlink(delegated, "target", "link");
  assert.deepEqual(delegated.symlink.mock.calls[0]?.arguments, ["target", "link"]);
  delete root.mode;
  delete root.chmod;
  delete root.statfs;
  delete root.isExecutable;
  delete root.symlink;
  assert.equal(compat.mode(root, "."), null);
  assert.doesNotThrow(() => compat.chmod(root, ".", 0o755));
  assert.equal(compat.statfs(root, "."), null);
  assert.equal(compat.isExecutable(root, "tool"), false);
  assert.throws(() => compat.symlink(root, "target", "link"), /cannot copy symlinks/);
  for (const fn of [compat.mode, (fs: compat.CompatRoot, p: string) => compat.chmod(fs, p, 0o755), compat.statfs, compat.isExecutable,
    (fs: compat.CompatRoot, p: string) => compat.symlink(fs, "target", p)]) {
    assert.throws(() => fn(root, "../escape"), /outside the sandbox/);
  }
});
