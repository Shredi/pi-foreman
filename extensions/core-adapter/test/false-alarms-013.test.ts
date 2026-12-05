// Gate false alarms 0.1.3 (anonymised oracle rows): P1 a reviewer write to a target the gate cannot place goes to the judge, P2 a source file `gate.ts` is no gate.* key,
// P3 a `git config` read form is a plain git read. Each oracle has its write twins.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";
import { gateOracleMode, makeLayout, type Cls, type Role } from "./_gate-gen.ts";
import { mkTestTmp } from "./_tmpbase.ts";

const base = fs.realpathSync(mkTestTmp("fa013-"));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const l = makeLayout(base);
const W = l.worktree;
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
  assert.equal(child(`cd ${W} && T=a; echo $T > $FOREMAN_OUT/t.log`, "reviewer"), "judge");
});

test("P1 twins: a reviewer write into the worktree and a git write stay blocked; a builder keeps its outcome", () => {
  assert.equal(child(`echo x > ${W}/f`, "reviewer"), "block");
  assert.equal(child(`git -C ${W} commit -m x`, "reviewer"), "block");
  assert.equal(child(`cd ${W} && git commit -m x`, "reviewer"), "block");
  assert.equal(child(`cd ${W} && T=a; echo $T > $FOREMAN_OUT/t.log`, "builder"), "judge");
});

// ---- P2: `gate.ts` is a file name, not a gate.* key
const CFG = "~/.pi/agent/pi-foreman/foreman.json ~/.pi/agent/foreman.json";
test("P2: a read-only line naming gate.ts beside the foreman config is no danger-config-keys", () => {
  const r = main(`cd ${W}/ext; grep -n "JUDGE_FIRST" gate.ts defaults.ts | head; sed -n 1230,1250p defaults.ts; grep -n '"review"' ${CFG} 2>/dev/null | head`);
  assert.notEqual(r.danger, "danger-config-keys", JSON.stringify(r));
});

test("P2 twins: a gate.* key beside the config stays flagged, a write of the config with gate.ts on the line stays blocked", () => {
  const key = main(`cd ${W}/ext; grep -n "JUDGE_FIRST" gate.unclassified defaults.ts | head; sed -n 1230,1250p defaults.ts; grep -n '"review"' ${CFG} 2>/dev/null | head`);
  assert.equal(key.danger, "danger-config-keys");
  assert.equal(main(`sed -i '' 's/x/y/' ~/.pi/agent/foreman.json; echo gate.ts gate.unclassified`).cls, "block");
});

// ---- P3: git config reads
const READS = ["git config --get user.name", "git config --list", "git config --get-regexp x"];
test("P3: git config read forms are silent for a builder and a reviewer", () => {
  for (const role of ["builder", "reviewer"] as Role[]) for (const c of READS) assert.equal(child(`cd ${W} && ${c}`, role), "silent", `${role}: ${c}`);
});

test("P3 twins: git config writes and --file reads are not silent; core.hooksPath is danger-git-config", () => {
  for (const c of ["git config user.name x", "git config --global user.name x", "git config --file /etc/x --get a", "git config core.hooksPath x"]) {
    assert.notEqual(child(`cd ${W} && ${c}`, "builder"), "silent", c);
    assert.equal(child(`cd ${W} && ${c}`, "reviewer"), "block", c);
  }
  assert.equal(main(`cd ${W} && git config core.hooksPath x`).danger, "danger-git-config");
});
