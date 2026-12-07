// D8a: `state/share` (PIN, comments, control key) is cut out of the main session's automatic read allow like `pages/roots`: the read tool and shell words reach the judge, a child is refused.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { gateDecide, type GateResult } from "../gate.ts";
import { pathDecide, stateReadExcept, stateReadExcepts, type GateRoots } from "../pathrules.ts";
import type { FloorEnv } from "../floors.ts";
import type { GitFacts } from "../defaults.ts";
import { mkTestTmp } from "./_tmpbase.ts";

const base = fs.realpathSync(mkTestTmp("pf-share-cut-"));
const wt = path.join(base, "wt");
const agent = path.join(base, "home", ".pi", "agent");
const state = path.join(agent, "pi-foreman", "state");
const shared = path.join(state, "share", "shares", "x.json");
for (const d of [wt, path.join(state, "gate"), path.dirname(shared)]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(shared, "{}");
fs.writeFileSync(path.join(state, "gate", "log.jsonl"), "x\n");
after(() => fs.rmSync(base, { recursive: true, force: true }));

const roots = (o: Partial<GateRoots> = {}): GateRoots => ({
  worktree: wt, scratch: [], tmp: [path.join(base, "tmp")], owned: [], install: [], roundFlow: [], handoffs: [],
  child: false, role: "foreman", tmpAccess: true, agentDir: agent, home: path.join(base, "home"), state, ...o,
});
const kid = (): GateRoots => roots({ child: true, role: "builder", builder: true, state: undefined });
const facts: GitFacts = { currentBranch: () => "round/x", protectedBranches: () => ["main"], pushConfigured: () => false };
const env: FloorEnv = { cwd: wt, home: path.join(base, "home"), agentDir: agent, platform: process.platform, protectedBranches: ["main"], currentBranch: () => "round/x", remoteHead: () => "main", writeRoots: [wt] };
const g = (tool: string, input: Record<string, unknown>, r: GateRoots): GateResult => gateDecide(tool, input, wt, { env: () => env, roots: () => r, facts });
const rule = (r: GateResult): string | null => (r && "allow" in r ? r.rule : null);

test("stateReadExcepts lists pages/roots and share; stateReadExcept keeps its old value", () => {
  assert.equal(stateReadExcept("linux", "/s"), "/s/pages/roots");
  assert.deepEqual(stateReadExcepts("linux", "/s"), ["/s/pages/roots", "/s/share"]);
  assert.deepEqual(stateReadExcepts("win32", "C:\\s"), ["C:\\s\\pages\\roots", "C:\\s\\share"]);
});

test("main session: read tool and shell word on state/share get no automatic allow; a clean state read still does", () => {
  const r = roots();
  assert.equal(pathDecide("read", { path: shared }, wt, r), undefined);
  const sh = g("bash", { command: `cat ${shared}` }, r);
  assert.ok(!(sh && "allow" in sh), "no automatic allow at all");
  assert.doesNotMatch(rule(sh) ?? "", /^default-read/);
  assert.equal(pathDecide("read", { path: path.join(state, "gate", "log.jsonl") }, wt, r)?.rule, "path-read-state");
  assert.match(rule(g("bash", { command: `cat ${path.join(state, "gate", "log.jsonl")}` }, r)) ?? "", /^default-read/);
});

test("a builder child's read of state/share is refused", () => {
  assert.equal(pathDecide("read", { path: shared }, wt, kid()), undefined);
  const k = g("bash", { command: `cat ${shared.replace(/\\/g, "/")}` }, kid());
  assert.ok(k && "block" in k && k.rule === "selfmod-state-read");
});
