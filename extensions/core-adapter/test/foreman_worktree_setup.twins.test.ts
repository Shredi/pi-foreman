import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { LOCKFILES, main, materialise, NPM_TIMEOUT, readInput, whichNpm } from "../foreman-worktree-setup.ts";
import { createFileRoot, guardedIo } from "../paritykit.ts";
import type { SpawnResult } from "../spawn.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";
const eol = win ? "\r\n" : "\n";

function fixture(t: TestContext, lock = "package-lock.json") {
  const root = fs.realpathSync.native(mkTestTmp("pf-worktree-twins-"));
  t.after(() => rmTestTmp(root));
  const cwd = path.join(root, "wt");
  const target = path.join(root, "main", "node_modules");
  const nm = path.join(cwd, "node_modules");
  const tmp = nm + ".foreman-tmp";
  const io = guardedIo(root, { cwd, fs: createFileRoot(root, { cwd }), env: { PATH: "" } });
  fs.mkdirSync(path.join(target, "pkg"), { recursive: true });
  fs.writeFileSync(path.join(target, "pkg", "index.js"), "x\n");
  fs.mkdirSync(cwd);
  fs.symlinkSync(target, nm, win ? "junction" : "dir");
  if (lock) fs.writeFileSync(path.join(cwd, lock), "{}\n");
  return { root, cwd, target, nm, tmp, io };
}

test("symlink with lockfile becomes an independent real copy, preserving nested symlinks", { skip: win }, async (t) => {
  const { cwd, nm, target, io } = fixture(t);
  fs.symlinkSync("pkg", path.join(target, "alias"));
  assert.deepEqual(await main([cwd], io), { exit: 0, stdout: "{}\n", stderr: `foreman-worktree-setup: node_modules copied from ${target} into ${cwd}\n` });
  assert.ok(fs.lstatSync(nm).isDirectory());
  assert.deepEqual(fs.readdirSync(nm).sort(), ["alias", "pkg"]);
  assert.equal(fs.readlinkSync(path.join(nm, "alias")), "pkg");
  const copied = path.join(nm, "pkg", "index.js");
  const original = path.join(target, "pkg", "index.js");
  assert.notEqual(fs.statSync(copied).ino, fs.statSync(original).ino);
  fs.writeFileSync(copied, "changed\n");
  assert.equal(fs.readFileSync(original, "utf8"), "x\n");
});

test("copytree preserves private and read-only directory modes, file modes and dangling links", { skip: win }, async (t) => {
  const { target, nm, io } = fixture(t);
  fs.chmodSync(target, 0o700);
  const dir = path.join(target, "pkg");
  fs.chmodSync(path.join(dir, "index.js"), 0o600);
  fs.writeFileSync(path.join(dir, "exec"), "run\n", { mode: 0o755 });
  fs.symlinkSync("index.js", path.join(dir, "relative"));
  fs.symlinkSync("missing", path.join(dir, "dangling"));
  fs.chmodSync(dir, 0o500);
  const mask = process.umask(0o022);
  try {
    assert.match((await main([], io)).stderr, /copied from/);
    for (const [file, mode] of [["", 0o700], ["pkg", 0o500], ["pkg/index.js", 0o600], ["pkg/exec", 0o755]] as const) {
      assert.equal(fs.statSync(path.join(nm, file)).mode & 0o7777, mode, file);
    }
    assert.equal(fs.readFileSync(path.join(nm, "pkg/index.js"), "utf8"), "x\n");
    assert.equal(fs.readlinkSync(path.join(nm, "pkg/relative")), "index.js");
    assert.equal(fs.readlinkSync(path.join(nm, "pkg/dangling")), "missing");
  } finally {
    process.umask(mask);
  }
});

