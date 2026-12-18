import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { npmCiReason } from "../../../setup.mjs";
import { main as pressure } from "../foreman-pressure.ts";
import { main as update } from "../foreman-update-check.ts";
import { main as worktree, whichNpm } from "../foreman-worktree-setup.ts";
import { main as banner } from "../make-banner.ts";
import { pyPathPredicate } from "../hookio.ts";
import { guardedIo } from "../paritykit.ts";
import { pyPathFor } from "../pypath.ts";
import { defaultSpawner } from "../spawn.ts";
import { needPython, runLive, type LiveCase } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";
const flags = [["-X", "utf8", "-E", "-s"], ["-E", "-s"]];
const script = (name: string) => path.resolve(import.meta.dirname, "../../../scripts", `${name}.py`);
function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(mkTestTmp("pf-step12-"));
  t.after(() => rmTestTmp(dir));
  return { dir, io: guardedIo(dir, { packageRoot: dir, env: { HOME: dir, PI_CODING_AGENT_DIR: dir, PATH: "" } }) };
}

// The lock includes the default unpinned package so no registry transport is needed.
const lock = (name: string) => JSON.stringify({ packages: [name, "pi-claude-bridge"].map((n) => ({ name: n, version: "github:fixture/fixture" })) });

test("strict realpath is one-argument; raw realpath is a distinct contained operation", { skip: win }, (t) => {
  const { dir, io } = fixture(t);
  io.fs.symlink!("a\udcffb", "local");
  io.fs.symlink!("../a\udcffb", "escape");
  assert.equal(io.fs.realpath.length, 1);
  assert.throws(() => io.fs.realpath("local"), /not valid UTF-8/);
  assert.equal(io.fs.realpathRaw!("local"), path.join(dir, "a\udcffb"));
  assert.throws(() => io.fs.realpathRaw!("escape"), /outside the sandbox/);
});

test("path predicates miss unencodable entries without masking sandbox refusals", { skip: win }, (t) => {
  const { dir, io } = fixture(t);
  fs.symlinkSync(path.dirname(dir), path.join(dir, "escape"));
  for (const probe of [(p: string) => io.fs.exists(p), (p: string) => io.fs.lexists!(p), (p: string) => io.fs.isDir!(p),
    (p: string) => io.fs.isFile(p), (p: string) => io.fs.isExecutable!(p), (p: string) => io.fs.readlink!(p) !== null]) {
    const predicate = (p: string) => pyPathPredicate(() => probe(p), false);
    for (const p of ["a\ud800b", "a\udcffb"]) {
      assert.equal(predicate(p), false);
      assert.throws(() => predicate(`../${p}`), /outside the sandbox/);
      assert.throws(() => predicate(`escape/${p}`), /outside the sandbox/);
    }
  }
  assert.throws(() => io.fs.readFile("a\ud800b"), /lone surrogate/);
});

test("live surrogate diagnostics and ASCII JSON agree on both Python flag sets", { skip: win }, async (t) => {
  const py = await needPython(t);
  if (!py) return;
  for (const bad of ["a\ud800b", "a\udcffb", "🙂a\ud800\ud801b"]) {
    const stdin = JSON.stringify({ worktreePath: bad });
    const cases: (Omit<LiveCase, "python"> & { name: string })[] = [
      { name: "foreman_worktree_setup", main: worktree, stdin },
      { name: "foreman_update_check", main: update, argv: ["--lock=fixture", "--json"], files: { fixture: lock(bad) } },
      ...(bad.includes("\ud800") ? [{ name: "foreman_update_check", main: update, argv: ["--lock=fixture"], files: { fixture: lock(bad) } }] : []),
      { name: "foreman_pressure", main: pressure, argv: ["read", "--state=state"], files: { state: JSON.stringify({ level: "high", at: "2099-01-01T00:00:00Z", host: { note: bad } }) } },
      { name: "make_banner", main: banner, argv: ["--out", bad, "--check"], files: { "scripts/make_banner.py": fs.readFileSync(script("make_banner"), "utf8") } },
    ];
    for (const c of cases) {
      const opts: Partial<LiveCase> = c.name === "foreman_update_check"
        ? { env: { PI_CODING_AGENT_DIR: ".", PATH: "" }, spawn: async () => ({ code: 128, stdout: "", stderr: "", timedOut: false }) } : {};
      const rows = await runLive(py, { ...c, ...opts, flagSets: flags, packageRoot: ".", python: { script: c.name === "make_banner" ? "scripts/make_banner.py" : script(c.name) } });
      for (const row of rows) assert.equal(row.comparison.equal, true, `${c.name} ${JSON.stringify(bad)} ${JSON.stringify(row.comparison.diffs)}`);
    }
  }
});

