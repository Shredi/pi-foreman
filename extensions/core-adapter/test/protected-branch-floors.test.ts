// Protected-branch patterns at every consumer: the push floor, the opaque-text floor, the push default and the branch-delete default.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { lineFloors, protectedBranchHit, type FloorEnv } from "../floors.ts";
import { parseShell } from "../shellast.ts";
import { gateDecide, type GateResult } from "../gate.ts";
import type { GitFacts } from "../defaults.ts";
import type { GateRoots } from "../pathrules.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const base = fs.realpathSync.native(mkTestTmp("pf-protpat-"));
after(() => rmTestTmp(base));

const env = (protectedBranches: string[], cur = "feature/x"): FloorEnv => ({ cwd: "/w/repo", home: "/h/me", agentDir: "/h/me/.pi/agent", writeRoots: ["/w/repo", "/tmp"], protectedBranches, currentBranch: () => cur, remoteHead: () => "trunk" });
const rule = (line: string, e: FloorEnv): string | null => lineFloors(line, parseShell(line, { cwd: e.cwd }), e)?.rule ?? null;
const PAT = env(["release/*"]);

// A push has no floor: lineFloors returns none for a parsed push, and an unreadable push line is one judge hit (`danger-git-push`) with no branch name read.
test("no push floor reads a branch name: parsed pushes of protected names return none, an unreadable push line is a judge hit", () => {
  for (const l of ["git push origin release/1.0", "git push origin refs/heads/release/1.0", "git push origin Main", "git push origin MASTER", "git push origin trunk", "git push origin mainline"]) assert.equal(rule(l, PAT), null, l);
  assert.equal(rule("git push", env(["release/*"], "release/1.0")), null);
  for (const l of ["git push origin release/1.0", "git push origin main", "git push origin MAIN", "git push origin release/*", "git push origin mainline"]) assert.equal(rule(unreadable(l), PAT), "danger-git-push", l);
});

// the pr_create check reads the branch checked out, with the same list the judge request carries
test("pr_create check: the current branch is matched against main, master, the remote default and a configured pattern, ignoring case", () => {
  const hit = (list: string[], cur: string): string | null => protectedBranchHit(env(list, cur), "/w/repo")?.rule ?? null;
  assert.equal(hit(["release/*"], "release/1.0"), "floor-git-push-protected");
  assert.equal(hit([], "release/1.0"), null);
  for (const b of ["main", "master", "trunk", "Main", "MASTER"]) assert.equal(hit(["release/*"], b), "floor-git-push-protected", b);
  for (const b of ["mainline", "release", "releases", "feature/x"]) assert.equal(hit(["release/*"], b), null, b);
});

// a command word the parser cannot read
const unreadable = (tail: string) => tail.replace(/^git/, "$(echo git)");

// ---- defaults, through gateDecide with no floor list so only the default decides

const roots = (): GateRoots => ({ worktree: base, scratch: [], tmp: [], scratchBase: path.join(base, "s"), owned: [], install: [], roundFlow: [], handoffs: [], child: false, role: "foreman", tmpAccess: false });
const fenv = (platform: NodeJS.Platform): FloorEnv => ({ cwd: base, home: "/pf/home", agentDir: "/pf/agent", platform, protectedBranches: [], currentBranch: () => "release/1.0", remoteHead: () => "trunk", writeRoots: [base] });
const facts = (list: string[]): GitFacts => ({ currentBranch: () => "release/1.0", protectedBranches: () => list, pushConfigured: () => false, branchMerged: () => true });
const decide = (line: string, list: string[], platform: NodeJS.Platform = process.platform): string | null => {
  const r: GateResult = gateDecide("bash", { command: line }, base, { env: () => fenv(platform), roots: roots, facts: facts(list) });
  return r && "allow" in r ? r.rule : null;
};

test("push default: does not relax for a branch a protected pattern matches (and does for the same branch without the pattern)", () => {
  assert.equal(decide("git push -u origin release/1.0", ["main", "master"]), "default-git-push");
  assert.equal(decide("git push -u origin release/1.0", ["main", "master", "release/*"]), null);
  assert.equal(decide("git push -u origin release/1.0", ["main", "master", "RELEASE/*"]), null);
});

test("branch-delete default: does not relax for a branch a protected pattern matches (and does without the pattern)", () => {
  assert.equal(decide("git branch -d release/1.0", ["main", "master"]), "default-git-branch-merged");
  assert.equal(decide("git branch -d release/1.0", ["main", "master", "release/*"]), null);
});

test("branch-delete default: letter case folds on darwin and win32 only, also for a pattern", () => {
  const list = ["main", "master", "release/*"];
  for (const p of ["darwin", "win32"] as const) assert.equal(decide("git branch -d Release/1.0", list, p), null, p);
  assert.equal(decide("git branch -d Release/1.0", list, "linux"), "default-git-branch-merged");
  assert.equal(decide("git branch -d release/1.0", list, "linux"), null);
});
