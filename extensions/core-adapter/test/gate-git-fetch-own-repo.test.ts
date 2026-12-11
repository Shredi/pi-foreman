// judge-asks item 4 (D354): `git -C <repo> fetch` (plain form) in the main session runs by default when <repo> lies in an `auto` work folder; every other form keeps today's result.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { gateEvaluate, type GateOutcome } from "../gate.ts";
import type { GitFacts } from "../defaults.ts";
import type { GateRoots } from "../pathrules.ts";
import type { FloorEnv } from "../floors.ts";
import { mkTestTmp } from "./_tmpbase.ts";
import { shPath } from "./_shpath.ts";

const base = fs.realpathSync(mkTestTmp("pf-fetch-own-"));
const wt = path.join(base, "wt");
const scr = path.join(base, "tmp", "pi-foreman-scratch", "mine");
const tmpDir = path.join(base, "tmp");
const work = path.join(base, "work");
const repo = path.join(work, "repo");
const readWork = path.join(base, "readwork");
const readRepo = path.join(readWork, "repo");
const homeRepo = path.join(base, "home", "other");
const pkg = path.join(work, "pkg");
const pkgRepo = path.join(pkg, "sub");
const wtInWork = path.join(work, "own-wt");
/** A valid git directory (git skips a `.git` without HEAD, objects and refs and walks up). */
const mkGit = (g: string): void => {
  fs.mkdirSync(path.join(g, "objects"), { recursive: true });
  fs.mkdirSync(path.join(g, "refs"), { recursive: true });
  fs.writeFileSync(path.join(g, "HEAD"), "ref: refs/heads/main\n");
};
for (const d of [wt, scr, repo, readRepo, homeRepo, pkgRepo, wtInWork]) mkGit(path.join(d, ".git"));
after(() => fs.rmSync(base, { recursive: true, force: true }));

const roots = (o: Partial<GateRoots> = {}): GateRoots => ({
  worktree: wt, scratch: [scr], tmp: [tmpDir, "/tmp"], scratchBase: path.join(tmpDir, "pi-foreman-scratch"), owned: [], install: [], roundFlow: [], handoffs: [],
  child: false, role: "foreman", tmpAccess: true, agentDir: path.join(base, "agent"), pkgRoot: pkg, workFolders: [{ path: work, mode: "auto" }, { path: readWork, mode: "read" }], ...o,
});
const facts: GitFacts = { currentBranch: () => "round/x", protectedBranches: () => ["main"], pushConfigured: () => false, hasUpstream: () => false, ownBranches: () => ["round/x"], isOwnWorktree: (d) => d === wtInWork || d === wt };
const env: FloorEnv = { cwd: wt, home: "/pf-fetch/home", agentDir: "/pf-fetch/agent", platform: process.platform, protectedBranches: ["main"], currentBranch: () => "round/x", remoteHead: () => "main", writeRoots: [wt, scr, tmpDir, "/tmp"] };
const sh = (line: string, r: GateRoots = roots(), prot?: object[]): GateOutcome => gateEvaluate("bash", { command: line }, wt, { env: () => env, roots: () => r, facts, ...(prot ? { protected: prot as never } : {}) });
const rule = (o: GateOutcome): string | null => (o.result && "allow" in o.result ? o.result.rule : null);
const shape = (o: GateOutcome): string => JSON.stringify({ d: o.danger?.name ?? null, r: o.result });
const LABEL = "default-git-fetch-own-repo";

test("a plain fetch with -C into a repository in an auto work folder runs by default", () => {
  for (const f of ["fetch origin", "fetch --tags origin", "fetch", "fetch --prune --quiet origin main"]) {
    const o = sh(`git -C ${shPath(repo)} ${f}`);
    assert.equal(rule(o), LABEL, `${f}: ${shape(o)}`);
  }
});

test("the same fetch keeps today's handling in a read-mode folder, a home repository outside the work folders, and under the package root", () => {
  for (const d of [readRepo, homeRepo, pkgRepo]) {
    const o = sh(`git -C ${shPath(d)} fetch origin`);
    assert.notEqual(rule(o), LABEL, `${d}: ${shape(o)}`);
    assert.ok(!/default-git-fetch/.test(rule(o) ?? ""), `${d}: ${shape(o)}`);
  }
  assert.equal(sh(`git -C ${shPath(homeRepo)} fetch origin`).danger?.name, "danger-git");
});

