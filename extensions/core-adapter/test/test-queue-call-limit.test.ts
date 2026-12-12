// The per-call limit a builder or reviewer child exports as FOREMAN_CALL_LIMIT_SECONDS (the test wrapper returns before it ends), and the
// child's read of its own $FOREMAN_OUT/test-runs log (the detached test log) against the state folder, which stays closed.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { childCallLimitSeconds } from "../launchmodel.ts";
import { BINDINGS_ENV, bindLaunch, readBinding, recordUsageLaunch } from "../usage.ts";
import type { LaunchBinding } from "../usage.ts";
import { gateDecide, type GateResult } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";
import type { FloorEnv } from "../floors.ts";

test("call limit: builder and reviewer get the smaller of childTimeoutSeconds and the child bash default; other roles none", () => {
  assert.equal(childCallLimitSeconds("builder", undefined, {}), 600, "defaults 1800 and 600");
  assert.equal(childCallLimitSeconds("reviewer", 1800, { seconds: 600, max: 1800 }), 600);
  assert.equal(childCallLimitSeconds("builder", 300, {}), 300, "a shorter childTimeoutSeconds wins");
  assert.equal(childCallLimitSeconds("builder", 1800, { seconds: 900 }), 900, "the configured bash default is used");
  assert.equal(childCallLimitSeconds("builder", 1800, { seconds: 900, max: 700 }), 700, "capped by the bash maximum");
  assert.equal(childCallLimitSeconds("builder", "x", { seconds: -1, max: 0 }), 600, "invalid values fall back to the defaults");
  for (const role of ["explorer", "planner", "scout", "foreman"]) assert.equal(childCallLimitSeconds(role, 1800, {}), undefined, role);
});

test("call limit: writer -> env -> readBinding round-trip; absent or invalid stays absent", () => {
  const registry = new Map<string, LaunchBinding>();
  const b = recordUsageLaunch(registry, { foremanSession: "fs1", workspace: "/ws", role: "builder", model: null });
  b.callLimitSeconds = 600;
  const input: Record<string, unknown> = { agent: "builder" };
  bindLaunch(input, b);
  assert.equal(readBinding({ [BINDINGS_ENV]: JSON.stringify(input.extensionBindings) })?.callLimitSeconds, 600);
  const bad = { ...(input.extensionBindings as Record<string, Record<string, unknown>>) };
  for (const k of Object.keys(bad)) bad[k] = { ...bad[k], callLimitSeconds: "600" };
  assert.equal(readBinding({ [BINDINGS_ENV]: JSON.stringify(bad) })?.callLimitSeconds, undefined);
  const none = recordUsageLaunch(registry, { foremanSession: "fs1", workspace: "/ws", role: "explorer", model: null });
  const input2: Record<string, unknown> = { agent: "explorer" };
  bindLaunch(input2, none);
  assert.equal(readBinding({ [BINDINGS_ENV]: JSON.stringify(input2.extensionBindings) })?.callLimitSeconds, undefined);
});

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-own-log-")));
const wt = path.join(base, "wt");
const agent = path.join(base, "agent");
const scr = path.join(agent, "pi-foreman", "child-scratch", "l1");
const out = path.join(agent, "pi-foreman", "child-out", "s1", "l1");
const hand = path.join(agent, "pi-foreman", "handoffs", "h1");
const stateLog = path.join(agent, "pi-foreman", "state", "test-history", "x.log");
const ownLog = path.join(out, "test-runs", "x.log");
for (const d of [wt, scr, path.dirname(ownLog), hand, path.dirname(stateLog), path.join(wt, ".git")]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(ownLog, "ok\n");
fs.writeFileSync(stateLog, "ok\n");
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

const roots = (): GateRoots => ({
  worktree: wt, scratch: [scr, out], tmp: [path.join(base, "tmp")], owned: [`${agent}/pi-foreman`], install: [], roundFlow: [], handoffs: [hand],
  child: true, role: "builder", tmpAccess: true, agentDir: agent,
});
const env: FloorEnv = { cwd: wt, home: path.join(base, "home"), agentDir: agent, platform: process.platform, writeRoots: [wt, base] };
const read = (p: string): GateResult => gateDecide("read", { path: p }, wt, { env: () => env, roots });
const ruleOf = (r: GateResult): string => (r ? ("ask" in r ? `ask:${r.rule}` : "block" in r ? `block:${r.rule}` : `allow:${r.rule}`) : "pass");

test("a child may read its own $FOREMAN_OUT/test-runs log; a test-history read is allowed; other state stays refused", () => {
  assert.ok(!ruleOf(read(ownLog)).startsWith("block:"), ruleOf(read(ownLog)));
  assert.ok(!ruleOf(read(stateLog)).startsWith("block:"), ruleOf(read(stateLog)));
  assert.equal(ruleOf(read(path.join(agent, "pi-foreman", "state", "gate", "log.jsonl"))), "block:selfmod-state-read");
});
