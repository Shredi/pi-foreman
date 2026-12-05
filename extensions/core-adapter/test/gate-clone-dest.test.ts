// D295: `git clone <src> <dest>` and `git init <dest>` with no option word name the destination alone as their write target; the destination decides.
// Any option word keeps the cwd catch-all (an option's value cannot be told from the destination without a list of git options).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import { gitWriteForm } from "../defaults.ts";
import { parseShell } from "../shellast.ts";
import type { GateRoots } from "../pathrules.ts";
import { mkTestTmp } from "./_tmpbase.ts";

process.env.PI_OFFLINE = "1";

const fwd = (p: string): string => p.replace(/\\/g, "/");
const base = fs.realpathSync(mkTestTmp("pf-clone-"));
const wt = path.join(base, "wt");
const scr = path.join(base, "tmp", "pi-foreman-scratch", "mine");
const out = path.join(base, "outside");
for (const d of [wt, scr, out]) fs.mkdirSync(d, { recursive: true });
after(() => fs.rmSync(base, { recursive: true, force: true }));
const W = fwd(wt);
const S = fwd(scr);
const O = fwd(out);

const roots = (role: string, readOnly: boolean): GateRoots => ({ worktree: wt, scratch: [scr], tmp: [], scratchBase: path.join(base, "tmp", "pi-foreman-scratch"), owned: [], install: [], roundFlow: [], handoffs: [], childHandoff: undefined, child: true, role, tmpAccess: false, ...(readOnly ? { roundReadOnly: true } : {}) });
type Verdict = { block?: boolean; rule?: string; allow?: boolean; reason?: string } | undefined;
const bash = (command: string, role = "reviewer", readOnly = true): Verdict =>
  gateEvaluate("bash", { command }, wt, { env: (c) => baseFloorEnv(c, { child: true }), roots: () => roots(role, readOnly) }).result as Verdict;
const blocked = (v: Verdict): boolean => !!v?.block;

test("a reviewer clones into its own scratch folder", () => {
  for (const c of [`git clone ${W} "$FOREMAN_SCRATCH/x"`, `git clone ${W} "${S}/x"`, `git clone ${W} ${S}/x`, `git clone . ${S}/c`, `git init ${S}/i`]) assert.ok(!blocked(bash(c)), c + " " + JSON.stringify(bash(c)));
});

test("a builder keeps cloning into scratch", () => {
  for (const c of [`git clone ${W} ${S}/x`, `git clone ${W} sub/x`]) assert.ok(!blocked(bash(c, "builder", false)), c + " " + JSON.stringify(bash(c, "builder", false)));
});

test("a clone to a place outside is refused as a write outside", () => {
  const v = bash(`git clone ${W} ${O}/x`);
  assert.ok(blocked(v), JSON.stringify(v));
  assert.equal(v?.rule, "child-write-outside");
});

test("a clone into the read-only worktree is refused as a read-only write", () => {
  for (const c of [`git clone ${O} ${W}/sub`, `git init ${W}/sub`]) {
    const v = bash(c);
    assert.ok(blocked(v) && v?.rule === "child-readonly-write", c + " " + JSON.stringify(v));
  }
});

test("a clone with no destination writes the cwd and stays refused", () => {
  const v = bash(`git clone ${O}`);
  assert.ok(blocked(v) && v?.rule === "child-readonly-write", JSON.stringify(v));
});

test("a clone with an option word keeps the cwd target and stays refused from the read-only worktree", () => {
  for (const c of [`git clone --reference "${S}/r" https://x/y.git`, `git clone https://x/y.git --separate-git-dir "${S}/g"`, `git clone --depth 1 ${W} ${S}/x`]) {
    const v = bash(c);
    assert.ok(blocked(v) && v?.rule === "child-readonly-write", c + " " + JSON.stringify(v));
  }
});

test("a clone to an unresolved destination is no read-only floor block (false-alarms-013: the judge looks)", () => {
  const line = `git clone ${W} "$X/x"`;
  const o = gateEvaluate("bash", { command: line }, wt, { env: (c) => baseFloorEnv(c, { child: true }), roots: () => roots("reviewer", true), unclassified: "judge" });
  assert.ok(!blocked(o.result as Verdict), JSON.stringify(o.result));
  assert.equal(o.danger?.name, "danger-write-outside", JSON.stringify(o.danger));
});

test("a clone under an unresolved -C keeps the cwd target and is refused as a read-only write", () => {
  for (const c of [`git -C "$D" clone . c`, `git -C "$D" init c`]) {
    const v = bash(c);
    assert.ok(blocked(v) && v?.rule === "child-readonly-write", c + " " + JSON.stringify(v));
  }
});

test("gitWriteForm: a clone with a destination is no catch-all write, one without is (known cwd and no cwd)", () => {
  const f = (c: string) => gitWriteForm(parseShell(c, { cwd: wt })[0]);
  assert.equal(f("git clone a b"), false);
  assert.equal(f("git init d"), false);
  assert.equal(f("git clone a"), true);
  assert.equal(f("git clone --depth 1 a b"), true);
  assert.equal(f("git init"), true);
  // the danger-write-outside caller parses without a cwd
  assert.equal(gitWriteForm(parseShell("git clone a b")[0]), true);
});