test("a fetch that could write a local branch or run a program keeps today's handling", () => {
  for (const f of ["fetch origin main:main", "fetch --update-head-ok origin", "fetch --upload-pack=x origin", "fetch origin +main:refs/heads/main"]) {
    const o = sh(`git -C ${shPath(repo)} ${f}`);
    assert.ok(!/default-git/.test(rule(o) ?? ""), `${f}: ${shape(o)}`);
  }
  for (const line of [`git -C ${shPath(repo)} -c x=y fetch origin`, `git -c x=y -C ${shPath(repo)} fetch origin`, `git --git-dir=${shPath(repo)}/.git fetch origin`]) {
    const o = sh(line);
    assert.ok(!/default-git/.test(rule(o) ?? ""), `${line}: ${shape(o)}`);
  }
});

test("other git writes with -C in an auto work folder stay without a default", () => {
  for (const f of ["pull --ff-only", "commit -m x", "add -A", "push origin HEAD"]) {
    const o = sh(`git -C ${shPath(repo)} ${f}`);
    assert.ok(!/default-git/.test(rule(o) ?? ""), `${f}: ${shape(o)}`);
  }
});

test("a fetch into the session's own worktree keeps default-git-fetch; an own worktree elsewhere in a work folder keeps today's result, not the new label", () => {
  assert.equal(rule(sh(`git -C ${shPath(wt)} fetch origin`)), "default-git-fetch");
  assert.equal(rule(sh(`git -C ${shPath(wtInWork)} fetch origin`)), rule(sh(`git -C ${shPath(wtInWork)} fetch origin`, roots({ workFolders: [{ path: work, mode: "read" }] }))));
  assert.notEqual(rule(sh(`git -C ${shPath(wtInWork)} fetch origin`)), LABEL);
});

test("a protected target still asks first", () => {
  const o = sh(`git -C ${shPath(repo)} fetch origin`, roots(), [{ id: "P1", kind: "command", glob: "git", source: "user" }]);
  assert.notEqual(rule(o), LABEL, shape(o));
  assert.ok(!o.result || !("allow" in o.result), shape(o));
});

test("a child session never gets the label", () => {
  const o = sh(`git -C ${shPath(repo)} fetch origin`, roots({ child: true, workFolders: [], role: "builder" }));
  assert.notEqual(rule(o), LABEL, shape(o));
});

test("the cd form keeps today's result", () => {
  const o = sh(`cd ${shPath(repo)} && git fetch origin`);
  assert.ok(!/default-git/.test(rule(o) ?? ""), shape(o));
});

// ledger item 9: the label needs the repository git really uses (not just the -C folder) inside the same auto work folder
const outsideParent = path.join(base, "outer");
fs.mkdirSync(path.join(outsideParent, ".git"), { recursive: true });
const outsideGit = path.join(outsideParent, ".git");
const mkDir = (p: string): string => (fs.mkdirSync(p, { recursive: true }), p);

test("git -C into a folder without .git (git walks up into a parent repository outside the work folder) gets no label", () => {
  const d = mkDir(path.join(work, "nogit"));
  assert.ok(!/default-git/.test(rule(sh(`git -C ${shPath(d)} fetch origin`)) ?? ""));
  const plain = path.join(work, "plainrepo");
  mkGit(path.join(plain, ".git"));
  assert.equal(rule(sh(`git -C ${shPath(plain)} fetch origin`)), LABEL);
});

test("a .git file whose gitdir points outside the work folder gets no label; one pointing inside gets it", () => {
  const out = mkDir(path.join(work, "ptr-out"));
  fs.writeFileSync(path.join(out, ".git"), `gitdir: ${outsideGit}\n`);
  const o = sh(`git -C ${shPath(out)} fetch origin`);
  assert.notEqual(rule(o), LABEL, shape(o));
  const rel = mkDir(path.join(work, "ptr-rel"));
  fs.writeFileSync(path.join(rel, ".git"), "gitdir: ../../outer/.git\n");
  assert.notEqual(rule(sh(`git -C ${shPath(rel)} fetch origin`)), LABEL);
  const mainGit = mkDir(path.join(work, "main-repo", ".git", "worktrees", "linked"));
  const linked = mkDir(path.join(work, "linked-wt"));
  fs.writeFileSync(path.join(mainGit, "commondir"), "../..\n");
  fs.writeFileSync(path.join(linked, ".git"), `gitdir: ${mainGit}\n`);
  assert.equal(rule(sh(`git -C ${shPath(linked)} fetch origin`)), LABEL);
});

