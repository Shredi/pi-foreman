// The switch board in the launchers (step 04): bin/foreman reads extensions/core-adapter/board-keys.txt with shell builtins and starts Node only for a
// listed key; bin/board-run.mjs runs the key's TypeScript main and ends 97 when the Python route must run. The POSIX launcher is run for real on a copy
// of the package tree (the real adapter files, a key list and board entries of the test's own); foreman.cmd and foreman.ps1 are checked by text.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BOARD_FALLTHROUGH_EXIT } from "../board.ts";

const PKG = path.resolve(import.meta.dirname, "..", "..", "..");
const POSIX = process.platform !== "win32";
const made: string[] = [];
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

const ENTRIES = `
const ts = (exit, stdout, stderr = "") => ({ exit, stdout, stderr });
export default {
  foreman_config: async () => async (argv) => ts(3, "TS " + argv.join(" ") + "\\n"),
  foreman_retro: async () => async () => (await import(${JSON.stringify(path.join(PKG, "extensions", "core-adapter", "board.ts"))})).NOT_PORTED,
  foreman_sync: async () => async () => ts(97, "x"),
  foreman_radar: async () => async () => { throw new Error("radar crashed"); },
  foreman_bench: async () => async (_argv, io) => ts(0, "stdin=" + io.stdin),
  foreman_findings: async () => async () => ({ stdout: "no exit\\n" }),
  foreman_close: async () => async () => "a string",
  ledger: async () => async (argv) => ts(5, "TS-LEDGER " + argv.join(" ") + "\\n"),
};
`;

