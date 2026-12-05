// Gate false alarms 0.1.3 (anonymised oracle rows): P1 a reviewer write to a target the gate cannot place goes to the judge, P2 a source file `gate.ts` is no gate.* key,
// P3 a `git config` read form is a plain git read. Each oracle has its write twins.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";
import { gateOracleMode, makeLayout, type Cls, type Role } from "./_gate-gen.ts";
import { JUDGE_READONLY_LINE, READONLY_FIELD, judgeRequestText, judgeSystemPrompt, type JudgeCall } from "../classifier.ts";
import { mkTestTmp } from "./_tmpbase.ts";
import { shPath } from "./_shpath.ts";

const base = fs.realpathSync(mkTestTmp("fa013-"));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const l = makeLayout(base);
const W = l.worktree;
const SW = shPath(W); // W as a shell line keeps it on win32 (an unquoted backslash is an escape)
const S = l.scratch[0];
fs.mkdirSync(path.join(W, "ext"), { recursive: true });
const child = gateOracleMode(l, "judge");

/** The main session's gate (as the foreman's own session builds it), with the danger name of the call. */
function main(command: string): { cls: Cls; danger: string | null } {
  const roots = (): GateRoots => ({ worktree: W, scratch: [S], tmp: [], scratchBase: l.scratchBase, owned: [], install: [], roundFlow: [], handoffs: [], child: false, role: "foreman", tmpAccess: false });
  const o = gateEvaluate("bash", { command }, W, { env: (c) => baseFloorEnv(c, { scratch: [S] }), roots, unclassified: "judge" });
  const r = o.result as { allow?: boolean; block?: boolean; ask?: boolean } | undefined;
  return { cls: r?.block ? "block" : r?.ask ? "ask" : r?.allow ? "silent" : o.danger ? "judge" : "silent", danger: o.danger?.name ?? null };
}

// ---- P1: reviewer, unresolved write target
test("P1: a reviewer's redirect to a variable target outside the worktree reaches the judge, not child-readonly-write", () => {
  assert.equal(child(`cd ${SW} && T=a; echo $T > $FOREMAN_OUT/t.log`, "reviewer"), "judge");
  assert.equal(child(`cd ${SW} && for i in 1 2; do echo x > "$OUTDIR/l$i.log"; done`, "reviewer"), "judge");
});

test("P1 twins: a reviewer write into the worktree and a git write stay blocked; a builder keeps its outcome", () => {
  assert.equal(child(`echo x > ${SW}/f`, "reviewer"), "block");
  assert.equal(child(`git -C ${SW} commit -m x`, "reviewer"), "block");
  assert.equal(child(`cd ${SW} && git commit -m x`, "reviewer"), "block");
  assert.equal(child(`cd ${SW} && T=a; echo $T > $FOREMAN_OUT/t.log`, "builder"), "judge");
});

// ---- P2: `gate.ts` is a file name, not a gate.* key
const CFG = "~/.pi/agent/pi-foreman/foreman.json ~/.pi/agent/foreman.json";
test("P2: a read-only line naming gate.ts beside the foreman config is no danger-config-keys", () => {
  const r = main(`cd ${SW}/ext; grep -n "JUDGE_FIRST" gate.ts defaults.ts | head; sed -n 1230,1250p defaults.ts; grep -n '"review"' ${CFG} 2>/dev/null | head`);
  assert.notEqual(r.danger, "danger-config-keys", JSON.stringify(r));
});

test("P2 twins: a gate.* key beside the config stays flagged, a write of the config with gate.ts on the line stays blocked", () => {
  const key = main(`cd ${SW}/ext; grep -n "JUDGE_FIRST" gate.unclassified defaults.ts | head; sed -n 1230,1250p defaults.ts; grep -n '"review"' ${CFG} 2>/dev/null | head`);
  assert.equal(key.danger, "danger-config-keys");
  assert.equal(main(`sed -i '' 's/x/y/' ~/.pi/agent/foreman.json; echo gate.ts gate.unclassified`).cls, "block");
});

// ---- P3: git config reads
const READS = ["git config --get user.name", "git config user.email", "git config get core.autocrlf", "git config --local --get branch.main.merge"];
const NOT_READS = ["git config --list", "git config list", "git config --get-regexp x", "git config --get-all user.name", "git config --get-urlmatch http.extraheader https://x", "git config --get remote.origin.url", "git config --get http.extraheader", "git config --get credential.helper", "git config --local --get branch.main.remote", "git config --show-origin --list"];
test("P3: a single-key git config read of a key on the exact list is silent for a builder and a reviewer", () => {
  for (const role of ["builder", "reviewer"] as Role[]) for (const c of READS) assert.equal(child(`cd ${SW} && ${c}`, role), "silent", `${role}: ${c}`);
});

test("P3 twins: list, regexp, url-match and value-bearing keys (remote, credential) keep the base outcome (judge), they can print a stored token", () => {
  for (const role of ["builder", "reviewer"] as Role[]) for (const c of NOT_READS) assert.equal(child(`cd ${SW} && ${c}`, role), "judge", `${role}: ${c}`);
});

test("P3 twins: git config writes and --file reads are not silent; core.hooksPath is danger-git-config", () => {
  for (const c of ["git config user.name x", "git config --global user.name x", "git config --file /etc/x --get a", "git config core.hooksPath x"]) {
    assert.notEqual(child(`cd ${SW} && ${c}`, "builder"), "silent", c);
    assert.equal(child(`cd ${SW} && ${c}`, "reviewer"), "block", c);
  }
  assert.equal(main(`cd ${SW} && git config core.hooksPath x`).danger, "danger-git-config");
});

// ---- the judge is told the round worktree is read-only
const jc = (roundReadOnly: boolean, role: string): JudgeCall => ({ tool: "bash", payload: "echo x > $T", reason: "danger-write-outside: x", kind: "child", role, cwd: W, worktree: W, defaultBranch: "main", ...(roundReadOnly ? { roundReadOnly } : {}) });
test("judge request: a reviewer's request carries the read-only field, a builder's does not; the system line is appended only then", () => {
  assert.ok(judgeRequestText(jc(true, "reviewer")).split("\n").includes(READONLY_FIELD));
  assert.ok(!judgeRequestText(jc(false, "builder")).includes("read-only"));
  for (const reads of [false, true]) for (const sentences of [false, true]) {
    const plain = judgeSystemPrompt(reads, sentences);
    assert.ok(!plain.includes(JUDGE_READONLY_LINE));
    assert.equal(judgeSystemPrompt(reads, sentences, true), `${plain}\n${JUDGE_READONLY_LINE}`);
  }
  assert.match(JUDGE_READONLY_LINE, /inside it is refuse/);
});
