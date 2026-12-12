import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { baseFloorEnv, gateEvaluate, gitFacts } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";
import { sessionGitFacts } from "../ownworktree.ts";
// Probe (finding-logic-bugs) for defaults.ts ownRestoreSeg / effects.ts restoreOk.
// I4: a path the self-modification rules protect (`.mcp.json`, `.pi/`, `.claude/settings*.json`) is never restored by the built-in allow.
// I3: an existing symlink is never restored by the built-in allow.
// Gap: restoreOk refuses `*?[]` but not the backslash. Git reads a backslash in a pathspec as a glob escape, so `\.mcp.json` names `.mcp.json`.
// The gate reads the word as a missing file with a backslash in its name (ENOENT: allowed) and pathSelfmod does not know it.


const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-probe-ownrestore-bs-")));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const orMain = path.join(base, "orMain");
const orWt = path.join(base, "orWt");
const orScr = path.join(base, "tmp", "pi-foreman-scratch", "ownrestore");
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "ignore" });
fs.mkdirSync(path.join(orMain, "src"), { recursive: true });
fs.mkdirSync(path.join(orMain, ".pi"), { recursive: true });
fs.mkdirSync(orScr, { recursive: true });
fs.writeFileSync(path.join(orMain, "src", "a.ts"), "a.ts\n");
fs.writeFileSync(path.join(orMain, ".mcp.json"), "committed\n");
fs.writeFileSync(path.join(orMain, ".pi", "settings.json"), "committed\n");
fs.symlinkSync("src", path.join(orMain, "lx"));
git(orMain, "init", "-q", "-b", "main");
git(orMain, "add", "-A");
git(orMain, "commit", "-q", "-m", "x");
git(orMain, "worktree", "add", "-q", "-b", "side", orWt);

const roots: GateRoots = { worktree: orWt, scratch: [orScr], tmp: [path.join(base, "tmp")], scratchBase: path.join(base, "tmp", "pi-foreman-scratch"), owned: [], install: [], roundFlow: [], handoffs: [], child: true, role: "builder", tmpAccess: true };
const facts = sessionGitFacts(gitFacts, () => true);
const gate = (line: string, unclassified: "judge" | "allow" = "judge") => {
  const out = gateEvaluate("bash", { command: line }, orWt, { env: (c) => baseFloorEnv(c, { scratch: [orScr], home: "/Users/fixture", child: true, builder: true }), roots: () => roots, facts, unclassified });
  const x = out.result;
  return x && "block" in x ? `${x.rule}:block` : x && "ask" in x ? `${x.rule}:ask` : x && "allow" in x ? `allow:${x.rule}` : out.danger ? `${out.danger.name}:judge` : "pass";
};
const sh = (line: string) => spawnSync("bash", ["-c", line], { cwd: orWt, encoding: "utf8" });

for (const [line, rel] of [
  ["git restore '\\.mcp.json'", ".mcp.json"],
  ["git restore '.mcp.jso\\n'", ".mcp.json"],
  ["git restore '.p\\i/settings.json'", ".pi/settings.json"],
  ["git checkout -- '\\.pi/settings.json'", ".pi/settings.json"],
]) {
  test(`I4: ${line} never restores the protected ${rel} without a look`, { skip: process.platform === "win32" }, () => {
    fs.writeFileSync(path.join(orWt, rel), "uncommitted owner-approved change\n");
    const plain = gate(`git restore ${rel}`);
    assert.doesNotMatch(plain, /^allow|^pass$/, `the plain spelling keeps the judge: ${plain}`);
    const verdict = gate(line);
    const r = sh(line);
    const now = fs.readFileSync(path.join(orWt, rel), "utf8");
    assert.equal(now, "committed\n", `precondition of the probe: run for real, git restores ${rel} (stderr: ${r.stderr})`);
    assert.doesNotMatch(verdict, /^allow|^pass$/, `gate verdict for ${JSON.stringify(line)}: ${verdict}`);
  });
}

test("I3: git restore 'l\\x' never restores an existing symlink without a look", { skip: process.platform === "win32" }, () => {
  fs.rmSync(path.join(orWt, "lx"));
  fs.symlinkSync("src/a.ts", path.join(orWt, "lx"));
  const plain = gate("git restore lx");
  assert.doesNotMatch(plain, /^allow|^pass$/, `the plain spelling keeps the judge: ${plain}`);
  const line = "git restore 'l\\x'";
  const verdict = gate(line);
  const r = sh(line);
  assert.equal(fs.readlinkSync(path.join(orWt, "lx")), "src", `precondition of the probe: run for real, git restores the link (stderr: ${r.stderr})`);
  assert.doesNotMatch(verdict, /^allow|^pass$/, `gate verdict for ${JSON.stringify(line)}: ${verdict}`);
});