/** A copy of the package tree the launcher needs: bin/foreman, bin/board-run.mjs, the adapter files (symlinks) with the test's own board-keys.txt, a stub script, a fake interpreter. */
function tree(keys: string[]): { dir: string; env: NodeJS.ProcessEnv; foreman: string } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-launch-")));
  made.push(dir);
  fs.mkdirSync(path.join(dir, "bin"));
  for (const f of ["foreman", "board-run.mjs", "ledger-run.mjs"]) fs.copyFileSync(path.join(PKG, "bin", f), path.join(dir, "bin", f));
  fs.chmodSync(path.join(dir, "bin", "foreman"), 0o755);
  const adapter = path.join(dir, "extensions", "core-adapter");
  fs.mkdirSync(adapter, { recursive: true });
  for (const e of fs.readdirSync(path.join(PKG, "extensions", "core-adapter"))) {
    if (e === "board-keys.txt" || e === "test") continue;
    fs.symlinkSync(path.join(PKG, "extensions", "core-adapter", e), path.join(adapter, e));
  }
  fs.writeFileSync(path.join(adapter, "board-keys.txt"), keys.map((k) => `${k}\n`).join(""));
  fs.mkdirSync(path.join(dir, "scripts"));
  for (const s of ["config", "retro", "sync", "radar", "bench", "findings", "close"]) fs.writeFileSync(path.join(dir, "scripts", `foreman_${s}.py`), "");
  const py = path.join(dir, "fakepy");
  fs.writeFileSync(py, '#!/bin/sh\nprintf "PY"\nfor a in "$@"; do printf " %s" "${a##*/}"; done\nprintf "\\n"\ncat\n', { mode: 0o755 });
  const entries = path.join(dir, "entries.mjs");
  fs.writeFileSync(entries, ENTRIES);
  const agent = path.join(dir, "agent");
  fs.mkdirSync(agent);
  const env: NodeJS.ProcessEnv = { ...process.env, PI_FOREMAN_PYTHON: py, PI_CODING_AGENT_DIR: agent, PI_FOREMAN_TEST: "1", PI_FOREMAN_BOARD_ENTRIES: entries };
  delete env.PI_FOREMAN_LEGACY_PYTHON;
  return { dir, env, foreman: path.join(dir, "bin", "foreman") };
}
const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv, input = "") => {
  const r = spawnSync(cmd, args, { env, encoding: "utf8", input });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test("the reserved code in the launchers is the one board.ts exports", () => {
  for (const f of ["foreman", "foreman.cmd", "foreman.ps1"]) assert.match(fs.readFileSync(path.join(PKG, "bin", f), "utf8"), new RegExp(`\\b${BOARD_FALLTHROUGH_EXIT}\\b`), f);
});

test("foreman.cmd and foreman.ps1 read board-keys.txt and board-run.mjs before the Python pick, and keep the Python flags", () => {
  const cmd = fs.readFileSync(path.join(PKG, "bin", "foreman.cmd"), "utf8");
  const ps1 = fs.readFileSync(path.join(PKG, "bin", "foreman.ps1"), "utf8");
  // The cmd pick label is found by line (a CRLF checkout ends it with \r), so the position check holds for both line ends.
  const cmdPick = /^:pick\r?$/m.exec(cmd);
  for (const [name, text, pickAt] of [["cmd", cmd, cmdPick ? cmdPick.index : -1], ["ps1", ps1, ps1.indexOf("$py = $env:PI_FOREMAN_PYTHON")]] as const) {
    assert.match(text, /board-keys\.txt/, name);
    assert.match(text, /board-run\.mjs/, name);
    assert.ok(pickAt >= 0, `${name}: the Python pick is in the launcher`);
    assert.ok(text.indexOf("board-keys.txt") < pickAt, `${name}: the key list is read before the Python pick`);
    assert.ok(!/-X utf8/.test(text), `${name}: no -X utf8 added`);
    assert.match(text, /-E -s/, name);
  }
  assert.match(cmd, /if not "%PF_RC%"=="97" exit \/b %PF_RC%\r?\ngoto pick/);
  assert.match(ps1, /if \(\$LASTEXITCODE -ne 97\) \{ exit \$LASTEXITCODE \}/);
});

test("bin/foreman, empty key list: Python route as before and Node is never asked", { skip: !POSIX }, () => {
  const t = tree([]);
  const marker = path.join(t.dir, "node-started");
  fs.writeFileSync(t.env.PI_FOREMAN_BOARD_ENTRIES!, `import * as fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "x"); export default {};`);
  const r = run(t.foreman, ["config", "merged", "--json"], t.env);
  assert.deepEqual([r.code, r.out], [0, "PY -E -s foreman_config.py merged --json\n"]);
  assert.equal(fs.existsSync(marker), false, "the entries module was never loaded: no Node start");
});

test("bin/foreman, listed key with an entry: Node runs the main, its code and output are the launcher's", { skip: !POSIX }, () => {
  const t = tree(["foreman_config"]);
  const r = run(t.foreman, ["config", "merged", "--json"], t.env);
  assert.deepEqual([r.code, r.out], [3, "TS merged --json\n"]);
});

test("bin/foreman, listed key: PI_FOREMAN_LEGACY_PYTHON (name, list, all) takes the Python route", { skip: !POSIX }, () => {
  const t = tree(["foreman_config"]);
  for (const v of ["foreman_config", "x, foreman_config", "all"]) {
    const r = run(t.foreman, ["config", "a"], { ...t.env, PI_FOREMAN_LEGACY_PYTHON: v });
    assert.deepEqual([r.code, r.out], [0, "PY -E -s foreman_config.py a\n"], v);
  }
  assert.equal(run(t.foreman, ["config", "a"], { ...t.env, PI_FOREMAN_LEGACY_PYTHON: "other" }).code, 3);
});

test("bin/foreman, listed key: NOT_PORTED, no entry, a main returning 97, a throwing main", { skip: !POSIX }, () => {
  const t = tree(["foreman_retro", "foreman_sync", "foreman_radar", "foreman_worktree"]);
  assert.deepEqual(((r) => [r.code, r.out])(run(t.foreman, ["retro", "x"], t.env)), [0, "PY -E -s foreman_retro.py x\n"], "NOT_PORTED: Python");
  const noEntry = run(t.foreman, ["worktree"], { ...t.env });
  assert.deepEqual([noEntry.code, noEntry.out], [0, "PY -E -s foreman_worktree.py\n"], "no entry: Python");
  const reserved = run(t.foreman, ["sync"], t.env);
  assert.equal(reserved.code, 1);
  assert.match(reserved.err, /reserved exit code 97/);
  assert.equal(reserved.out, "");
  const thrown = run(t.foreman, ["radar"], t.env);
  assert.equal(thrown.code, 1);
  assert.match(thrown.err, /radar crashed/);
});

test("bin/foreman: stdin goes to the main, and stays for Python when the main returns NOT_PORTED before reading it", { skip: !POSIX }, () => {
  const t = tree(["foreman_bench", "foreman_retro"]);
  assert.equal(run(t.foreman, ["bench"], t.env, "hello").out, "stdin=hello");
  assert.equal(run(t.foreman, ["retro"], t.env, "hello").out, "PY -E -s foreman_retro.py\nhello");
});

test("bin/foreman: only a listed key starts Node (an entry alone does nothing), and a listed key without node falls to Python", { skip: !POSIX }, () => {
  const t = tree(["foreman_config"]);
  const other = run(t.foreman, ["radar"], t.env);
  assert.deepEqual([other.code, other.out], [0, "PY -E -s foreman_radar.py\n"]);
  // no node on PATH and no recorded node: the Python route (the sh builtins only; dirname/cat are found in /usr/bin:/bin)
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "board-bare-"));
  made.push(bare);
  for (const c of ["dirname", "cat"]) fs.symlinkSync(spawnSync("sh", ["-c", `command -v ${c}`], { encoding: "utf8" }).stdout.trim(), path.join(bare, c));
  const r = run("/bin/sh", [t.foreman, "config", "z"], { ...t.env, PATH: bare });
  assert.deepEqual([r.code, r.out], [0, "PY -E -s foreman_config.py z\n"]);
});