test("a linked worktree whose commondir lies outside the work folder gets no label", () => {
  const gd = mkDir(path.join(work, "gd-store", "worktrees", "w"));
  fs.writeFileSync(path.join(gd, "commondir"), `${outsideGit}\n`);
  const w = mkDir(path.join(work, "linked-out"));
  fs.writeFileSync(path.join(w, ".git"), `gitdir: ${gd}\n`);
  const o = sh(`git -C ${shPath(w)} fetch origin`);
  assert.notEqual(rule(o), LABEL, shape(o));
});

test("an unreadable or malformed .git file, and -C <repo>/.git, get no label", () => {
  const bad = mkDir(path.join(work, "badfile"));
  fs.writeFileSync(path.join(bad, ".git"), "nonsense\n");
  assert.notEqual(rule(sh(`git -C ${shPath(bad)} fetch origin`)), LABEL);
  assert.notEqual(rule(sh(`git -C ${shPath(repo)}/.git fetch origin`)), LABEL);
});

// ledger item 9, revision: the exact git forms (a path with edge whitespace or a newline, an invalid .git directory, a `-C` word with `..` after a link)
const outsideLink = (name: string, target: string): void => fs.symlinkSync(target, path.join(work, name));

test("case A: a .git file with gitdir path edge whitespace, two spaces after gitdir:, or a newline in the path gets no label", () => {
  const g = mkDir(path.join(work, "gA"));
  mkGit(g);
  outsideLink("gA ", path.join(outsideParent, ".git"));
  for (const [n, body] of [["a-trail", `gitdir: ${g} \n`], ["a-two", `gitdir:  ${g}\n`], ["a-nl", `gitdir: ${g}\n${g}\n`], ["a-lead", `gitdir: \t${g}\n`], ["a-noprefix", `gitdir:${g}\n`]] as const) {
    const d = mkDir(path.join(work, n));
    fs.writeFileSync(path.join(d, ".git"), body);
    const o = sh(`git -C ${shPath(d)} fetch origin`);
    assert.notEqual(rule(o), LABEL, `${n}: ${shape(o)}`);
  }
  const ok = mkDir(path.join(work, "a-ok"));
  fs.writeFileSync(path.join(ok, ".git"), `gitdir: ${g}\r\n`);
  assert.equal(rule(sh(`git -C ${shPath(ok)} fetch origin`)), LABEL);
});

test("case B: a commondir with edge whitespace or an inner newline gets no label; a clean one gets it", () => {
  const common = mkDir(path.join(work, "cB"));
  mkGit(common);
  outsideLink("cB ", path.join(outsideParent, ".git"));
  for (const [n, body] of [["b-trail", `${common} \n`], ["b-lead", ` ${common}\n`], ["b-nl", `${common}\n${common}\n`], ["b-ok", `${common}\r\n`]] as const) {
    const gd = mkDir(path.join(work, `gd-${n}`));
    fs.writeFileSync(path.join(gd, "commondir"), body);
    const d = mkDir(path.join(work, n));
    fs.writeFileSync(path.join(d, ".git"), `gitdir: ${gd}\n`);
    const o = sh(`git -C ${shPath(d)} fetch origin`);
    if (n === "b-ok") assert.equal(rule(o), LABEL, shape(o));
    else assert.notEqual(rule(o), LABEL, `${n}: ${shape(o)}`);
  }
});

test("case E: an invalid .git directory (git walks up) gets no label", () => {
  for (const [n, parts] of [["e-empty", []], ["e-nohead", ["objects/", "refs/"]], ["e-noobjects", ["HEAD", "refs/"]], ["e-norefs", ["HEAD", "objects/"]], ["e-headdir", ["HEAD/", "objects/", "refs/"]]] as const) {
    const d = mkDir(path.join(work, n));
    const g = mkDir(path.join(d, ".git"));
    for (const p of parts) p.endsWith("/") ? mkDir(path.join(g, p)) : fs.writeFileSync(path.join(g, p), "x\n");
    const o = sh(`git -C ${shPath(d)} fetch origin`);
    assert.notEqual(rule(o), LABEL, `${n}: ${shape(o)}`);
  }
});

