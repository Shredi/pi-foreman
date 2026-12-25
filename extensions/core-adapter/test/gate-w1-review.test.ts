import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import { trackedTmp } from "./_tmpbase.ts";

const shellPath = (p: string): string => p.replaceAll("\\", "/");
const git = 'git -C "$D" add x';
const modes = ["allow", "judge"] as const;

export function refusalCases(wt: string, outside: string, scratch: string): [string, string, string][] {
  return [
    ["builder", "git -C sub status > sub/../.pi/settings.json", "child-write-outside"],
    ["builder", "git -C sub status > sub/../.claude/settings.json", "child-write-outside"],
    ["builder", `git -C '${scratch}' status > sub/../.pi/settings.json`, "child-write-outside"],
    ["builder", `git -C '${scratch}' status > sub/../.claude/settings.json`, "child-write-outside"],
    ["reviewer", `git -C '${scratch}' status > sub/../f`, "child-write-outside"],
    ["builder", `${git}; git archive -o '${outside}/f' HEAD`, "child-write-outside"],
    ["builder", `${git}; git bundle create '${outside}/f' HEAD`, "child-write-outside"],
    ["builder", `${git}; git format-patch -o '${outside}' HEAD`, "child-write-outside"],
    ["builder", `${git}; git checkout-index --prefix='${outside}/'`, "child-write-outside"],
    ["builder", `git -C add -C "$D" --git-dir='${outside}' add x`, "child-write-outside"],
    ["builder", `git -C add -C "$D" --work-tree='${outside}' add x`, "child-write-outside"],
    ["reviewer", `git -C add -C "$D" --work-tree='${wt}' add x`, "child-readonly-write"],
    ["reviewer", `git -C add -C "$D" --git-dir='${wt}' add x`, "child-readonly-write"],
    ["builder", `${git}; > '${outside}/f'`, "child-write-outside"],
    ["builder", `> '${outside}/f'; ${git}`, "child-write-outside"],
    ["builder", `${git}; a=1 > '${outside}/f'`, "child-write-outside"],
    // a bare redirect counts as a write now and gets the rule of its twin `${git}; : > f`
    ["reviewer", `${git}; > f`, "child-write-outside"],
    ["builder", `git -C "$D" --namespace foo -C '${outside}' add x`, "child-write-outside"],
    ["reviewer", `git -C "$D" --namespace foo -C '${outside}' add x`, "child-readonly-write"],
    ["builder", 'git -C "$D" --namespace foo -C "$PWD" add x', "child-write-outside"],
    ["reviewer", 'git -C "$D" --namespace foo -C "$PWD" add x', "child-readonly-write"],
    ["builder", 'd=$(mktemp -d "$FOREMAN_SCRATCH/refs.XXXXXX"); git -C "$d" init -q; git -C "$d" symbolic-ref demo refs/heads/one; ls -la "$d/.git"', "child-write-outside"],
  ];
}

function fixture() {
  const base = fs.realpathSync.native(trackedTmp("pf-w1-review-"));
  const wt = path.join(base, "wt");
  const outside = path.join(base, "outside");
  const scratch = path.join(base, "scratch");
  for (const dir of [wt, outside, scratch]) fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
  fs.mkdirSync(path.join(wt, "sub", "sub"));
  fs.symlinkSync(path.join(outside, "sub"), path.join(wt, "link"), process.platform === "win32" ? "junction" : "dir");
  const run = (command: string, role: string, unclassified: typeof modes[number]) => gateEvaluate("bash", { command }, wt, {
    env: (cwd) => baseFloorEnv(cwd, { child: role !== "main", writeRoots: [wt, scratch] }),
    roots: () => ({ worktree: wt, child: role !== "main", role, roundReadOnly: role === "reviewer", scratch: [scratch], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], tmpAccess: false }),
    unclassified,
  });
  return { wt: shellPath(wt), outside: shellPath(outside), scratch: shellPath(scratch), run };
}

test("W1 review: fixed Git and redirect refusals match main", () => {
  const { wt, outside, scratch, run } = fixture();
  const mismatches: string[] = [];
  for (const [role, line, expected] of refusalCases(wt, outside, scratch)) for (const mode of modes) {
    const o = run(line, role, mode);
    if (!o.result || !("block" in o.result) || o.result.rule !== expected) mismatches.push(`${role}/${mode}: ${line}: expected ${expected}, got ${o.result?.rule}`);
  }
  const namespace = 'git --namespace foo -C "$D" add x';
  for (const mode of modes) {
    assert.equal(run(namespace, "reviewer", mode).result?.rule, "child-readonly-write");
    for (const role of ["builder", "main"]) {
      const o = run(namespace, role, mode);
      assert.equal(o.result, undefined);
      assert.equal(o.danger?.name, mode === "judge" ? "danger-unclassified" : undefined);
    }
  }
  assert.deepEqual(mismatches, []);
});

test("W1.2: redirects with a different opener cwd stay refused", () => {
  const { run } = fixture();
  for (const line of [
    "git -C sub status > sub/../f",
    "env -C sub echo x > sub/../f",
    "env --chdir=sub sh -c 'echo x' > sub/../f",
    "{ cd sub; echo x; } > sub/../f",
    "(pushd sub; echo x) > sub/../f",
    "bash -c 'cd sub; echo x' > sub/../f",
    "eval 'cd sub; echo x' > sub/../f",
  ]) for (const mode of modes) assert.equal(run(line, "builder", mode).result?.rule, "child-write-outside", line);
  for (const mode of modes) assert.equal(run("sudo -D sub echo x > sub/../f", "builder", mode).result?.rule, "floor-privilege");
});

test("W1.2: an otherwise admissible redirect keeps each downstream protection", () => {
  const { wt, outside, run } = fixture();
  for (const [role, traversed, plain, expected] of [
    ["builder", "sub/../.pi/settings.json", ".pi/settings.json", "selfmod-project-settings"],
    ["builder", "sub/../.claude/settings.json", ".claude/settings.json", "selfmod-project-claude"],
    ["builder", "sub/../.git/f", ".git/f", "child-write-outside"],
    ["builder", "sub/../.workflow/permissions.json", ".workflow/permissions.json", "floor-policy-file"],
    ["reviewer", "sub/../f", "f", "child-readonly-write"],
    ["builder", "link/../f", `${outside}/f`, "child-write-outside"],
  ]) for (const mode of modes) {
    const spell = (target: string) => `echo x > '${target}'`;
    assert.equal(run(spell(traversed), role, mode).result?.rule, expected, traversed);
    assert.equal(run(spell(plain), role, mode).result?.rule, expected, plain);
  }
  for (const line of ["echo x > sub/../f", "git -C . status > sub/../f", "cd sub && echo x > sub/../f", "env -C sub sh -c 'echo x > sub/../f'"]) for (const mode of modes) {
    const o = run(line, "builder", mode);
    assert.equal(o.result, undefined, `${wt}: ${line}`);
    assert.equal(o.danger?.name, mode === "judge" ? "danger-unclassified" : undefined, line);
  }
});