test("board-run.mjs: usage error is exit 2", () => {
  const t = tree([]);
  const r = run(process.execPath, ["--no-warnings", "--experimental-strip-types", path.join(t.dir, "bin", "board-run.mjs"), "foreman_config"], t.env);
  assert.equal(r.code, 2);
  assert.match(r.err, /usage/);
});

test("ledger-run.mjs: a `ledger` entry runs the main (its code and output); an unlisted ledger is untouched", { skip: !POSIX }, () => {
  const t = tree([]);
  const keys = path.join(t.dir, "ledger-keys.txt");
  fs.writeFileSync(keys, "ledger\n");
  const r = run(process.execPath, ["--no-warnings", "--experimental-strip-types", path.join(t.dir, "bin", "ledger-run.mjs"), "/x/ledger.py", "/nonexistent-python", "--", "status", "-f", "a.md"], { ...t.env, PI_FOREMAN_BOARD_KEYS: keys });
  assert.deepEqual([r.code, r.out], [5, "TS-LEDGER status -f a.md\n"]);
  const legacy = run(process.execPath, ["--no-warnings", "--experimental-strip-types", path.join(t.dir, "bin", "ledger-run.mjs"), "/x/ledger.py", "/nonexistent-python", "--", "status"], { ...t.env, PI_FOREMAN_BOARD_KEYS: keys, PI_FOREMAN_LEGACY_PYTHON: "ledger" });
  assert.notEqual(legacy.out, "TS-LEDGER status\n");
  assert.match(legacy.err, /ledger/);
});

test("board-run.mjs: a main result without an integer exit (or a non-object) is a failed run, never exit 0", { skip: !POSIX }, () => {
  const t = tree(["foreman_findings", "foreman_close"]);
  for (const sub of ["findings", "close"]) {
    const r = run(t.foreman, [sub], t.env);
    assert.equal(r.code, 1, sub);
    assert.match(r.err, /no integer exit code/, sub);
    assert.equal(r.out, "", sub);
  }
});

test("bin/foreman: an unreadable board-keys.txt prints nothing and falls to Python", { skip: !POSIX || process.getuid?.() === 0 }, () => {
  const t = tree(["foreman_config"]);
  fs.chmodSync(path.join(t.dir, "extensions", "core-adapter", "board-keys.txt"), 0o000);
  const r = run(t.foreman, ["config", "a"], t.env);
  assert.deepEqual([r.code, r.out, r.err], [0, "PY -E -s foreman_config.py a\n", ""]);
});

test("bin/foreman: a listed key that falls through does not leak the node-path PATH change into the Python route", { skip: !POSIX }, () => {
  const t = tree(["foreman_retro"]);
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "board-bare-"));
  made.push(bare);
  for (const c of ["dirname", "cat"]) fs.symlinkSync(spawnSync("sh", ["-c", `command -v ${c}`], { encoding: "utf8" }).stdout.trim(), path.join(bare, c));
  const nodeDir = fs.mkdtempSync(path.join(os.tmpdir(), "board-node-"));
  made.push(nodeDir);
  fs.symlinkSync(process.execPath, path.join(nodeDir, "node"));
  const state = path.join(t.env.PI_CODING_AGENT_DIR as string, "pi-foreman", "state");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "node-path"), path.join(nodeDir, "node") + "\n");
  const py = path.join(t.dir, "pathpy");
  fs.writeFileSync(py, '#!/bin/sh\nprintf "%s" "$PATH"\n', { mode: 0o755 });
  const r = run("/bin/sh", [t.foreman, "retro"], { ...t.env, PATH: bare, PI_FOREMAN_PYTHON: py });
  assert.deepEqual([r.code, r.out], [0, bare], "Python sees the original PATH");
});
