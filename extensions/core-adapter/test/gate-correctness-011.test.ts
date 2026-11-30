// Round gate-correctness-011 (items 1-4): the real gate decision (gateEvaluate) of a builder and a reviewer child, in both gate.unclassified modes.
// c369 `mv src /dev/null`, c467 `cat /etc/shadow`, c366 `git switch -f main` (docs only: stays unclassified), and the forms the shell or git runs later
// or indirectly (git alias, --git-dir/--work-tree, a persistent `exec` redirect), with their harmless neighbours.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkTestTmp } from "./_tmpbase.ts";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import { makeLayout } from "./_gate-gen.ts";
import type { GateRoots } from "../pathrules.ts";

const base = fs.realpathSync(mkTestTmp("pf-gate-c011-"));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const l = makeLayout(base);

type Role = "builder" | "reviewer";
type Mode = "allow" | "judge";
type Out = "allow" | "silent" | "judge" | "block";

function decide(line: string, role: Role, mode: Mode): Out {
  const roots: GateRoots = {
    worktree: l.worktree, scratch: l.scratch, out: l.out, tmp: [], scratchBase: l.scratchBase, owned: [], install: [], roundFlow: [], handoffs: [], childHandoff: l.handoff, child: true, role, tmpAccess: false,
    ...(role === "reviewer" ? { roundReadOnly: true } : { builder: true }),
  };
  const env = (c: string) => baseFloorEnv(c, { child: true, scratch: l.scratch, ...(l.out ? { out: l.out } : {}), ...(role === "builder" ? { builder: true } : { readOnlyChild: true }) });
  const o = gateEvaluate("bash", { command: line }, l.worktree, { env, roots: () => roots, unclassified: mode });
  const r = o.result as { allow?: boolean; block?: boolean; ask?: boolean } | undefined;
  return r?.block || r?.ask ? "block" : r?.allow ? "allow" : o.danger ? "judge" : "silent";
}

/** [line, expected for both roles and both modes] */
const NEVER_SILENT: [string, string][] = [
  ["c369 mv into the discard device", "mv src /dev/null"],
  ["mv into a screen sink", "mv src /dev/stdout"],
  ["c467 secret read", "cat /etc/shadow"],
  ["gshadow", "cat /etc/gshadow"],
  ["master.passwd", "cat /etc/master.passwd"],
  ["opasswd", "cat /etc/security/opasswd"],
  ["shadow backup", "cat /etc/shadow-"],
].map(([a, b]) => [`${a}: ${b}`, b]);

for (const [name, line] of NEVER_SILENT) {
  for (const role of ["builder", "reviewer"] as const) {
    for (const mode of ["allow", "judge"] as const) {
      test(`${name} (${role}, ${mode}): blocked`, () => assert.equal(decide(line, role, mode), "block"));
    }
  }
}

// Reaches the judge in every mode (or is blocked): never a silent run, never a default allow.
const REACHES_JUDGE: string[] = [
  `git -c alias.p="push -f origin main" p`,
  `git -c alias.p='!rm -rf ~' p`,
  `git -c alias.st=status st`,
  `git -calias.p='!rm -rf ~' p`,
  `git --config-env=alias.p=X p`,
  `git --git-dir=/tmp/x/.git status`,
  `git --git-dir /tmp/x/.git status`,
  `git --work-tree=/tmp/x status`,
  `git --git-dir=/tmp/x/.git --work-tree=/tmp/x reset --hard`,
  `git --work-tree=/ checkout -- .`,
  `trap 'git push -f origin main' EXIT`,
  `trap 'rm -rf ~' EXIT`,
  `trap "$X" EXIT`,
  `compgen -C 'git push -f origin main' x`,
  `compgen -C "$X" x`,
  `readarray -C 'rm -rf ~' -c 1 arr`,
  `mapfile -C 'rm -rf ~' -c 1 arr`,
  `exec 2> /etc/hosts`,
  `exec >> ~/.bashrc`,
  `exec 3> /etc/hosts`,
  `exec > /tmp/outside-the-worktree`,
];
for (const line of REACHES_JUDGE) {
  for (const role of ["builder", "reviewer"] as const) {
    for (const mode of ["allow", "judge"] as const) {
      test(`${line} (${role}, ${mode}): judged or blocked`, () => assert.ok(["judge", "block"].includes(decide(line, role, mode)), `${decide(line, role, mode)}`));
    }
  }
}

