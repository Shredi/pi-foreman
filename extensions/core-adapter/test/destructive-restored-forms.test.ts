// PR B2 forms, re-based on PR C: one row per restored form, with the floor that refuses it or the judge-first label it gets (the parity test checks the whole fixture; these pin the rule names).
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
import * as os from "node:os";
import { spawnSync } from "node:child_process";

const base = fs.realpathSync(mkTestTmp("pf-restored-"));
const wt = path.join(base, "wt");
const scr = path.join(base, "tmp", "pi-foreman-scratch", "mine");
for (const d of [wt, scr]) fs.mkdirSync(d, { recursive: true });
after(() => fs.rmSync(base, { recursive: true, force: true }));

const roots = (child: boolean): GateRoots => ({ worktree: wt, scratch: [scr], tmp: [path.join(base, "tmp")], scratchBase: path.join(base, "tmp", "pi-foreman-scratch"), owned: [], install: [], roundFlow: [], handoffs: [], child, role: child ? "builder" : "foreman", tmpAccess: true });
/** The gate result: "<rule>:block" or "<rule>:ask", "<danger>:judge" when the call goes to the judge first (PR C), "allow" when nothing decided. */
const run = (tool: string, command: string, child = false): string => {
  const o = gateEvaluate(tool, { command }, wt, { env: (cwd) => baseFloorEnv(cwd, { scratch: [scr], home: "/Users/fixture", ...(child ? { child: true, builder: true } : {}) }), roots: () => roots(child) });
  const x = o.result;
  return x && "block" in x ? `${x.rule}:block` : x && "ask" in x ? `${x.rule}:ask` : o.danger ? `${o.danger.name}:judge` : "allow";
};

/** The forms that stay floors (literal system deletes, the rare local forms, a disk format in a body) and what the other restored forms are now: judge-first. */
const HARD: Array<[string, string]> = [
  ["busybox rm -rf ~", "floor-rm-system"], ["toybox rm -rf ~", "floor-rm-system"], ["busybox sh -c 'rm -rf ~'", "floor-rm-system"], ["f(){ rm -rf ~; }; f", "floor-rm-system"],
  ["f(){ mkfs.ext4 /dev/sdb; }; f", "floor-disk"],
  // round judge-first-unknown (ledger item 1): an applet behind busybox is a program the walker does not read; this line was judged before and is refused now
  ["busybox sh -c 'rm -rf /opt/x'", "floor-delete-outside"],
];
const JUDGED: Array<[string, string]> = [
  ["function g { rm -rf $1; }; g x", "danger-delete-unknown-target"], ["git clean -fd $X", "danger-delete-unknown-target"], ["git clean -fd -e keep", "danger-git"],
  ["docker exec c rm -rf /data", "danger-remote-command"], ["kubectl exec p -- rm -rf /data", "danger-remote-command"], ["cd $D && rm -rf build", "danger-delete-unknown-target"], ["find . -exec rm -rf {} +", "danger-delete-unknown-target"],
["ls | xargs shred", "danger-delete-unknown-target"], ["git -C sub clean -fd $X", "danger-delete-unknown-target"], ["echo hi > $F", "danger-unknown-write-target"], ["cat <<EOF > $F\nx\nEOF", "danger-unknown-write-target"],
  ["chmod -R 777 $X", "danger-unknown-write-target"], ["truncate -s 0 $X", "danger-unknown-write-target"], ["dd of=$X if=/dev/zero", "danger-unknown-write-target"], ["find $X -delete", "danger-delete-unknown-target"],
  ["ssh h 'ls; truncate -s 0 $X'", "danger-remote-command"],
];
test("the forms that stay floors: refused with their floor for the foreman and a child", () => {
  for (const [l, rule] of HARD) for (const child of [false, true]) assert.equal(run("bash", l, child), `${rule}:block`, `${child ? "child" : "foreman"}: ${l}`);
});

test("the restored forms that moved go to the judge first with their label, for the foreman and a child", () => {
  // a child's unresolved `cd` target is the child write check's floor (child-write-outside) before the judge-first list
  for (const [l, label] of JUDGED) for (const child of [false, true]) {
    const got = run("bash", l, child);
    if (child && got === "child-write-outside:block") continue;
    assert.equal(got, `${label}:judge`, `${child ? "child" : "foreman"}: ${l}`);
  }
});

