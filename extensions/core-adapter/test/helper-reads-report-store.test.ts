// A child that is no round child reads the repository's report folder (roots.reportStore, class report-store) with the file tools; writes there stay refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gateDecide, type GateResult } from "../gate.ts";
import { readRootsOfGate, type GateRoots } from "../pathrules.ts";
import type { FloorEnv } from "../floors.ts";
import { posixOnly } from "./_platform.ts";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-helper-reads-rs-")));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
const main = path.join(base, "main");
const wt = path.join(base, "main.worktrees", "linked");
const store = path.join(main, ".workflow", "reports");
for (const d of [store, wt]) fs.mkdirSync(d, { recursive: true });
for (const f of ["reports.jsonl", "steward-note.md"]) fs.writeFileSync(path.join(store, f), "x\n");

const roots = (o: Partial<GateRoots> = {}): GateRoots => ({ worktree: wt, scratch: [], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], child: true, role: "explorer", tmpAccess: false, reportStore: store, ...o });
const env: FloorEnv = { cwd: wt, home: path.join(base, "home"), agentDir: path.join(base, "agent"), platform: process.platform, writeRoots: [wt] };
const g = (tool: string, input: Record<string, unknown>, o: Partial<GateRoots> = {}): GateResult => gateDecide(tool, input, wt, { env: () => env, roots: () => roots(o) });
const ruleOf = (r: GateResult): string => (r ? ("ask" in r ? `ask:${r.rule}` : "block" in r ? `block:${r.rule}` : `allow:${r.rule}`) : "pass");

test("test 5: a non-round child reads the report folder with the read, grep and ls tools as path-read-report-store", { skip: posixOnly }, () => {
  for (const f of ["reports.jsonl", "steward-note.md"]) {
    assert.equal(ruleOf(g("read", { path: path.join(store, f) })), "allow:path-read-report-store", f);
    assert.equal(ruleOf(g("grep", { pattern: "x", path: path.join(store, f) })), "allow:path-read-report-store", f);
  }
  assert.equal(ruleOf(g("ls", { path: store })), "allow:path-read-report-store");
  assert.ok(readRootsOfGate(roots()).includes(store));
});

test("test 5: bash cat of the report folder stays an allow", { skip: posixOnly }, () => {
  assert.match(ruleOf(g("bash", { command: `cat ${path.join(store, "reports.jsonl")}` })), /^allow:/);
});

test("test 5: a write into the report folder stays refused for the child", { skip: posixOnly }, () => {
  assert.equal(ruleOf(g("write", { path: path.join(store, "reports.jsonl"), content: "x" })), "block:child-write-outside");
  assert.equal(ruleOf(g("bash", { command: `echo x > ${path.join(store, "reports.jsonl")}` }, { checkout: main })), "block:child-write-foreman-checkout");
});

test("test 5: the main session gets no report-store class", { skip: posixOnly }, () => {
  const r = g("read", { path: path.join(store, "reports.jsonl") }, { child: false, role: "foreman" });
  assert.notEqual(ruleOf(r), "allow:path-read-report-store");
  assert.ok(!readRootsOfGate(roots({ child: false, role: "foreman" })).includes(store));
});
