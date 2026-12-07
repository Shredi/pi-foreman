import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cleanLabel, defaultStatusSpawner, MAX_STDERR, MAX_STDOUT, resolveProgram, splitCommandLine } from "../extstatus.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";

function tree() {
  const root = mkTestTmp("exec-helpers-");
  const ws = path.join(root, "ws");
  const bin = path.join(root, "bin");
  fs.mkdirSync(ws);
  fs.mkdirSync(bin);
  const tool = path.join(bin, "statuscmd");
  fs.writeFileSync(tool, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return { root, ws, bin, tool };
}

test("cleanLabel: Cc and Cf stripped (bidi override, zero width), token shapes redacted, cut to 20", () => {
  const got = [
    "a\u202Eb\u200Bc\u0007d",
    "x ghp_abcdefghijklmnop1234 y",
    "build and deploy pipeline stage",
    "0123456789abcdefghijKLMNOP",
    "\u202E\u200B\u0001  ",
  ].map((raw) => cleanLabel(raw, 20));
  assert.deepEqual(got, ["abcd", "x [redacted] y", "build and deploy pip", "[redacted]", ""]);
  for (const l of got) assert.doesNotMatch(l, /[\p{Cc}\p{Cf}]/u);
});

test("program rules: PATH lookup outside the workspace; inside, through a symlink, relative, .cmd and missing are refused", { skip: win }, () => {
  const t = tree();
  const input = { workspace: t.ws, env: { PATH: t.bin }, platform: process.platform };
  const realTool = fs.realpathSync.native(t.tool);
  assert.equal(resolveProgram("statuscmd", input), realTool);
  assert.equal(resolveProgram(t.tool, input), realTool);
  assert.equal(resolveProgram("nothere", input), null);
  assert.equal(resolveProgram("./statuscmd", input), null, "a separator needs an absolute path");
  assert.equal(resolveProgram("bin/statuscmd", input), null);
  // inside the workspace
  const inside = path.join(t.ws, "tool.sh");
  fs.writeFileSync(inside, "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(resolveProgram(inside, input), null);
  assert.equal(resolveProgram("tool.sh", { ...input, env: { PATH: t.ws } }), null);
  // an outside path that is a symlink into the workspace
  const link = path.join(t.bin, "linked");
  fs.symlinkSync(inside, link);
  assert.equal(resolveProgram(link, input), null);
  assert.equal(resolveProgram("linked", input), null);
  // a workspace reached through a symlinked path
  const wsLink = path.join(t.root, "wslink");
  fs.symlinkSync(t.ws, wsLink);
  assert.equal(resolveProgram(path.join(wsLink, "tool.sh"), input), null);
  // not executable, a directory
  const plain = path.join(t.bin, "plain");
  fs.writeFileSync(plain, "x", { mode: 0o644 });
  assert.equal(resolveProgram(plain, input), null);
  assert.equal(resolveProgram(t.bin, input), null);
  // .cmd and .bat
  for (const ext of [".cmd", ".bat", ".CMD"]) {
    const f = path.join(t.bin, `prog${ext}`);
    fs.writeFileSync(f, "@echo off\n", { mode: 0o755 });
    assert.equal(resolveProgram(f, input), null, ext);
  }
  rmTestTmp(t.root);
});

test("splitCommandLine: POSIX quoting without any expansion", () => {
  assert.deepEqual(splitCommandLine("a  b\tc"), ["a", "b", "c"]);
  assert.deepEqual(splitCommandLine(`a 'b c' "d e" f\\ g ""`), ["a", "b c", "d e", "f g", ""]);
  assert.deepEqual(splitCommandLine(`a"b c"'d'`), ["ab cd"]);
  assert.deepEqual(splitCommandLine(`a "x\\"y" "$HOME" '$(z)' ;ls`), ["a", 'x"y', "$HOME", "$(z)", ";ls"]);
  assert.equal(splitCommandLine("a 'b"), null);
  assert.equal(splitCommandLine('a "b'), null);
  assert.equal(splitCommandLine("a \\"), null);
  assert.equal(splitCommandLine("   "), null);
});

test("the real spawner: stdout over the cap stops the run, stderr is capped, a non-zero exit is reported", { skip: win }, async () => {
  const dir = mkTestTmp("exec-helpers-spawn-");
  const env = { PATH: process.env.PATH ?? "" };
  const base = { cwd: dir, env, timeoutMs: 10_000, maxStdout: MAX_STDOUT, maxStderr: MAX_STDERR };
  const big = await defaultStatusSpawner(process.execPath, ["-e", `process.stdout.write("x".repeat(${MAX_STDOUT * 2}))`], base);
  assert.equal(big.overflow, true);
  const noisy = await defaultStatusSpawner(process.execPath, ["-e", `process.stderr.write("e".repeat(${MAX_STDERR * 5})); process.exit(2)`], base);
  assert.equal(noisy.code, 2);
  assert.equal(noisy.stderr.length, MAX_STDERR);
  const ok = await defaultStatusSpawner(process.execPath, ["-e", `process.stdout.write('[{"label":"a","state":"ok"}]')`], base);
  assert.equal(ok.code, 0);
  assert.equal(ok.stdout, '[{"label":"a","state":"ok"}]');
  const missing = await defaultStatusSpawner(path.join(dir, "nope"), [], base);
  assert.ok(missing.error);
  rmTestTmp(dir);
});

test("the real spawner: the timeout kills the whole process group, grandchildren included", { skip: win }, async () => {
  const dir = mkTestTmp("exec-helpers-kill-");
  const pidFile = path.join(dir, "child.pid");
  const script = path.join(dir, "parent.js");
  fs.writeFileSync(script, `const { spawn } = require("node:child_process");
const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
setInterval(() => {}, 1000);
`);
  const r = await defaultStatusSpawner(process.execPath, [script], { cwd: dir, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 700, maxStdout: MAX_STDOUT, maxStderr: MAX_STDERR });
  assert.equal(r.timedOut, true);
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(pid > 1);
  let alive = true;
  for (let i = 0; i < 40 && alive; i++) {
    try {
      process.kill(pid, 0);
      await new Promise((res) => setTimeout(res, 50));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, "the grandchild is gone");
  rmTestTmp(dir);
});
