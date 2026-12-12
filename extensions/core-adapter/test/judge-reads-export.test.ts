// Item 2 of the judge-reads round: a child's top-level `export X=v` / `readonly X=v` line resolves its operands like a plain `X=v` line (shellast.ts childAssigns), so a write through
// `$X` is not danger-write-outside. Every other form (a rebound harness name, `..`, a link out, a second assignment, an option, `&`, a redirect, a redefined or disabled `export`, `local`,
// `declare`) stays as it was: each pin below was measured before the change and is unchanged by it. The ask-411 line is pinned verbatim with its exact gateEvaluate result.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";
import { mkTestTmp } from "./_tmpbase.ts";
import { posixOnly } from "./_platform.ts";

process.env.PI_OFFLINE = "1";
// the folders of a child come from its roots, never from the process environment (a test run inside a helper agent has these set)
delete process.env.FOREMAN_SCRATCH;
delete process.env.FOREMAN_OUT;

const base = fs.realpathSync(mkTestTmp("pf-jrx-"));
const wt = path.join(base, "wt");
const scr = path.join(base, "tmp", "pi-foreman-scratch", "mine");
const out = path.join(base, "tmp", "pi-foreman-out", "mine");
const handoff = path.join(base, "handoffs", "h1");
const elsewhere = path.join(base, "elsewhere");
for (const d of [path.join(wt, "sub"), scr, out, handoff, elsewhere]) fs.mkdirSync(d, { recursive: true });
fs.symlinkSync(elsewhere, path.join(out, "lnk"));
after(() => fs.rmSync(base, { recursive: true, force: true }));

const roots = (child = true): GateRoots => ({
  worktree: wt, scratch: [scr, out], out, tmp: [], scratchBase: path.join(base, "tmp", "pi-foreman-scratch"), owned: [], install: [], roundFlow: [], handoffs: [], childHandoff: handoff,
  child, role: "builder", tmpAccess: false,
});
/** `block:<rule>` / `allow:<rule>` / `-` for the result, then the judge-first labels of the line. */
const gate = (command: string, child = true): string => {
  const o = gateEvaluate("bash", { command }, wt, { env: (c) => baseFloorEnv(c, child ? { child: true, scratch: [scr, out], out } : {}), roots: () => roots(child), unclassified: "judge" });
  const r = o.result as { block?: boolean; allow?: boolean; rule?: string } | undefined;
  return `${r?.block ? `block:${r.rule}` : r?.allow ? `allow:${r.rule}` : "-"}|${(o.dangers ?? (o.danger ? [o.danger.name] : [])).join(",")}`;
};
const OUTSIDE = "-|danger-write-outside";

// the ask-411 line of the calm-view builder (video session), verbatim
const ASK_411 = "cd $FOREMAN_OUT/video; export HYPERFRAMES_NO_TELEMETRY=1 DO_NOT_TRACK=1 HYPERFRAMES_NO_UPDATE_CHECK=1 HYPERFRAMES_CONFIG_DIR=$FOREMAN_SCRATCH/hfcfg; mkdir -p $HYPERFRAMES_CONFIG_DIR; npx --yes hyperframes@0.10.23 doctor 2>&1 | tail -15";

test("the ask-411 line: no write-outside; the line still goes to the judge (npx stays unclassified)", { skip: posixOnly }, () => {
  assert.equal(gate(ASK_411), "-|danger-unclassified");
});

test("export and readonly of an own folder resolve like the plain assignment", { skip: posixOnly }, () => {
  for (const l of ["export X=$FOREMAN_SCRATCH/a; mkdir -p $X", "readonly X=$FOREMAN_SCRATCH/a; mkdir -p $X", "export X=$FOREMAN_OUT/a; mkdir -p $X", "readonly X=$FOREMAN_OUT/a; mkdir -p $X", 'export X="$FOREMAN_SCRATCH/a"; mkdir -p $X']) {
    assert.equal(gate(l), "-|danger-unclassified", l);
  }
  // the plain form already allowed it
  assert.equal(gate("X=$FOREMAN_SCRATCH/a; mkdir -p $X"), "allow:default-assign+default-write-in|");
});

test("a value outside, with `..`, or through a link out stays outside (checked by the same path rules)", { skip: posixOnly }, () => {
  assert.equal(gate("export X=/etc; mkdir -p $X"), "block:child-write-outside|");
  assert.equal(gate("export X=$FOREMAN_SCRATCH/../..; mkdir -p $X/x"), "block:child-write-outside|");
  assert.equal(gate("export X=$FOREMAN_OUT/lnk; mkdir -p $X/x"), "block:child-write-outside|");
  assert.equal(gate("X=$FOREMAN_OUT/lnk; mkdir -p $X/x"), "block:child-write-outside|");
});