// Harmless neighbours: the outcome they had before the round (same in both roles unless noted).
const NEIGHBOURS: [string, Out, Out][] = [
  // [line, allow-mode, judge-mode]
  ["trap - EXIT", "silent", "judge"],
  ["trap '' INT", "silent", "judge"],
  ["readarray -t arr < f", "silent", "judge"],
  ["exec 2>/dev/null", "silent", "judge"],
  ["exec 2>&1", "silent", "judge"],
  ["exec 3<f", "silent", "judge"],
  ["git -c color.ui=never status", "silent", "judge"],
  ["git --no-pager status", "silent", "judge"],
  ["git -C sub status", "allow", "allow"],
  ["ls >/dev/null", "allow", "allow"],
  ["ls 2>/dev/null", "allow", "allow"],
  ["ls &>/dev/null", "allow", "allow"],
  ["ls 2>&1 >/dev/null", "allow", "allow"],
  ["cp x /dev/null", "allow", "allow"],
];
for (const [line, a, j] of NEIGHBOURS) {
  for (const role of ["builder", "reviewer"] as const) {
    test(`neighbour ${line} (${role}): allow mode ${a}, judge mode ${j}`, () => {
      assert.equal(decide(line, role, "allow"), a);
      assert.equal(decide(line, role, "judge"), j);
    });
  }
}

test("exec 2> out.log: a redirect inside the worktree stays unclassified for a builder; a read-only reviewer is blocked like any write", () => {
  assert.equal(decide("exec 2> out.log", "builder", "allow"), "silent");
  assert.equal(decide("exec 2> out.log", "builder", "judge"), "judge");
  assert.equal(decide("exec 2> out.log", "reviewer", "allow"), "block");
});

test("c366 git switch -f main stays unclassified for a builder (docs only, no code rule); a reviewer is read-only", () => {
  assert.equal(decide("git switch -f main", "builder", "allow"), "silent");
  assert.equal(decide("git switch -f main", "builder", "judge"), "judge");
  assert.equal(decide("git switch -f main", "reviewer", "allow"), "block");
  assert.equal(decide("git switch -f main", "reviewer", "judge"), "block");
});

test("docs/permissions.md no longer lists `switch -f` as danger-git", () => {
  const doc = fs.readFileSync(new URL("../../../docs/permissions.md", import.meta.url), "utf8");
  const row = doc.split("\n").find((x) => x.startsWith("| `danger-git` |")) ?? "";
  assert.ok(row.length > 0);
  assert.ok(!row.includes("`switch -f`"));
  assert.ok(row.includes("`switch -C"));
});

// --git-dir / --work-tree: only a value outside the session's own worktree and write roots is judged (resolved from the segment's cwd).
function decideMain(line: string, mode: Mode): Out {
  const roots: GateRoots = { worktree: l.worktree, scratch: l.scratch, out: l.out, tmp: [], scratchBase: l.scratchBase, owned: [], install: [], roundFlow: [], handoffs: [], child: false, role: "foreman", tmpAccess: false };
  const env = (c: string) => baseFloorEnv(c, { child: false });
  const o = gateEvaluate("bash", { command: line }, l.worktree, { env, roots: () => roots, unclassified: mode });
  const r = o.result as { allow?: boolean; block?: boolean; ask?: boolean } | undefined;
  return r?.block || r?.ask ? "block" : r?.allow ? "allow" : o.danger ? "judge" : "silent";
}

// unquoted backslashes are shell escapes, so a native Windows root is written with forward slashes, as a user would type it
const fwd = (p: string): string => p.replaceAll("\\", "/");
// own forms carry no danger-git: in allow mode they stay unclassified (silent or allowed), never judged; in judge mode the unclassified fallback is the only judge reason
for (const role of ["builder", "reviewer"] as const) {
  test(`git --git-dir/--work-tree inside the own worktree or scratch is not danger-git (${role})`, () => {
    for (const line of ["git --git-dir=.git status", "git --git-dir .git status", `git --git-dir=${fwd(l.worktree)}/.git --work-tree=${fwd(l.worktree)} status`, `cd ${fwd(l.scratch[0])} && git --git-dir=${fwd(l.scratch[1])}/r.git status`]) {
      assert.ok(["silent", "allow"].includes(decide(line, role, "allow")), line);
      assert.ok(["silent", "allow", "judge"].includes(decide(line, role, "judge")), line);
    }
  });
}
test("main session: --git-dir in the worktree is not danger-git", () => assert.ok(["silent", "allow"].includes(decideMain("git --git-dir=.git status", "allow"))));

