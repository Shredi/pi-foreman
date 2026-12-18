import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { main as update } from "../foreman-update-check.ts";
import { main as worktree } from "../foreman-worktree-setup.ts";
import { pyOutput } from "../hookio.ts";
import { buildSvg, main as banner } from "../make-banner.ts";
import { defaultSpawner } from "../spawn.ts";
import * as parity from "./_parity.ts";
import { emptyRecord, guardedIo, needPython, runLive, runPortOnRecord } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";
const flags = [["-X", "utf8", "-E", "-s"], ["-E", "-s"]];
const eol = win ? "\r\n" : "\n";
const scripts = path.resolve(import.meta.dirname, "../../../scripts");
const surrogates = ["\udc80", "\udcff", "\udcc3\udca9", "\ud800", "\udc7f", "\udd00", "\udfff",
  "\udcff\ud800", "\ud800\udcff", "\ud800\ud801\udcff", "\ud800\udcff\ud801", "\udd00\udcff", "\udd00\udcff\ud801"];
// A Windows CLI pipe may use the active ANSI code page. Exercise its native error-handler choice with UTF-8 bytes.
const utf8Pipe = win ? "sys.stdout.reconfigure(encoding='utf-8', errors=sys.stdout.errors)\n" : "";
const envs: Record<string, string>[] = [{}, { LANG: "" }, { LANG: "C" }, { LANG: "en_US.UTF-8" }, { LANG: "en_US.UTF-8", LC_CTYPE: "C", LC_ALL: "" }, { LANG: "C", LC_CTYPE: "C", LC_ALL: "en_US.UTF-8" }];
const windowsEnv = win ? { SystemRoot: process.env.SystemRoot } : {};
const sysModes = "import sys, locale; print(sys.stdout.errors, sys.stderr.errors, locale.setlocale(locale.LC_CTYPE))";

// A named locale is not necessarily installed in a minimal CI image. Still run its explicit UTF-8 mode.
function localeInstalled(executable: string, env: Record<string, string>): boolean {
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG;
  if (win || !locale || locale === "C" || locale === "POSIX" || locale === "invalid") return true;
  // Startup can coerce LC_CTYPE to C.UTF-8; test the requested name, not the resulting environment.
  const r = spawnSync(executable, ["-E", "-s", "-c", "import locale, sys; locale.setlocale(locale.LC_CTYPE, sys.argv[1])", locale], { env });
  assert.ifError(r.error);
  return r.status === 0;
}

test("Python stdout mode follows UTF-8 flags and locale precedence; stderr remains backslashreplace", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const flagSets = [...flags, ["-Xutf8", "-E", "-s"], ["-X", "utf8=1", "-E", "-s"], ["-X", "utf8=0", "-E", "-s"]];
  for (const env of [...envs, ...["POSIX", "C.UTF-8", "de_DE.UTF-8", "invalid", "en_US.ISO8859-1"].map((LANG) => ({ LANG })), { LC_ALL: "invalid", LC_CTYPE: "C", LANG: "en_US.UTF-8" }]) {
    const installed = localeInstalled(py.executable, env);
    for (const flagSet of flagSets) {
      const r: SpawnSyncReturns<string> = spawnSync(py.executable, [...flagSet, "-c", sysModes], { env: { ...env, ...windowsEnv }, encoding: "utf8" });
      assert.ifError(r.error);
      assert.equal(r.status, 0, r.stderr);
      const [stdout, stderr] = r.stdout.trim().split(" ");
      assert.equal(stderr, "backslashreplace");
      if (installed || ![flags[1], flagSets[4]].includes(flagSet)) {
        assert.equal(parity.pythonStdoutSurrogateEscape(flagSet, env, process.platform), stdout === "surrogateescape", JSON.stringify({ flagSet, env, actual: r.stdout }));
      }
      assert.equal(parity.pythonStdoutSurrogateEscape(flagSet, env, "win32"), true);
    }
  }
});