test("a parent session (no child env) gets nothing from export", { skip: posixOnly }, () => {
  assert.equal(gate("export X=$FOREMAN_SCRATCH/a; mkdir -p $X", false), "-|danger-unclassified");
});

// each of these is as measured before the change and still is
const AS_TODAY: Array<[string, string]> = [
  ["FOREMAN_OUT=/etc; mkdir -p $FOREMAN_OUT/x", "-|danger-write-outside,danger-unknown-program"],
  ["export FOREMAN_OUT=/etc; mkdir -p $FOREMAN_OUT/x", OUTSIDE],
  ["for FOREMAN_OUT in /etc; do mkdir -p $FOREMAN_OUT/x; done", OUTSIDE],
  ["read FOREMAN_OUT; mkdir -p $FOREMAN_OUT/x", OUTSIDE],
  ["f() { FOREMAN_OUT=/etc; }; f; mkdir -p $FOREMAN_OUT/x", "-|danger-write-outside,danger-unknown-program"],
  ["export X=$FOREMAN_SCRATCH/a; X=/etc; mkdir -p $X/x", OUTSIDE],
  ["export -n X=$FOREMAN_SCRATCH/a; mkdir -p $X/x", "-|danger-write-outside,danger-unknown-program"],
  ["export X=$FOREMAN_SCRATCH/a & mkdir -p $X/x", OUTSIDE],
  ["export X=$FOREMAN_SCRATCH/a </nonexistent; mkdir -p $X/x", OUTSIDE],
  ["export X=$FOREMAN_SCRATCH/a 2>/dev/null; mkdir -p $X/x", OUTSIDE],
  ["export TMPDIR=$FOREMAN_SCRATCH/t </nonexistent; rm -rf $TMPDIR/x", "-|danger-delete-unknown-target,danger-write-outside"],
  ["export() { :; }; export X=$FOREMAN_SCRATCH/a; mkdir -p $X/x", OUTSIDE],
  ["enable -n export; export HOME=$FOREMAN_SCRATCH/h; rm -rf $HOME/x", "block:floor-delete-outside|"],
  ["shopt -s expand_aliases\nalias export=:\nexport X=$FOREMAN_SCRATCH/a; rm -rf $X/y", "-|danger-delete-unknown-target,danger-write-outside,danger-unknown-program"],
  ["FOREMAN_SCRATCH=/etc; mkdir -p $FOREMAN_SCRATCH/x", "-|danger-write-outside,danger-unknown-program"],
  ["export FOREMAN_SCRATCH=/etc X=$FOREMAN_SCRATCH/a; mkdir -p $X/x", OUTSIDE],
  ["export FOREMAN_SCRATCH=/etc; export X=$FOREMAN_SCRATCH/a; mkdir -p $X/x", OUTSIDE],
  ["local X=$FOREMAN_SCRATCH/a; mkdir -p $X/x", OUTSIDE],
  ["declare X=$FOREMAN_SCRATCH/a; mkdir -p $X/x", OUTSIDE],
  ["export X=$FOREMAN_SCRATCH/a Y; mkdir -p $X/x", OUTSIDE],
];
test("every other form stays as it was before the change", { skip: posixOnly }, () => {
  for (const [l, want] of AS_TODAY) assert.equal(gate(l), want, l);
});

test("the redirect form is parsed as a suffix item that is no assignment (the rule that excludes it)", async () => {
  const { parse } = await import("unbash");
  const s: any = parse("export X=/new </nonexistent");
  const cmd = s.commands[0].command;
  assert.equal(cmd.name.text, "export");
  assert.ok(cmd.suffix.some((x: any) => x.type !== "Assignment"));
  assert.equal(cmd.suffix.length, 2);
});

test("a child whose process environment names other folders resolves by its own roots only", { skip: posixOnly }, () => {
  process.env.FOREMAN_OUT = "/etc";
  process.env.FOREMAN_SCRATCH = "/etc";
  try {
    assert.equal(gate("export X=$FOREMAN_SCRATCH/a; mkdir -p $X"), "-|danger-unclassified");
    assert.equal(gate("export X=$FOREMAN_OUT/a; mkdir -p $X"), "-|danger-unclassified");
  } finally {
    delete process.env.FOREMAN_OUT;
    delete process.env.FOREMAN_SCRATCH;
  }
});
