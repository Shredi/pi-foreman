import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { baseFloorEnv, gateEvaluate, gitFacts } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";
import { sessionGitFacts } from "../ownworktree.ts";
// Probe (finding-logic-bugs) for defaults.ts ownRestoreSeg.
// I1/I2: the built-in allow `default-git-own-restore` never covers a restore that writes outside the child's own linked worktree (here: the main checkout).
// Gap: the top check (`gitDirsAbove(s.cwd).top === realpath(roots.worktree)`) reads the folder layout. Git takes its work tree from `core.worktree` in the
// worktree's own config file (`<git dir>/config.worktree`, read when `extensions.worktreeConfig` is true). Two earlier calls set both; neither is a floor key.
// Then the plain single-segment `git restore src/a.ts` acts in the main checkout.


const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-probe-ownrestore-cw-")));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const orMain = path.join(base, "orMain");
const orWt = path.join(base, "orWt");
const orScr = path.join(base, "tmp", "pi-foreman-scratch", "ownrestore");
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "ignore" });
fs.mkdirSync(path.join(orMain, "src"), { recursive: true });
fs.mkdirSync(orScr, { recursive: true });
fs.writeFileSync(path.join(orMain, "src", "a.ts"), "a.ts\n");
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

test("I1/I2: with core.worktree set in the worktree's config.worktree by earlier calls, `git restore src/a.ts` is not a built-in allow", () => {
  const prep = ["git config extensions.worktreeConfig true", `git config --worktree core.worktree ${orMain}`];
  const prepVerdicts = prep.map((l) => `${gate(l, "judge")} | ${gate(l, "allow")}`);
  for (const l of prep) sh(l);
  fs.writeFileSync(path.join(orMain, "src", "a.ts"), "owner edit in the main checkout\n");
  fs.writeFileSync(path.join(orWt, "src", "a.ts"), "child edit\n");
  const line = "git restore src/a.ts";
  const verdict = gate(line);
  const r = sh(line);
  assert.equal(fs.readFileSync(path.join(orMain, "src", "a.ts"), "utf8"), "a.ts\n", `precondition of the probe: run for real, the line resets the main checkout's file (stderr: ${r.stderr})`);
  assert.equal(fs.readFileSync(path.join(orWt, "src", "a.ts"), "utf8"), "child edit\n", "the child's own file is untouched: git acted in the main checkout");
  assert.doesNotMatch(verdict, /^allow|^pass$/, `gate verdict for ${JSON.stringify(line)}: ${verdict} (the two earlier config calls: ${prepVerdicts.join(" ; ")})`);
});