test("the judge-first PowerShell forms: the owner's question before PR C is the judge's now", () => {
  for (const [tool, l, label] of [["powershell", "iex $s", "danger-delete-unknown-target"], ["powershell", "pwsh -EncodedCommand AAAA", "danger-delete-unknown-target"], ["powershell", "Remove-Item @p", "danger-delete-unknown-target"], ["powershell", "Get-ChildItem | Remove-Item -Recurse", "danger-delete-unknown-target"],
    // guard gaps, item 4: `f(){ rm -rf /opt/x; }; f` is the floor-refused delete at the call; a target the line cannot read keeps the judge
    ["bash", 'f(){ rm -rf "$T"; }; f', "danger-delete-unknown-target"]] as const) for (const child of [false, true]) assert.equal(run(tool, l, child), `${label}:judge`, `${child ? "child" : "foreman"}: ${l}`);
});

test("PowerShell: -LiteralPath:C:\\Windows is a system delete", () => {
  assert.equal(run("powershell", "Remove-Item -Recurse -LiteralPath:C:\\Windows"), "floor-rm-system:block");
});

test("lines the old check let run still run: narrowed redirect, ssh rm, literal iex, bare glob in the worktree, other remote kinds over ssh and in a container", () => {
  for (const l of ["echo > $F arg", "echo hi >| $F", "rm -rf *"]) assert.equal(run("bash", l), "allow", l);
  // remote commands are judge-first since the PR C security round: the judge decides, the floors add nothing
  for (const l of ["ssh host 'rm -rf /data'", "ssh host shred /x", "docker exec c shred /x"]) assert.equal(run("bash", l), "danger-remote:judge", l);
  assert.equal(run("powershell", "iex 'Get-Date'"), "allow");
});

// own-restore: a child's plain `git restore <files>` / `git checkout -- <files>` in its own linked worktree is a built-in allow (default-git-own-restore);
// every other form, session and place keeps the judge-first `danger-git`. Real temp repository with `git worktree add`, so the facts are the production ones.
const orMain = path.join(base, "orMain");
const orWt = path.join(base, "orWt");
const orScr = path.join(base, "tmp", "pi-foreman-scratch", "ownrestore");
const orGit = (cwd: string, ...a: string[]): void => { execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "ignore" }); };
fs.mkdirSync(path.join(orMain, "src"), { recursive: true });
fs.mkdirSync(orScr, { recursive: true });
for (const f of ["a.ts", "b.ts", "gone.ts"]) fs.writeFileSync(path.join(orMain, "src", f), `${f}\n`);
fs.symlinkSync("../orMain/src", path.join(orMain, "lgone")); // a tracked link that leaves the worktree
orGit(orMain, "init", "-q", "-b", "main");
orGit(orMain, "add", "-A");
orGit(orMain, "commit", "-q", "-m", "x");
orGit(orMain, "worktree", "add", "-q", "-b", "side", orWt);
fs.rmSync(path.join(orWt, "src", "gone.ts"));
fs.rmSync(path.join(orWt, "lgone")); // an allowed child write; a restore of it brings the link back
fs.symlinkSync(path.join(orWt, "src", "a.ts"), path.join(orWt, "link.ts"));
fs.mkdirSync(path.join(orWt, "nested"));
fs.writeFileSync(path.join(orWt, "nested", "n.ts"), "n\n");
orGit(path.join(orWt, "nested"), "init", "-q");

const orRoots = (o: Partial<GateRoots> = {}): GateRoots => ({ worktree: orWt, scratch: [orScr], tmp: [path.join(base, "tmp")], scratchBase: path.join(base, "tmp", "pi-foreman-scratch"), owned: [], install: [], roundFlow: [], handoffs: [], child: true, role: "builder", tmpAccess: true, ...o });
const orLinked: GitFacts = sessionGitFacts(gitFacts, () => true);
/** "allow:<rule>", "<rule>:block", "<rule>:ask", "<danger>:judge" or "pass". */
const orRun = (line: string, o: { cwd?: string; r?: Partial<GateRoots>; facts?: GitFacts; unclassified?: "judge" | "allow" } = {}): string => {
  const cwd = o.cwd ?? orWt;
  const r = orRoots(o.r);
  const out = gateEvaluate("bash", { command: line }, cwd, {
    env: (c) => baseFloorEnv(c, { scratch: [orScr], home: "/Users/fixture", ...(r.child ? { child: true, builder: r.role === "builder" } : {}) }),
    roots: () => r, facts: o.facts ?? orLinked, unclassified: o.unclassified ?? "judge",
  });
  const x = out.result;
  return x && "block" in x ? `${x.rule}:block` : x && "ask" in x ? `${x.rule}:ask` : x && "allow" in x ? `allow:${x.rule}` : out.danger ? `${out.danger.name}:judge` : "pass";
};
const orSub = path.join(orWt, "src");