test("npm ci exits 29 without waiting for its descendant's inherited output", { skip: win }, async (t) => {
  const { dir, io } = fixture(t);
  fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
  fs.symlinkSync("absent", path.join(dir, "node_modules"));
  fs.writeFileSync(path.join(dir, "npm"), "#!/bin/sh\n(/bin/sleep 2) &\necho discarded\necho discarded >&2\nexit 29\n", { mode: 0o755 });
  const output = await worktree([], { ...io, env: { PATH: dir }, spawn: async (cmd, argv, opts) => {
    const previous = process.env.FOREMAN_SPAWN_GUARD_EXEMPT;
    process.env.FOREMAN_SPAWN_GUARD_EXEMPT = "1";
    try {
      const result = await defaultSpawner(cmd, argv, { ...opts, timeoutMs: 1000 });
      assert.deepEqual(result, { code: 29, stdout: "", stderr: "", timedOut: false });
      return result;
    } finally {
      if (previous === undefined) delete process.env.FOREMAN_SPAWN_GUARD_EXEMPT;
      else process.env.FOREMAN_SPAWN_GUARD_EXEMPT = previous;
    }
  } });
  assert.match(output.stderr, /exited 29/);
});

test("copytree preserves stale installer marker and file, read-only directory and link metadata", { skip: win }, async (t) => {
  const { dir, io } = fixture(t);
  const src = path.join(dir, "source"), dst = path.join(dir, "node_modules");
  const entries = [".package-lock.json", "nested", "nested/link"];
  fs.mkdirSync(path.join(src, "nested"), { recursive: true });
  fs.writeFileSync(path.join(src, entries[0]!), "{}");
  fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
  fs.symlinkSync("source", dst);
  fs.symlinkSync("absent", path.join(src, entries[2]!));
  const atime = 987654321.125, mtime = 987654322.625;
  for (const [i, rel] of entries.entries()) (i === 2 ? fs.lutimesSync : fs.utimesSync)(path.join(src, rel), atime, mtime);
  fs.chmodSync(path.join(src, "nested"), 0o555);
  try {
    assert.match((await worktree([], io)).stderr, /copied from/);
    assert.equal(npmCiReason(dir), "stale");
    for (const rel of entries) {
      const original = fs.lstatSync(path.join(src, rel), { bigint: true });
      const copy = fs.lstatSync(path.join(dst, rel), { bigint: true });
      assert.equal(copy.mode, original.mode, rel);
      assert.equal(copy.mtimeNs, original.mtimeNs, rel);
      const drift = copy.atimeNs - (rel === ".package-lock.json" ? 987654321125000000n : original.atimeNs);
      assert.ok(drift > -2000n && drift < 2000n, `${rel} atime drift ${drift} ns`);
    }
  } finally {
    for (const abs of [src, dst]) if (fs.existsSync(path.join(abs, "nested"))) fs.chmodSync(path.join(abs, "nested"), 0o755);
  }
});

test("timestamp copying checks both paths, including symlink parents in no-follow mode", { skip: win }, (t) => {
  const { dir, io } = fixture(t);
  fs.writeFileSync(path.join(dir, "source"), "{}");
  fs.symlinkSync("..", path.join(dir, "escape"));
  for (const followSymlinks of [true, false]) {
    assert.throws(() => io.fs.copyTimes!("escape/other", "source", { followSymlinks }), /outside the sandbox/);
    assert.throws(() => io.fs.copyTimes!("source", "escape/other", { followSymlinks }), /outside the sandbox/);
  }
});

test("Windows home and current-directory lookup accept mixed-case environment keys", (t) => {
  const { dir, io } = fixture(t);
  const nt = pyPathFor("win32");
  assert.equal(nt.expanduser("~", { UserProfile: "D:\\profile", HomePath: "\\ignored", Home: "ignored" }), "D:\\profile");
  assert.equal(nt.expanduser("~", { HomeDrive: "D:", HomePath: "\\profile", Home: "ignored" }), "D:\\profile");
  assert.equal(nt.expanduser("~", { Home: "ignored" }), "~");
  fs.writeFileSync(path.join(dir, "npm.cmd"), "", { mode: 0o755 });
  assert.equal(whichNpm({ ...io, env: { Path: "missing", PathExt: ".cmd", noDefaultCurrentDirectoryInExePath: "1" } }, "win32"), null);
  assert.equal(whichNpm({ ...io, env: { Path: "missing", PathExt: ".cmd" } }, "win32"), pyPathFor(process.platform).join(".", "npm.cmd"));
});

test("Windows Columns lookup wraps both parsers with a plain mixed-case environment", async (t) => {
  const { io } = fixture(t);
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
  try {
    for (const [main, count] of [[pressure, 9], [update, 12]] as const) {
      const mixed = await main(["--help"], { ...io, env: { Columns: "40" } });
      const upper = await main(["--help"], { ...io, env: { COLUMNS: "40" } });
      assert.equal(mixed.stdout, upper.stdout);
      assert.equal(mixed.stdout.trimEnd().split("\r\n").length, count);
    }
  } finally { Object.defineProperty(process, "platform", descriptor); }
});