test("case F: -C <repo>/lnk/.. where lnk links outside (the OS resolves the link before ..) gets no label", () => {
  const f = mkDir(path.join(work, "F"));
  mkGit(path.join(f, ".git"));
  fs.mkdirSync(path.join(outsideParent, "x"), { recursive: true });
  fs.symlinkSync(path.join(outsideParent, "x"), path.join(f, "lnk"));
  const o = sh(`git -C ${shPath(f)}/lnk/.. fetch origin`);
  assert.notEqual(rule(o), LABEL, shape(o));
  const real = mkDir(path.join(f, "sub"));
  assert.ok(real);
  assert.equal(rule(sh(`git -C ${shPath(f)}/sub/.. fetch origin`)), LABEL);
});

// ledger item 9, revision 2: outer guard (no `.git` above the work folder) and inner guard (every `.git` up to the folder root points inside)
const walkFolder = path.join(base, "walkhost", "work2");
const walkRoots = (): GateRoots => roots({ workFolders: [{ path: work, mode: "auto" }, { path: walkFolder, mode: "auto" }] });
const gitFiles = (g: string, f: string, body: string): void => (fs.writeFileSync(path.join(mkDir(g), f), body), undefined);
/** The H layouts: a `.git` directory of valid shape that git itself still rejects (it then walks up). */
const hLayouts: Array<[string, (d: string) => void]> = [
  ["H1-empty-HEAD", (d) => { mkGit(path.join(d, ".git")); fs.writeFileSync(path.join(d, ".git", "HEAD"), ""); }],
  ["H2-garbage-HEAD", (d) => { mkGit(path.join(d, ".git")); fs.writeFileSync(path.join(d, ".git", "HEAD"), "garbage\n"); }],
  ["H3-commondir-bare", (d) => { mkGit(path.join(d, ".git")); fs.writeFileSync(path.join(d, ".git", "commondir"), `${mkDir(path.join(d, "..", "emptycommon"))}\n`); }],
  ["H4-objects-noexec", (d) => { mkGit(path.join(d, ".git")); fs.chmodSync(path.join(d, ".git", "objects"), 0o000); }],
];

test("the fixture root has no .git above it (the outer guard is judged by the fixtures only)", () => {
  for (let p = base; ; p = path.dirname(p)) {
    assert.ok(!fs.existsSync(path.join(p, ".git")), p);
    if (path.dirname(p) === p) break;
  }
});

test("H1-H4: git walks up into a repository above the work folder: no label; without one the label stays", () => {
  mkGit(path.join(base, "walkhost", ".git"));
  for (const [n, make] of hLayouts) {
    const out = mkDir(path.join(walkFolder, n));
    make(out);
    const o = sh(`git -C ${shPath(out)} fetch origin`, walkRoots());
    assert.notEqual(rule(o), LABEL, `${n} with outer repo: ${shape(o)}`);
    const inn = mkDir(path.join(work, `inner-${n}`));
    make(inn);
    assert.equal(rule(sh(`git -C ${shPath(inn)} fetch origin`)), LABEL, `${n} without outer repo`);
  }
  for (const [n] of hLayouts) fs.chmodSync(path.join(walkFolder, n, ".git", "objects"), 0o755);
  for (const [n] of hLayouts) fs.chmodSync(path.join(work, `inner-${n}`, ".git", "objects"), 0o755);
});

test("an outer .git file above the work folder also gives no label", () => {
  const host = path.join(base, "walkhost2");
  const folder = mkDir(path.join(host, "work3"));
  gitFiles(host, ".git", "gitdir: nowhere\n");
  const d = mkDir(path.join(folder, "r"));
  mkGit(path.join(d, ".git"));
  const o = sh(`git -C ${shPath(d)} fetch origin`, roots({ workFolders: [{ path: folder, mode: "auto" }] }));
  assert.notEqual(rule(o), LABEL, shape(o));
});

test("an ancestor inside the work folder whose .git file points outside, with an invalid inner .git, gets no label", () => {
  const anc = mkDir(path.join(work, "anc"));
  fs.writeFileSync(path.join(anc, ".git"), `gitdir: ${outsideGit}\n`);
  const inner = mkDir(path.join(anc, "inner"));
  mkGit(path.join(inner, ".git"));
  fs.writeFileSync(path.join(inner, ".git", "HEAD"), "");
  const o = sh(`git -C ${shPath(inner)} fetch origin`);
  assert.notEqual(rule(o), LABEL, shape(o));
  const sub = mkDir(path.join(anc, "plainsub"));
  mkGit(path.join(sub, ".git"));
  assert.notEqual(rule(sh(`git -C ${shPath(sub)} fetch origin`)), LABEL);
});