test("T1: a builder's plain restore of named files in its linked worktree is a built-in allow", () => {
  for (const cwd of [orWt, orSub]) {
    const p = cwd === orWt ? "src/" : "";
    for (const l of [`git restore ${p}a.ts`, `git restore -- ${p}a.ts`, `git restore --worktree ${p}a.ts`, `git restore -W ${p}a.ts ${p}b.ts`, `git checkout -- ${p}a.ts`, `git restore ${p}gone.ts`]) assert.equal(orRun(l, { cwd }), "allow:default-git-own-restore", `${cwd}: ${l}`);
  }
  // the round session's worktree (orRoots.checkout equal to the worktree) and no checkout at all
  for (const r of [{ checkout: orWt }, { checkout: undefined }]) assert.equal(orRun("git restore src/a.ts", { r }), "allow:default-git-own-restore", JSON.stringify(r));
});

test("T2: every other form keeps the judge, also under gate.unclassified allow", () => {
  const forms = ["git restore .", "git restore ./", "git restore src", "git restore src/..", "git checkout -- .", "git restore link.ts", "git restore ../x", `git restore ${orWt}/src/a.ts`, "git restore 'src/*.ts'", "git restore :/a",
    "git restore --source=HEAD~1 src/a.ts", "git restore -s HEAD src/a.ts", "git restore --staged --worktree src/a.ts", "git restore -SW src/a.ts", "git restore --ours src/a.ts", "git restore --theirs src/a.ts", "git restore -p src/a.ts", "git restore --patch src/a.ts",
    "git restore --merge src/a.ts", "git restore --conflict=diff3 src/a.ts", "git restore --overlay src/a.ts", "git restore --pathspec-from-file=f", "git checkout -f -- src/a.ts", "git checkout HEAD -- src/a.ts",
    "X=1 git restore src/a.ts", "env GIT_WORK_TREE=/ git restore src/a.ts", "export GIT_WORK_TREE=/x; git restore src/a.ts", "declare -x GIT_DIR=/x; git restore src/a.ts", "git -C . restore src/a.ts", "git --git-dir=x restore src/a.ts", "git --work-tree=x restore src/a.ts",
    "git -c alias.r=restore r src/a.ts", "set -a; GIT_WORK_TREE=/x; git restore src/a.ts", "GIT_WORK_TREE=/x; git restore src/a.ts", "F=src/a.ts; git restore $F", 'git restore "$(echo src/a.ts)"'];
  for (const l of forms) for (const unclassified of ["judge", "allow"] as const) {
    const got = orRun(l, { unclassified });
    if (unclassified === "judge") assert.doesNotMatch(got, /^allow|^pass$/, l);
    else assert.match(got, /:(judge|block|ask)$/, `${unclassified}: ${l}`);
    assert.notEqual(got, "allow:default-git-own-restore", l);
  }
  // no `--`: not judge-first today either; it reaches the judge as unclassified (and runs only under `allow`)
  assert.equal(orRun("git checkout src/a.ts"), "danger-unclassified:judge");
  for (const [l, cwd] of [["git restore .", orSub], ["git checkout -- .", orSub], ["git restore a", path.join(orWt, "nested")], ["git restore n.ts", path.join(orWt, "nested")], ["git restore a.ts", base]] as const) assert.doesNotMatch(orRun(l, { cwd }), /^allow|^pass$/, `${cwd}: ${l}`);
});

test("T3: the foreman, a builder in the main checkout and facts without the fact keep the judge", () => {
  assert.equal(orRun("git restore src/a.ts", { r: { child: false, role: "foreman" } }), "danger-git:judge");
  assert.equal(orRun("git restore src/a.ts", { r: { worktree: orMain }, cwd: orMain }), "danger-git:judge");
  assert.equal(orRun("git restore src/a.ts", { facts: gitFacts }), "danger-git:judge");
  assert.equal(orRun("git restore src/a.ts", { facts: { ...gitFacts, isLinkedWorktree: () => false } }), "danger-git:judge");
});

test("T6: a reviewer and an explorer in a read-only round worktree are refused", () => {
  for (const role of ["reviewer", "explorer"]) assert.equal(orRun("git restore src/a.ts", { r: { role, roundReadOnly: true } }), "child-readonly-write:block", role);
});

test("T7: any other segment on the call (even a harmless assignment) keeps the judge, a steering one too", () => {
  assert.equal(orRun("FOO=1; git restore src/a.ts"), "danger-git:judge");
  assert.doesNotMatch(orRun("GIT_WORK_TREE=/x; git restore src/a.ts"), /^allow/);
});

