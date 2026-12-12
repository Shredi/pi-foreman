// own-restore: a child's plain `git restore <files>` / `git checkout -- <files>` in its own linked worktree is a built-in allow (default-git-own-restore);
// every other form, session and place keeps the judge-first `danger-git`. Real temp repository with `git worktree add`, so the facts are the production ones.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { baseFloorEnv, gateEvaluate, gitFacts } from "../gate.ts";
import type { GitFacts } from "../defaults.ts";
import { sessionGitFacts } from "../ownworktree.ts";
import type { GateRoots } from "../pathrules.ts";
import { mkTestTmp } from "./_tmpbase.ts";

const base = fs.realpathSync(mkTestTmp("pf-ownrestore-gate-"));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const main = path.join(base, "main");
const wt = path.join(base, "wt");
const scr = path.join(base, "tmp", "pi-foreman-scratch", "mine");
const git = (cwd: string, ...a: string[]): void => { execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "ignore" }); };
fs.mkdirSync(path.join(main, "src"), { recursive: true });
fs.mkdirSync(scr, { recursive: true });
for (const f of ["a.ts", "b.ts", "gone.ts"]) fs.writeFileSync(path.join(main, "src", f), `${f}\n`);
git(main, "init", "-q", "-b", "main");
git(main, "add", "-A");
git(main, "commit", "-q", "-m", "x");
git(main, "worktree", "add", "-q", "-b", "side", wt);
fs.rmSync(path.join(wt, "src", "gone.ts"));
fs.symlinkSync(path.join(wt, "src", "a.ts"), path.join(wt, "link.ts"));
fs.mkdirSync(path.join(wt, "nested"));
fs.writeFileSync(path.join(wt, "nested", "n.ts"), "n\n");
git(path.join(wt, "nested"), "init", "-q");

const roots = (o: Partial<GateRoots> = {}): GateRoots => ({ worktree: wt, scratch: [scr], tmp: [path.join(base, "tmp")], scratchBase: path.join(base, "tmp", "pi-foreman-scratch"), owned: [], install: [], roundFlow: [], handoffs: [], child: true, role: "builder", tmpAccess: true, ...o });
const linked: GitFacts = sessionGitFacts(gitFacts, () => true);
/** "allow:<rule>", "<rule>:block", "<rule>:ask", "<danger>:judge" or "pass". */
const run = (line: string, o: { cwd?: string; r?: Partial<GateRoots>; facts?: GitFacts; unclassified?: "judge" | "allow" } = {}): string => {
  const cwd = o.cwd ?? wt;
  const r = roots(o.r);
  const out = gateEvaluate("bash", { command: line }, cwd, {
    env: (c) => baseFloorEnv(c, { scratch: [scr], home: "/Users/fixture", ...(r.child ? { child: true, builder: r.role === "builder" } : {}) }),
    roots: () => r, facts: o.facts ?? linked, unclassified: o.unclassified ?? "judge",
  });
  const x = out.result;
  return x && "block" in x ? `${x.rule}:block` : x && "ask" in x ? `${x.rule}:ask` : x && "allow" in x ? `allow:${x.rule}` : out.danger ? `${out.danger.name}:judge` : "pass";
};
const sub = path.join(wt, "src");

test("T1: a builder's plain restore of named files in its linked worktree is a built-in allow", () => {
  for (const cwd of [wt, sub]) {
    const p = cwd === wt ? "src/" : "";
    for (const l of [`git restore ${p}a.ts`, `git restore -- ${p}a.ts`, `git restore --worktree ${p}a.ts`, `git restore -W ${p}a.ts ${p}b.ts`, `git checkout -- ${p}a.ts`, `git restore ${p}gone.ts`]) assert.equal(run(l, { cwd }), "allow:default-git-own-restore", `${cwd}: ${l}`);
  }
  // the round session's worktree (roots.checkout equal to the worktree) and no checkout at all
  for (const r of [{ checkout: wt }, { checkout: undefined }]) assert.equal(run("git restore src/a.ts", { r }), "allow:default-git-own-restore", JSON.stringify(r));
});

test("T2: every other form keeps the judge, also under gate.unclassified allow", () => {
  const forms = ["git restore .", "git restore ./", "git restore src", "git restore src/..", "git checkout -- .", "git restore link.ts", "git restore ../x", `git restore ${wt}/src/a.ts`, "git restore 'src/*.ts'", "git restore :/a",
    "git restore --source=HEAD~1 src/a.ts", "git restore -s HEAD src/a.ts", "git restore --staged --worktree src/a.ts", "git restore -SW src/a.ts", "git restore --ours src/a.ts", "git restore --theirs src/a.ts", "git restore -p src/a.ts", "git restore --patch src/a.ts",
    "git restore --merge src/a.ts", "git restore --conflict=diff3 src/a.ts", "git restore --overlay src/a.ts", "git restore --pathspec-from-file=f", "git checkout -f -- src/a.ts", "git checkout HEAD -- src/a.ts",
    "X=1 git restore src/a.ts", "env GIT_WORK_TREE=/ git restore src/a.ts", "export GIT_WORK_TREE=/x; git restore src/a.ts", "declare -x GIT_DIR=/x; git restore src/a.ts", "git -C . restore src/a.ts", "git --git-dir=x restore src/a.ts", "git --work-tree=x restore src/a.ts",
    "git -c alias.r=restore r src/a.ts", "set -a; GIT_WORK_TREE=/x; git restore src/a.ts", "GIT_WORK_TREE=/x; git restore src/a.ts", "F=src/a.ts; git restore $F", 'git restore "$(echo src/a.ts)"'];
  for (const l of forms) for (const unclassified of ["judge", "allow"] as const) {
    const got = run(l, { unclassified });
    if (unclassified === "judge") assert.doesNotMatch(got, /^allow|^pass$/, l);
    else assert.match(got, /:(judge|block|ask)$/, `${unclassified}: ${l}`);
    assert.notEqual(got, "allow:default-git-own-restore", l);
  }
  // no `--`: not judge-first today either; it reaches the judge as unclassified (and runs only under `allow`)
  assert.equal(run("git checkout src/a.ts"), "danger-unclassified:judge");
  for (const [l, cwd] of [["git restore .", sub], ["git checkout -- .", sub], ["git restore a", path.join(wt, "nested")], ["git restore n.ts", path.join(wt, "nested")], ["git restore a.ts", base]] as const) assert.doesNotMatch(run(l, { cwd }), /^allow|^pass$/, `${cwd}: ${l}`);
});

test("T3: the foreman, a builder in the main checkout and facts without the fact keep the judge", () => {
  assert.equal(run("git restore src/a.ts", { r: { child: false, role: "foreman" } }), "danger-git:judge");
  assert.equal(run("git restore src/a.ts", { r: { worktree: main }, cwd: main }), "danger-git:judge");
  assert.equal(run("git restore src/a.ts", { facts: gitFacts }), "danger-git:judge");
  assert.equal(run("git restore src/a.ts", { facts: { ...gitFacts, isLinkedWorktree: () => false } }), "danger-git:judge");
});

test("T6: a reviewer and an explorer in a read-only round worktree are refused", () => {
  for (const role of ["reviewer", "explorer"]) assert.equal(run("git restore src/a.ts", { r: { role, roundReadOnly: true } }), "child-readonly-write:block", role);
});

test("T7: a harmless literal assignment on the line is allowed, a steering one is not", () => {
  assert.equal(run("FOO=1; git restore src/a.ts"), "allow:default-assign+default-git-own-restore");
  assert.doesNotMatch(run("GIT_WORK_TREE=/x; git restore src/a.ts"), /^allow/);
});