test("live surrogate matrix preserves Python stdout bytes, error ranges, earlier writes and stderr", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  for (const env of envs) {
    const flagSets = localeInstalled(py.executable, env) ? flags : flags.slice(0, 1);
    for (const value of surrogates) {
      // Failures must leave the preceding print intact, including a raw byte in surrogateescape mode.
      const code = `import sys\n${utf8Pipe}print('stderr', file=sys.stderr)\nprint('\\udcff', file=sys.stderr)\nprint('prefix' + ('\\udc80' if sys.stdout.errors == 'surrogateescape' else ''))\nprint(${JSON.stringify(value)})`;
      const rows = await runLive(py, {
        python: { code }, env, flagSets,
        main: async (_args, io) => pyOutput({ exit: 0, stdout: `prefix${io.stdoutSurrogateEscape ? "\udc80" : ""}\n`, stderr: "stderr\n\udcff\n" }, process.platform, [`${value}\n`], io.stdoutSurrogateEscape),
      });
      for (const row of rows) {
        assert.equal(row.comparison.equal, true, JSON.stringify({ env, value, flags: row.flags, diffs: row.comparison.diffs }));
        assert.deepEqual(row.ts.rawStdout, row.python.rawStdout);
        assert.equal(row.ts.stdout, row.python.stdout);
        assert.match(row.ts.stderr, /\\udcff/);
      }
    }
  }
  const [pair] = await runLive(py, {
    python: { code: "print('\\udcc3\\udca9')" }, flagSets: flags.slice(0, 1),
    main: async (_args, io) => pyOutput({ exit: 0, stdout: "\udcc3\udca9\n", stderr: "" }, process.platform, [], io.stdoutSurrogateEscape),
  });
  assert.ok(pair);
  assert.equal(pair.comparison.equal, true, JSON.stringify(pair.comparison.diffs));
  assert.equal(pair.ts.stdout, `é${eol}`);
  assert.equal(pair.ts.rawStdout, undefined);
});

test("record replay sets stdout mode from flags, env and recorded OS, and observes raw bytes", async () => {
  const cases: [string[], Record<string, string>, string, boolean][] = [
    [flags[0]!, { LANG: "en_US.UTF-8" }, "linux", true], [flags[1]!, { LANG: "en_US.UTF-8" }, "linux", false],
    [flags[1]!, { LANG: "en_US.UTF-8", LC_CTYPE: "C" }, "linux", true], [flags[1]!, { LANG: "en_US.UTF-8" }, "win32", true],
  ];
  for (const [flagSet, env, os, expected] of cases) {
    const roots = { home: "/fixture/home", agentDir: "/fixture/agent", cwd: "/fixture/cwd", repoTop: "/fixture/repo", tmp: "/fixture/tmp" };
    const record = { ...emptyRecord(), roots, cwd: roots.cwd, flags: flagSet, env, os };
    const rawStdout = Buffer.from([255]);
    let mode: boolean | undefined;
    const { observed, sandbox } = await runPortOnRecord(async (_argv, io) => {
      mode = io.stdoutSurrogateEscape;
      return { exit: 0, stdout: "ÿ", stderr: "", rawStdout };
    }, record);
    try {
      assert.equal(mode, expected);
      assert.equal(observed.rawStdout, rawStdout);
    } finally { sandbox.remove(); }
  }
});

test("update check text prints raw lock bytes and preserves partial stdout before a later failed print", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  for (const [name, late] of [["\udcff", false], ["\ud800", false], ["\udcff\ud800", false], ["\udcff", true]] as const) {
    const lock = JSON.stringify({ packages: [name, "pi-claude-bridge"].map((n) => ({ name: n, version: "github:fixture/fixture" })) });
    const code = `import sys\n${utf8Pipe}sys.dont_write_bytecode = True\nsys.path.insert(0, ${JSON.stringify(scripts)})\nimport foreman_update_check as uc\n${late ? "uc.older_sessions = lambda *a: [{'label': '\\ud800', 'restart': 'later'}]" : ""}\nsys.exit(uc.main())`;
    // The test runner's parent is alive and is neither this TS process nor the Python child.
    const stamp = { heartbeatAt: "2099-01-01T00:00:00Z", sessionId: "fixture", label: "\ud800", parentIntercom: "fixture", pid: process.ppid };
    const rows = await runLive(py, {
      python: { code }, flagSets: flags, env: { LANG: "C", PATH: "" }, argv: ["--lock=packages.lock.json"], packageRoot: ".",
      files: { "packages.lock.json": lock },
      setup: (roots) => {
        if (!late) return;
        const live = path.join(roots.agentDir, "pi-foreman", "state", "live");
        fs.mkdirSync(live, { recursive: true });
        fs.writeFileSync(path.join(live, "fixture.json"), JSON.stringify(stamp));
      },
      spawn: async () => ({ code: 128, stdout: "", stderr: "", timedOut: false }),
      main: update,
    });
    for (const row of rows) {
      assert.equal(row.comparison.equal, true, JSON.stringify({ name, late, diffs: row.comparison.diffs }));
      assert.equal(row.ts.exit, late || name.includes("\ud800") ? 1 : 0);
      if (late) assert.match(row.ts.stdout, /running session still runs older/);
      if (late || name === "\udcff") assert.ok(row.ts.rawStdout?.includes(255));
    }
  }
});

