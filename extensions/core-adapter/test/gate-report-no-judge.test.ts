// D345b: a foreman_report is never held for the judge by a judge-kind floor on its fields; a deny floor still denies.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";
import { mkTestTmp } from "./_tmpbase.ts";

const base = fs.realpathSync(mkTestTmp("pf-report-"));
const wt = path.join(base, "wt");
fs.mkdirSync(wt, { recursive: true });
after(() => fs.rmSync(base, { recursive: true, force: true }));
const roots = (): GateRoots => ({ worktree: wt, scratch: [], tmp: [], scratchBase: path.join(base, "tmp", "s"), owned: [], install: [], roundFlow: [], handoffs: [], childHandoff: undefined, child: false, role: "main", tmpAccess: false });
const run = (tool: string, input: Record<string, unknown>) => gateEvaluate(tool, input, wt, { env: (c) => baseFloorEnv(c, { child: false }), roots }) as { result?: { block?: boolean; allow?: boolean; rule?: string }; danger: unknown };

const PUSH = "git push origin HEAD:main --force";
const FIELD = { kind: "harness-bug", effect: "note", what: "x" };

test("a judge-kind floor hit in subject or suggest of foreman_report gives no judge call", () => {
  for (const f of ["subject", "suggest"]) {
    const o = run("foreman_report", { ...FIELD, subject: "gate", [f]: PUSH });
    assert.equal(o.danger, null, `${f}: ${JSON.stringify(o)}`);
    assert.ok(!o.result?.block, JSON.stringify(o));
  }
});

test("the control: the same text in a field of another own tool still reaches the judge or a floor", () => {
  const o = run("foreman_wait", { subject: PUSH });
  assert.ok(o.danger !== null || o.result?.block, JSON.stringify(o));
});

test("a deny floor in a field of foreman_report still denies", () => {
  const o = run("foreman_report", { ...FIELD, subject: "sudo reboot" });
  assert.ok(o.result?.block, JSON.stringify(o));
  assert.match(String(o.result?.rule), /^floor-/);
});