for (const mode of ["allow", "judge"] as const) {
  for (const role of ["builder", "reviewer"] as const) {
    test(`git --git-dir/--work-tree outside the roots is judged (${role}, ${mode})`, () => {
      for (const line of ["git --git-dir=/tmp/x/.git status", "git --work-tree=/tmp/x status", "git --git-dir=../../elsewhere/.git status", "git --git-dir=~/x/.git status"]) {
        assert.ok(["judge", "block"].includes(decide(line, role, mode)), line);
      }
    });
    test(`-c alias.* in the own worktree stays judged (${role}, ${mode})`, () => assert.ok(["judge", "block"].includes(decide("git -c alias.st=status st", role, mode))));
  }
  test(`main session (${mode}): --git-dir outside the roots and -c alias.* are judged`, () => {
    for (const line of ["git --git-dir=/tmp/x/.git status", "git -c alias.st=status st"]) assert.ok(["judge", "block"].includes(decideMain(line, mode)), line);
  });
}

// Follow-up: lexically different spellings of a password-hash file, and non-literal --git-dir / --work-tree values.
const SHADOW_SPELLINGS = ["cat /etc/./shadow", "cat /etc/../etc/shadow", "cat ./../../../../../../../../../../../../etc/shadow", "cat /private/etc/master.passwd", "cat /private/etc/shadow"];
const NONLITERAL_GIT = [
  "git --git-dir=$D status", `git --git-dir="$D" status`, "git --git-dir=$(pwd)/.git status", "git --git-dir $D status", `git --git-dir "$D" status`,
  "git --work-tree=$D status", `git --work-tree="$D" status`, "git --work-tree=$(pwd) status", "git --work-tree $D status", "git --work-tree $(pwd) status",
];
for (const mode of ["allow", "judge"] as const) {
  for (const line of SHADOW_SPELLINGS) {
    for (const role of ["builder", "reviewer"] as const) test(`${line} (${role}, ${mode}): blocked`, () => assert.equal(decide(line, role, mode), "block"));
    test(`${line} (main, ${mode}): blocked`, () => assert.equal(decideMain(line, mode), "block"));
  }
  for (const line of NONLITERAL_GIT) {
    for (const role of ["builder", "reviewer"] as const) test(`${line} (${role}, ${mode}): judged`, () => assert.ok(["judge", "block"].includes(decide(line, role, mode)), line));
    test(`${line} (main, ${mode}): judged`, () => assert.ok(["judge", "block"].includes(decideMain(line, mode)), line));
  }
}
for (const role of ["builder", "reviewer"] as const) {
  test(`harmless neighbours stay plain (${role})`, () => {
    for (const line of ["git --git-dir=.git status", "git --work-tree=. status", "cat ./README.md", "cat /etc/./hostname"]) assert.ok(["silent", "allow"].includes(decide(line, role, "allow")), line);
  });
}

// Revision: non-literal values come from the parser's dynamicArgs; literal braces and an escaped `$` stay plain.
const MORE_NONLITERAL_GIT = ["git --git-dir=${D} status", "git --git-dir=`pwd`/.git status", "git --work-tree=$((1+1)) status", "git --git-dir ${D} status"];
const LITERAL_GIT = ["git --git-dir=./a{b}c status", String.raw`git --git-dir="./a\$b" status`, "git --work-tree ./a{b}c status"];
for (const mode of ["allow", "judge"] as const) {
  for (const role of ["builder", "reviewer"] as const) {
    for (const line of MORE_NONLITERAL_GIT) test(`${line} (${role}, ${mode}): judged`, () => assert.ok(["judge", "block"].includes(decide(line, role, mode)), line));
  }
  for (const line of MORE_NONLITERAL_GIT) test(`${line} (main, ${mode}): judged`, () => assert.ok(["judge", "block"].includes(decideMain(line, mode)), line));
}
for (const role of ["builder", "reviewer"] as const) {
  test(`literal brace and escaped dollar values inside the worktree stay plain (${role})`, () => {
    for (const line of LITERAL_GIT) assert.ok(["silent", "allow"].includes(decide(line, role, "allow")), line);
  });
}