test("interleaved staging link gets a Python FileExistsError diagnostic", { skip: win }, async (t) => {
  const { nm, target, tmp, io } = fixture(t);
  const mkdir = io.fs.mkdir.bind(io.fs);
  io.fs.mkdir = (p, opts) => {
    if (p === tmp) fs.symlinkSync(target, tmp);
    mkdir(p, opts);
  };
  assert.equal((await main([], io)).stderr, `foreman-worktree-setup: failed: [Errno 17] File exists: '${tmp}'\n`);
  assert.ok(fs.lstatSync(nm).isSymbolicLink());
  assert.equal(fs.readlinkSync(tmp), target);
});

test("failed copy keeps the link and leaves no partial staging directory", async (t) => {
  const { cwd, nm, io } = fixture(t);
  io.fs.copyFile = () => { throw new Error("disk full"); };
  assert.deepEqual(await main([], io), { exit: 0, stdout: `{}${eol}`, stderr: `foreman-worktree-setup: failed: disk full${eol}` });
  assert.ok(fs.lstatSync(nm).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(cwd).sort(), ["node_modules", "package-lock.json"]);
});

test("unreadable package entries collect Python copytree tuples and keep the original link", { skip: win || process.getuid?.() === 0 }, async (t) => {
  const { target, nm, tmp, io } = fixture(t);
  const pkg = path.join(target, "pkg");
  const bad = path.join(pkg, `a'"\\.js`);
  const sub = path.join(pkg, "nested");
  fs.writeFileSync(bad, "");
  fs.mkdirSync(sub);
  fs.chmodSync(bad, 0);
  fs.chmodSync(sub, 0);
  const quote = (p: string) => `'${p.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
  try {
    const out = await main([], io);
    const tuples = fs.readdirSync(pkg).filter((name) => name !== "index.js").map((name) => {
      const src = path.join(pkg, name), dst = path.join(tmp, "pkg", name);
      const why = `[Errno 13] Permission denied: ${quote(src)}`;
      return `(${quote(src)}, ${quote(dst)}, ${name === "nested" ? JSON.stringify(why) : quote(why)})`;
    });
    // The live Python comparison pins scandir order; assert both exact tuples here.
    assert.match(out.stderr, /^foreman-worktree-setup: failed: \[/);
    for (const tuple of tuples) assert.ok(out.stderr.includes(tuple), out.stderr);
    assert.equal(out.exit, 0);
    assert.equal(fs.readlinkSync(nm), target);
    assert.equal(fs.existsSync(tmp), false);
  } finally {
    fs.chmodSync(bad, 0o600);
    fs.chmodSync(sub, 0o700);
  }
});

test("Windows default and explicit PATHEXT retain their own extension casing", (t) => {
  const { cwd, io } = fixture(t);
  io.fs.isExecutable = (candidate) => path.basename(candidate).toLowerCase() === "npm.exe";
  io.env = { PATH: cwd, NoDefaultCurrentDirectoryInExePath: "1" };
  assert.equal(whichNpm(io, "win32"), path.join(cwd, "npm.EXE"));
  io.env.PATHEXT = ".exe";
  assert.equal(whichNpm(io, "win32"), path.join(cwd, "npm.exe"));
});

test("shrinkwrap counts, no lockfile keeps the link, missing worktree exits zero", async (t) => {
  assert.deepEqual(LOCKFILES, ["package-lock.json", "npm-shrinkwrap.json"]);
  const { root, nm, cwd, io } = fixture(t, "");
  const noLock = await main([], io);
  assert.deepEqual(noLock, { exit: 0, stdout: `{}${eol}`, stderr: `foreman-worktree-setup: no lockfile in ${cwd}: node_modules link kept${eol}` });
  assert.ok(fs.lstatSync(nm).isSymbolicLink());
  fs.writeFileSync(path.join(cwd, "npm-shrinkwrap.json"), "{}");
  assert.equal((await main([], io)).exit, 0);
  assert.ok(fs.lstatSync(nm).isDirectory());
  const missing = await main([path.join(root, "nope")], io);
  assert.equal(missing.exit, 0);
  assert.equal(missing.stdout, `{}${eol}`);
  assert.match(missing.stderr, /not a link/);
});

test("missing target and npm exit zero and remove the broken link", async (t) => {
  const { target, nm, cwd, io } = fixture(t);
  fs.rmSync(target, { recursive: true });
  assert.deepEqual(await main([], io), { exit: 0, stdout: `{}${eol}`, stderr: `foreman-worktree-setup: node_modules link removed in ${cwd} but the target has none and npm is missing${eol}` });
  assert.throws(() => fs.lstatSync(nm), { code: "ENOENT" });
});

for (const kind of ["symlink", "junction", "file"] as const) {
  test(`staging ${kind} gives EEXIST without removing or following it`, { skip: kind === (win ? "symlink" : "junction") }, async (t) => {
    const { cwd, nm, tmp, io } = fixture(t);
    const untouched = fs.realpathSync.native(mkTestTmp("pf-worktree-outside-"));
    t.after(() => rmTestTmp(untouched));
    fs.writeFileSync(path.join(untouched, "sentinel"), "keep");
    if (kind === "file") fs.writeFileSync(tmp, "keep me");
    else fs.symlinkSync(untouched, tmp, kind === "junction" ? "junction" : "dir");
    await assert.rejects(materialise(cwd, null, io), { code: "EEXIST" });
    assert.match((await main([], io)).stderr, /failed:/);
    assert.ok(fs.lstatSync(nm).isSymbolicLink());
    const staging = fs.lstatSync(tmp);
    if (kind === "file") assert.equal(fs.readFileSync(tmp, "utf8"), "keep me");
    else assert.ok(staging.isSymbolicLink());
    assert.deepEqual(fs.readdirSync(untouched), ["sentinel"]);
    assert.equal(fs.readFileSync(path.join(untouched, "sentinel"), "utf8"), "keep");
  });
}

test("stale real staging directory is replaced, and lockfile directories do not count", async (t) => {
  const { cwd, nm, tmp, io } = fixture(t, "");
  fs.mkdirSync(path.join(cwd, "package-lock.json"));
  fs.mkdirSync(tmp);
  fs.writeFileSync(path.join(tmp, "stale"), "stale");
  assert.match((await main([], io)).stderr, /no lockfile/);
  fs.writeFileSync(path.join(cwd, "npm-shrinkwrap.json"), "{}");
  assert.match((await main([], io)).stderr, /copied from/);
  assert.deepEqual(fs.readdirSync(nm), ["pkg"]);
  assert.throws(() => fs.lstatSync(tmp), { code: "ENOENT" });
});

test("node_modules link uses remove; an ENOENT realpath falls back to repoRoot", async (t) => {
  const { root, nm, target, io } = fixture(t);
  io.fs.realpath = () => { throw Object.assign(new Error("broken link"), { code: "ENOENT" }); };
  const remove = t.mock.method(io.fs, "remove");
  io.stdin = JSON.stringify({ repoRoot: path.join(root, "main") });
  assert.match((await main([], io)).stderr, /copied from/);
  assert.deepEqual(remove.mock.calls.map((call) => call.arguments), [[nm]]);
  assert.equal(fs.readFileSync(path.join(nm, "pkg", "index.js"), "utf8"), fs.readFileSync(path.join(target, "pkg", "index.js"), "utf8"));
});

test("empty ready stdin (including an open idle pipe), malformed, whitespace and non-dict still materialise cwd", async (t) => {
  for (const stdin of ["", "{invalid", " \r\n", '"text"', "[1]", "true"]) {
    const { io, nm } = fixture(t);
    io.stdin = stdin;
    assert.deepEqual(readInput(io), new Map());
    assert.match((await main([], io)).stderr, /copied from/);
    assert.ok(fs.lstatSync(nm).isDirectory());
  }
});

test("worktreePath beats cwd, argv (even empty) wins and truthy non-string fails before editing", async (t) => {
  const { root, cwd, io, nm, target } = fixture(t);
  const other = path.join(root, "other");
  const otherNm = path.join(other, "node_modules");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "package-lock.json"), "{}");
  fs.symlinkSync(target, otherNm, win ? "junction" : "dir");
  io.stdin = '{"worktreePath":true}';
  assert.match((await main([], io)).stderr, /failed:/);
  assert.ok(fs.lstatSync(nm).isSymbolicLink());
  io.stdin = JSON.stringify({ worktreePath: other });
  assert.ok((await main([], io)).stderr.endsWith(`into ${other}${eol}`));
  assert.ok(fs.lstatSync(otherNm).isDirectory());
  assert.ok(fs.lstatSync(nm).isSymbolicLink());
  assert.ok((await main([cwd], io)).stderr.endsWith(`into ${cwd}${eol}`));
  assert.ok(fs.lstatSync(nm).isDirectory());
  fs.rmSync(nm, { recursive: true });
  fs.symlinkSync(target, nm, win ? "junction" : "dir");
  assert.ok((await main([""], io)).stderr.endsWith(`into ${cwd}${eol}`));
  assert.ok(fs.lstatSync(nm).isDirectory());
});

test("Windows mixed-case Path and PATHEXT select spaced npm.cmd, invoke ComSpec verbatim and reject metacharacters", async (t) => {
  for (const directory of ["my tools", "my & tools", "my %variable% tools"]) {
    const { cwd, target, io } = fixture(t);
    fs.rmSync(target, { recursive: true });
    const tools = path.join(cwd, directory);
    const npm = path.join(tools, "npm.cmd");
    fs.mkdirSync(tools);
    fs.writeFileSync(npm, "", { mode: 0o755 });
    io.env = { Path: tools, Pathext: ".EXE;.cmd", ComSpec: "custom-cmd.exe" };
    assert.equal(whichNpm(io, "win32"), npm);
    const spawn = t.mock.fn<typeof io.spawn>(async () => ({ code: 23, stdout: "", stderr: "", timedOut: false }));
    io.spawn = spawn;
    const out = await main([], io, { platform: "win32" });
    assert.equal(out.stdout, "{}\r\n");
    if (directory === "my tools") {
      assert.deepEqual(spawn.mock.calls[0]?.arguments, ["custom-cmd.exe", ["/d", "/s", "/c", `""${npm}" ci"`], { cwd, env: io.env, timeoutMs: 540_000, discardOutput: true, windowsVerbatimArguments: true }]);
      assert.ok(out.stderr.endsWith(`exited 23\r\n`));
    } else {
      assert.equal(spawn.mock.callCount(), 0);
      assert.match(out.stderr, /failed: .*unsafe/i);
    }
  }
});

test("npm timeout, spawn errors, exit code, signal, and unavailable status", async (t) => {
  const cases: [Partial<SpawnResult>, RegExp][] = [
    [{ timedOut: true, error: new Error("ignored"), code: 9 }, /failed: .*timed out/],
    [{ error: new Error("spawn refused"), code: 9 }, /failed: spawn refused/],
    [{ code: 37, signal: "SIGKILL" }, /exited 37/],
    [{ signal: "SIGKILL" }, /exited -9/],
    [{}, /failed: .*exit status/],
  ];
  assert.equal(NPM_TIMEOUT, 540);
  for (const [result, expected] of cases) {
    const { cwd, target, io } = fixture(t);
    fs.rmSync(target, { recursive: true });
    const npm = path.join(cwd, win ? "npm.EXE" : "npm");
    fs.writeFileSync(npm, "", { mode: 0o755 });
    io.env = { PATH: cwd };
    const spawn = t.mock.fn<typeof io.spawn>(async () => ({ code: null, timedOut: false, stdout: "", stderr: "", ...result }));
    io.spawn = spawn;
    const out = await main([], io);
    assert.deepEqual(spawn.mock.calls[0]?.arguments, [npm, ["ci"], { cwd, env: io.env, timeoutMs: 540_000, discardOutput: true }]);
    assert.equal(out.exit, 0);
    assert.match(out.stderr, expected);
  }
});

test("staging link interleaved immediately before mkdir is left untouched", async (t) => {
  const { root, nm, target, tmp, io } = fixture(t);
  const external = path.join(root, "external");
  const sentinel = path.join(external, "sentinel");
  fs.mkdirSync(external);
  fs.writeFileSync(sentinel, "original");
  fs.writeFileSync(path.join(target, "sentinel"), "new");
  const mkdir = io.fs.mkdir.bind(io.fs);
  io.fs.mkdir = (p, opts) => {
    if (p === tmp) fs.symlinkSync(external, tmp, win ? "junction" : "dir");
    mkdir(p, opts);
  };
  const out = await main([], io);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "original");
  assert.equal(fs.realpathSync.native(nm), target);
  assert.equal(fs.realpathSync.native(tmp), external);
  assert.match(out.stderr, /failed:/);
});

for (const code of ["EPERM", "EACCES"]) {
  test(`${code} copying directory links falls back to independent copies and drains nested links`, async (t) => {
    const { root, target, nm, io } = fixture(t);
    const pkg = path.join(target, "pkg");
    const leaf = path.join(root, "leaf");
    fs.mkdirSync(leaf);
    fs.writeFileSync(path.join(leaf, "nested.js"), "nested\n");
    const kind = win ? "junction" : "dir";
    for (const alias of ["alias", "other"]) fs.symlinkSync(pkg, path.join(target, alias), kind);
    fs.symlinkSync(leaf, path.join(pkg, "nested"), kind);
    if (!win) {
      fs.chmodSync(path.join(leaf, "nested.js"), 0o600);
      fs.chmodSync(pkg, 0o500);
    }
    io.fs.symlink = () => { throw Object.assign(new Error("symlink denied"), { code }); };
    assert.match((await main([], io)).stderr, /copied from/);
    for (const alias of ["alias", "other"]) {
      const copy = path.join(nm, alias);
      const nested = path.join(copy, "nested", "nested.js");
      assert.ok(fs.lstatSync(copy).isDirectory());
      assert.ok(fs.lstatSync(path.dirname(nested)).isDirectory());
      assert.equal(fs.readFileSync(nested, "utf8"), "nested\n");
      if (!win) {
        assert.equal(fs.statSync(copy).mode & 0o7777, 0o500);
        assert.equal(fs.statSync(nested).mode & 0o7777, 0o600);
      }
      fs.writeFileSync(nested, "changed");
      assert.equal(fs.readFileSync(path.join(leaf, "nested.js"), "utf8"), "nested\n");
    }
  });
}

test("EPERM on a self-referential directory link fails and cleans up staging", async (t) => {
  const { cwd, target, nm, tmp, io } = fixture(t);
  const pkg = path.join(target, "pkg");
  fs.symlinkSync(pkg, path.join(pkg, "self"), win ? "junction" : "dir");
  const denied = Object.assign(new Error("symlink denied"), { code: "EPERM" });
  let attempts = 0;
  io.fs.symlink = () => {
    assert.ok(++attempts <= 2, "fallback retried the same directory cycle");
    throw denied;
  };
  await assert.rejects(materialise(cwd, null, io), (e) => e === denied);
  assert.equal(attempts, 2);
  assert.ok(fs.lstatSync(nm).isSymbolicLink());
  assert.throws(() => fs.lstatSync(tmp), { code: "ENOENT" });
});

test("worktree resolves dot components but repoRoot preserves its supplied spelling", async (t) => {
  for (const [i, repoRoot] of ["repo/", "repo/.", "./repo", "missing/../repo", ""].entries()) {
    const { cwd, nm, target, io } = fixture(t);
    fs.rmSync(target, { recursive: true });
    const src = path.join(cwd, "repo", "node_modules");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "sentinel"), "contents");
    io.stdin = JSON.stringify({ repoRoot });
    const copy = i < 3 || (win && i === 3);
    const out = await main([], io);
    // os.path.join preserves the separator already at the end of repoRoot.
    const printed = `${repoRoot}${repoRoot.endsWith("/") ? "" : path.sep}node_modules`;
    assert.ok(out.stderr.includes(copy ? `copied from ${printed} into ${cwd}` : "npm is missing"), out.stderr);
    assert.equal(fs.existsSync(path.join(nm, "sentinel")), copy);
  }
  const { root, cwd, io } = fixture(t, "");
  io.cwd = root;
  io.fs = createFileRoot(root, { cwd: root });
  for (const raw of ["wt/", "wt/.", "./wt", "missing/../wt", ""]) {
    const out = await main([raw], io);
    assert.ok(out.stderr.includes(raw ? `no lockfile in ${cwd}:` : `is not a link in ${root}:`), out.stderr);
  }
});

test("which checks raw PATH entries and retains Python suffix spelling", (t) => {
  const { io } = fixture(t);
  const sep = path.sep;
  const rows = [
    ["tools", `tools${sep}npm`], [".", `.${sep}npm`], ["./tools", `./tools${sep}npm`],
    ["missing/../tools", `missing/../tools${sep}npm`], [":tools", "npm"],
    ["", null], [undefined, "npm"],
  ] as const;
  for (const [search, expected] of rows) {
    const seen: string[] = [];
    io.fs.isExecutable = (p) => { seen.push(p); return search !== undefined; };
    io.env = search === undefined ? {} : { PATH: search };
    const result = whichNpm(io, "linux");
    if (search === undefined) {
      assert.equal(result, null);
      assert.deepEqual(seen, [`/bin${sep}npm`, `/usr/bin${sep}npm`]);
    } else assert.equal(result, expected);
  }
  for (const search of ["tools", ".", "./space dir"]) {
    const calls: string[] = [];
    io.env = { Path: search, Pathext: ".EXE;.bat.;.CmD", NoDefaultCurrentDirectoryInExePath: "1" };
    io.fs.isExecutable = (p) => { calls.push(p); return p.endsWith(".bat"); };
    assert.equal(whichNpm(io, "win32"), `${search}${sep}npm.bat`);
    assert.deepEqual(calls, [`${search}${sep}npm.EXE`, `${search}${sep}npm.bat`]);
  }
});

test("which preserves relative spelling and POSIX spawn uses the worktree cwd", { skip: win }, async (t) => {
  const { root, cwd, target, io } = fixture(t);
  fs.rmSync(target, { recursive: true });
  const tools = path.join(root, "my 'tools");
  fs.mkdirSync(tools);
  fs.writeFileSync(path.join(tools, "npm"), "", { mode: 0o755 });
  io.cwd = root;
  io.fs = createFileRoot(root, { cwd: root });
  io.env = { PATH: "./my 'tools" };
  const name = "./my 'tools/npm";
  const spawn = t.mock.fn<typeof io.spawn>(async () => ({ code: null, timedOut: true, stdout: "", stderr: "" }));
  io.spawn = spawn;
  assert.equal(whichNpm(io), name);
  const out = await main(["missing/../wt/.", "ignored"], io);
  assert.deepEqual(spawn.mock.calls[0]?.arguments, [name, ["ci"], { cwd, env: io.env, timeoutMs: 540_000, discardOutput: true }]);
  assert.equal(out.stderr, `foreman-worktree-setup: failed: Command '["${name}", 'ci']' timed out after 540 seconds\n`);
});

test("non-string worktreePath produces the exact POSIX and Windows type diagnostics", async (t) => {
  const { io } = fixture(t);
  io.stdin = '{"worktreePath":true}';
  assert.equal((await main([], io, { platform: "linux" })).stderr,
    "foreman-worktree-setup: failed: expected str, bytes or os.PathLike object, not bool\n");
  assert.equal((await main([], io, { platform: "win32" })).stderr,
    "foreman-worktree-setup: failed: _getfullpathname: path should be string, bytes or os.PathLike, not bool\r\n");
});