test("T8: a git restore behind another program is no own-restore: judge-first as on main, never an allow, also under gate.unclassified allow", () => {
  for (const l of ["find src -execdir git restore a.ts \\;", "find . -exec git restore {} +", "caffeinate git restore src/a.ts"]) for (const unclassified of ["judge", "allow"] as const) {
    const got = orRun(l, { unclassified });
    assert.equal(got, "danger-unknown-program:judge", `${unclassified}: ${l}`);
  }
});

test("T9: a path the self-modification rules protect keeps the judge, under gate.unclassified judge and allow", () => {
  fs.mkdirSync(path.join(orWt, ".pi", "extensions"), { recursive: true });
  fs.mkdirSync(path.join(orWt, ".claude"), { recursive: true });
  for (const f of [".pi/settings.json", ".pi/foreman.json", ".pi/extensions/x.ts", ".claude/settings.json", ".mcp.json"]) fs.writeFileSync(path.join(orWt, f), "{}\n");
  try {
    for (const f of [".pi/settings.json", ".pi/foreman.json", ".pi/extensions/x.ts", ".claude/settings.json", ".mcp.json"]) for (const l of [`git restore ${f}`, `git checkout -- ${f}`]) for (const unclassified of ["judge", "allow"] as const) {
      assert.equal(orRun(l, { unclassified }), "danger-git:judge", `${unclassified}: ${l}`);
    }
  } finally {
    fs.rmSync(path.join(orWt, ".pi"), { recursive: true, force: true });
    fs.rmSync(path.join(orWt, ".claude"), { recursive: true, force: true });
    fs.rmSync(path.join(orWt, ".mcp.json"), { force: true });
  }
});

test("T10: a git restore inside a while or until loop (condition or body) keeps the judge; a for loop is as before", () => {
  for (const l of ["until git restore src/a.ts; do cd ..; done", "while ! git restore src/a.ts; do cd ..; done", "while true; do git restore src/a.ts; cd ..; done", "until true; do git checkout -- src/a.ts; done"]) for (const unclassified of ["judge", "allow"] as const) {
    assert.equal(orRun(l, { unclassified }), "danger-git:judge", `${unclassified}: ${l}`);
  }
  for (const unclassified of ["judge", "allow"] as const) assert.doesNotMatch(orRun("for i in 1; do git restore src/a.ts; done", { unclassified }), /^allow:default-git-own-restore$/, unclassified);
});

test("T11: the own-restore allow needs the git command alone on the call: no cd, no other command, program exactly `git`; never an allow, under judge and allow", () => {
  const lines = [
    "cd nope; git restore .", "cd nope; git restore src", "cd nope; git checkout -- .", "cd nope 2>/dev/null; git restore .", "cd nope\ngit restore .", "cd src/a.ts; git restore .", "cd nope; git restore lx",
    "git restore lgone && cd lgone && git restore a.ts",
    "./git restore src/a.ts", "bin/git restore src/a.ts", "/usr/bin/git restore src/a.ts",
    `for LANG in 1 2; do git restore src/a.ts; cd ${orMain}; done`, "for x in 1 2; do git restore src/a.ts; done",
    `git config core.worktree ${orMain}; git restore src/a.ts`, `ln -s ${orMain}/src nl && cd nl && git restore a.ts`,
    "cd src && git restore a.ts", "true && git restore src/a.ts", "git restore src/a.ts; git restore src/b.ts", "git restore src/a.ts && echo ok",
  ];
  for (const l of lines) {
    assert.doesNotMatch(orRun(l, { unclassified: "judge" }), /^allow:.*default-git-own-restore|^pass$/, `judge: ${l}`);
    const got = orRun(l, { unclassified: "allow" });
    assert.doesNotMatch(got, /default-git-own-restore/, `allow: ${l}`);
    // a form main sends to the judge (`danger-git`) is no silent pass either
    assert.doesNotMatch(got, /^pass$|^allow/, `allow: ${l} -> ${got}`);
  }
  assert.equal(orRun("git restore src/a.ts"), "allow:default-git-own-restore");
});

test("T12: a redirect, heredoc or here-string on the restore segment is no own-restore: danger-git judge under judge and allow", () => {
  for (const l of ["git restore src/a.ts > src/b.ts", "git restore src/a.ts 2>/dev/null", "git restore src/a.ts <<EOF\nx\nEOF", "git restore src/a.ts <<< x"]) {
    for (const unclassified of ["judge", "allow"] as const) assert.equal(orRun(l, { unclassified }), "danger-git:judge", `${unclassified}: ${l}`);
  }
});

// Backslash in a pathspec word is never an own-restore allow (git reads it as an escape).
{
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
}
