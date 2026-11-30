// A word after a `-c`-style option that is only $FOREMAN_OUT / $FOREMAN_SCRATCH plus a plain path is a file path, not a nested script (shellast.ts boundWalk).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTestTmp } from "./_tmpbase.ts";
import { ChildScratch, launchScratch } from "../childscratch.ts";
import { boundNames, harnessRebound } from "../shellast.ts";
import type { ScratchHost } from "../childscratch.ts";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";
import type { LaunchBinding } from "../usage.ts";
import { posixOnly } from "./_platform.ts";

const base = fs.realpathSync.native(mkTestTmp("pf-childout-"));
const tmp = path.join(base, "tmp");
const agentDir = path.join(base, "agent");
const wt = path.join(base, "wt");
for (const d of [tmp, agentDir, wt]) fs.mkdirSync(d);
const deps = { tmpdir: () => tmp };
after(() => fs.rmSync(base, { recursive: true, force: true }));

const host = (): ScratchHost => ({ id: "sess-1", cwd: wt, config: { config: {} }, scratch: new ChildScratch(), agentDir });
const binding = (launchId: string): LaunchBinding => ({ foremanSession: "sess-1", workspace: wt, role: "builder", launchId, kind: "first", model: null });

const h = host();
const b = binding("L-1");
const input: Record<string, unknown> = { agent: "builder", task: "go" };
launchScratch(h, input, b, deps);
const out = b.out!;

const roots = (child: boolean): GateRoots => ({
  worktree: wt,
  scratch: child ? [b.scratch!, out] : [],
  ...(child ? { out } : {}),
  tmp: [tmp],
  scratchBase: path.join(tmp, "pi-foreman-scratch"),
  owned: child ? [] : [path.join(agentDir, "pi-foreman")],
  install: [],
  roundFlow: [],
  handoffs: [],
  child,
  role: child ? "builder" : "foreman",
  tmpAccess: true,
  agentDir,
});
const decide = (tool: string, inp: Record<string, unknown>, child = true) => gateEvaluate(tool, inp, wt, { env: (cwd) => baseFloorEnv(cwd, { child, agentDir, scratch: child ? [b.scratch!, out] : [] }), roots: () => roots(child) });
const refused = (tool: string, inp: Record<string, unknown>): boolean => !!(decide(tool, inp).result as { block?: boolean } | undefined)?.block;


const dangerOf = (command: string, child = true): string | null => decide("bash", { command }, child).danger?.name ?? null;
const verdictOf = (command: string, child = true): string => {
  const o = decide("bash", { command }, child);
  return JSON.stringify({ danger: o.danger, result: o.result ?? null });
};

const TRACE = `cd ${wt}; uv run --quiet --with pyyaml python scripts/ha_yaml_check.py check automations.yaml; mkdir -p "$FOREMAN_OUT"; (bash tests/run.sh > "$FOREMAN_OUT/run.log" 2>&1; echo "rc=$?" >> "$FOREMAN_OUT/run.log"); tail -5 "$FOREMAN_OUT/run.log"; grep -c "^ok" "$FOREMAN_OUT/run.log"; grep "^FAIL" "$FOREMAN_OUT/run.log"`;
const W = '(echo x > "$FOREMAN_OUT/r")';
// the verdict of the main session (child false, no out) for the trace line, recorded on the base commit before the change
const BASE_MAIN_VERDICT = '{"danger":null,"result":null}';

test("a kept-dir word after a -c style option adds no danger for a child", { skip: posixOnly }, () => {
  for (const command of [
    TRACE,
    `${W}; grep -c ok "$FOREMAN_OUT/r"`,
    `${W}; wc -c "$FOREMAN_OUT/r"`,
    `${W}; grep -c ok \${FOREMAN_OUT}/r`,
    `${W}; grep -c ok "\${FOREMAN_OUT}/r"`,
    `(mkdir -p "$FOREMAN_OUT"); ls -c "$FOREMAN_OUT"`,
    '{ echo x > "$FOREMAN_OUT/r"; }; grep -c ok "$FOREMAN_OUT/r"',
  ]) {
    assert.equal(dangerOf(command), null, command);
    assert.equal(refused("bash", { command }), false, command);
  }
});

test("other words after a -c style option and real rebinding stay flagged", { skip: posixOnly }, () => {
  for (const command of [
    `${W}; grep -c ok "$OTHER/r"`,
    `${W}; grep -c ok "$FOREMAN_OUT/r;x"`,
    `${W}; grep -c ok "\${FOREMAN_OUT:-/tmp}/r"`,
    'FOREMAN_OUT=/etc; (echo x > "$FOREMAN_OUT/f"); grep -c ok "$FOREMAN_OUT/f"',
    ': ${FOREMAN_OUT:=/etc}; (echo x > "$FOREMAN_OUT/f"); grep -c ok "$FOREMAN_OUT/f"',
    ': ${FOREMAN_OUT=/etc}; (echo x > "$FOREMAN_OUT/f"); grep -c ok "$FOREMAN_OUT/f"',
  ]) {
    const o = decide("bash", { command });
    const r = o.result as { allow?: boolean; block?: boolean } | undefined;
    assert.ok(o.danger !== null || r?.block === true, command);
  }
});

test("a write that leaves the kept dir with .. is refused with the skipped word on the line", { skip: posixOnly }, () => {
  assert.equal(refused("bash", { command: '(echo x > "$FOREMAN_OUT/../x"); grep -c ok "$FOREMAN_OUT/r"' }), true);
});

test("the main session verdict for the trace line is the one recorded on the base commit", { skip: posixOnly }, () => {
  assert.equal(verdictOf(TRACE, false), BASE_MAIN_VERDICT);
});

test("harnessRebound: a kept-dir word after -c is no rebinding, any other word still is", { skip: posixOnly }, () => {
  assert.deepEqual(harnessRebound('(echo x > "$FOREMAN_OUT/r"); ls -c "$FOREMAN_OUT/r"'), [[], []]);
  assert.deepEqual(harnessRebound('(echo x > "$FOREMAN_SCRATCH/r"); ls -c "$FOREMAN_SCRATCH/r"'), [[], []]);
  assert.deepEqual(harnessRebound('(echo x > "$FOREMAN_OUT/r"); ls -c "$OTHER/r"'), [[], ["FOREMAN_SCRATCH", "FOREMAN_OUT"]]);
  const sh = harnessRebound('sh -c "$FOREMAN_OUT;eval x"');
  assert.ok(sh.some((u) => u.includes("FOREMAN_OUT")), JSON.stringify(sh));
});

test("sh -c with only a kept-dir path gives no danger for a child, like bash on that path", { skip: posixOnly }, () => {
  // Deliberate consequence: a path-only -c script runs one program from the child's own folder with no arguments, so it reads like `bash "$FOREMAN_OUT/x"`.
  assert.equal(dangerOf('sh -c "$FOREMAN_OUT/x"'), dangerOf('bash "$FOREMAN_OUT/x"'));
  assert.equal(dangerOf('sh -c "$FOREMAN_OUT/x"'), null);
});

test("boundNames: the kept-dir word after -c binds nothing, another variable does", { skip: posixOnly }, () => {
  assert.equal(boundNames('ls -c "$FOREMAN_OUT/r"').any, false);
  assert.equal(boundNames('ls -c "$OTHER/r"').any, true);
});