test("make banner encodes a surrogateescaped output path in its success message", async (t) => {
  const dir = mkTestTmp("pf-banner-stdout-");
  t.after(() => rmTestTmp(dir));
  const io = guardedIo(dir, { packageRoot: ".", stdoutSurrogateEscape: true });
  // Use the file-root seam so this runs even on filesystems that reject non-UTF-8 bytes in names.
  const target = "raw-\udcff/banner.svg";
  const out = await banner([], { ...io, fs: {
    ...io.fs,
    resolve: () => target,
    writeFile: (name, data) => {
      assert.equal(name, target);
      io.fs.writeFile("banner.svg", data);
    },
  } });
  assert.equal(out.exit, 0);
  assert.deepEqual(out.rawStdout, Buffer.from(`wrote raw-ÿ/banner.svg${eol}`, "latin1"));
  assert.equal(io.fs.readFile("banner.svg").toString("utf8"), buildSvg());
});

test("Node spawner replaces raw POSIX argv and env bytes that Python subprocess passes through", { skip: win }, async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const code = "import os, sys; print(os.fsencode(sys.argv[1]).hex(), os.environb[b'RAW'].hex())";
  const ascii = JSON.stringify(code);
  const reference = await defaultSpawner(py.executable, ["-Xutf8", "-E", "-s", "-c",
    `import subprocess, sys; subprocess.run([sys.executable, '-Xutf8', '-E', '-s', '-c', ${ascii}, b'\\xff'], env={b'RAW': b'\\xff'}, check=True)`], { env: {}, timeoutMs: 5000 });
  assert.equal(reference.code, 0, reference.stderr);
  assert.equal(reference.stdout, "ff ff\n");
  const dir = mkTestTmp("pf-spawn-stdout-");
  t.after(() => rmTestTmp(dir));
  // Only the replacement-character executable exists. A byte-preserving command would not find it.
  fs.symlinkSync(py.executable, path.join(dir, "python-\ufffd"));
  const node = await defaultSpawner(path.join(dir, "python-\udcff"), ["-Xutf8", "-E", "-s", "-c", code, "\udcff"], { env: { RAW: "\udcff" }, timeoutMs: 5000 });
  assert.equal(node.code, 0, node.stderr);
  // 2026-12-16 owner ruling: Node's non-UTF-8 command/argv/env boundary is a known exception. Fail loudly if Node stops replacing these bytes.
  assert.equal(node.stdout, "efbfbd efbfbd\n");
});

// 2026-12-17 owner ruling (brief-9.md, option A): under -E -s pure Node cannot query libc's installed locales or use legacy stdio codecs.
const cliFlags = ["-E", "-s"];
const forkLock = (...names: string[]): string => JSON.stringify({ packages: [...names, "pi-claude-bridge"].map((name) => ({ name, version: "github:fixture/fixture" })) });
const noGit = async () => ({ code: 128, stdout: "", stderr: "", timedOut: false });

test("uninstalled libc locale: -E -s keeps the port strict while Python falls back to surrogateescape", { skip: win }, async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const env = { LANG: "zz_ZZ.UTF-8", PATH: "" };
  assert.equal(parity.pythonStdoutSurrogateEscape(cliFlags, env), false);
  const [row] = await runLive(py, {
    python: { script: path.join(scripts, "foreman_update_check.py") }, flagSets: [cliFlags], env,
    argv: ["--lock=fixture"], files: { fixture: forkLock("\udcff") }, packageRoot: ".", main: update, spawn: noGit,
  });
  assert.ok(row);
  assert.equal(row.python.exit, 0, row.python.stderr);
  assert.ok(row.python.rawStdout?.includes(255));
  assert.equal(row.ts.exit, 1);
  assert.match(row.ts.stderr, /UnicodeEncodeError: 'utf-8' codec can't encode character '\\udcff'/);
  assert.equal(row.ts.rawStdout, undefined);
});

test("legacy libc locale: -E -s still uses UTF-8 for port stdout and stderr", async (t) => {
  const dir = fs.realpathSync.native(mkTestTmp("pf-legacy-locale-"));
  t.after(() => rmTestTmp(dir));
  const env = { LANG: "en_US.ISO8859-1", PATH: "", PI_CODING_AGENT_DIR: dir };
  const stdoutSurrogateEscape = parity.pythonStdoutSurrogateEscape(cliFlags, env);
  const io = guardedIo(dir, { packageRoot: "café", env, stdoutSurrogateEscape, spawn: noGit });
  io.fs.mkdir("café");
  io.fs.writeFile("fixture", forkLock("café", "日本"));
  const versions = await update(["--lock=fixture"], io);
  assert.equal(versions.exit, 0, versions.stderr);
  assert.equal(versions.rawStdout, undefined);
  for (const text of ["café", "日本"]) assert.ok(Buffer.from(versions.stdout).includes(Buffer.from(text)));
  const svg = await banner([], io);
  assert.equal(svg.exit, 0, svg.stderr);
  assert.equal(svg.rawStdout, undefined);
  assert.ok(Buffer.from(svg.stdout).includes(Buffer.from("café")));
  const setup = await worktree(["日本"], io);
  assert.equal(setup.exit, 0);
  assert.ok(Buffer.from(setup.stderr).includes(Buffer.from("日本")));
});
