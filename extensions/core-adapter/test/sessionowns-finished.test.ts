// judge-asks item 3: the own fact `finishedTerminals` (finished hc terminals this session started, by address) and the `hc ls --all` read behind it.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { trackedTmp } from "./_tmpbase.ts";
import { hasOwnFacts, noOwnFacts, resetHcCache, runHcLs, sessionOwns } from "../sessionowns.ts";
import type { OwnInput } from "../sessionowns.ts";
import { JUDGE_OWNS_LINE, ownsBlockText } from "../classifier.ts";
import { readRegistryStrict } from "../session.ts";
import { posix } from "./_platform.ts";

beforeEach(() => resetHcCache());

let n = 0;
function rig(list: unknown, o: Partial<OwnInput> = {}) {
  const root = trackedTmp("pf-owns-fin-");
  const agentDir = path.join(root, "agent");
  const state = path.join(agentDir, "pi-foreman", "state");
  fs.mkdirSync(state, { recursive: true });
  n += 1;
  const input: OwnInput = {
    piSessionId: `pi-fin-${n}`,
    foremanSession: "FS1",
    intercomId: "ic-1",
    cwd: path.join(root, "work"),
    agentDir,
    env: { PI_CODING_AGENT_DIR: agentDir, HC_TERMINAL_ID: "t1" },
    watches: [],
    failedRuns: () => [],
    hcList: async () => list,
    pidAlive: () => true,
    uptime: () => 1_000_000,
    now: () => Date.parse("2026-12-10T12:00:00Z"),
    ...o,
  };
  return { state, input };
}
const registry = (state: string, sessions: unknown[]): void => fs.writeFileSync(path.join(state, "sessions.json"), JSON.stringify({ version: 1, sessions }));

const LIST = {
  terminals: [
    { address: "t1", name: "me", parent: "", state: "live" },
    { address: "t2", name: "job", parent: "t1", state: "finished" }, // own finished: listed
    { address: "t3", name: "live-job", parent: "t1", state: "live" }, // own live: not finished
    { address: "t4", name: "other", parent: "t9", state: "finished" }, // another parent
    { address: "t5", name: "kid", parent: "t1", state: "finished" }, // registry child (closed)
    { address: "t6", name: "fm-kid-2", parent: "t1", state: "finished" }, // harness child name, not in registry
    { address: "t7", name: "noparent", state: "finished" },
    { address: "t8", name: "nostate", parent: "t1" },
    { address: "t1", name: "me2", parent: "t1", state: "finished" }, // the own terminal itself
    { address: "alpha/t10", name: "far", parent: "alpha/t1", state: "finished" },
  ],
};

test("finishedTerminals: only own finished terminals that are not children, not fm- named, with parent and state", async () => {
  const { state, input } = rig(LIST);
  registry(state, [{ label: "kid", child: "c1", parent: "ic-1", status: "closed", backend: "hc", hc: { address: "t5" } }]);
  const f = await sessionOwns(input);
  assert.deepEqual(f.finishedTerminals, ["t2"]);
  assert.deepEqual(f.terminals, ["t1", "t3"], "the live filters stay as they were");
});

test("finishedTerminals: a missing registry file lists the own finished terminals; an unreadable one lists none", async () => {
  const a = rig(LIST);
  assert.deepEqual((await sessionOwns(a.input)).finishedTerminals, ["t2", "t5"]);
  resetHcCache();
  const b = rig(LIST);
  fs.writeFileSync(path.join(b.state, "sessions.json"), "{not json");
  assert.deepEqual((await sessionOwns(b.input)).finishedTerminals, []);
  resetHcCache();
  const c = rig(LIST);
  fs.writeFileSync(path.join(c.state, "sessions.json"), JSON.stringify({ version: 1, sessions: "no" }));
  assert.deepEqual((await sessionOwns(c.input)).finishedTerminals, []);
});

test("finishedTerminals: none without HC_TERMINAL_ID; capped at 8", async () => {
  const a = rig(LIST, { env: {} });
  assert.deepEqual((await sessionOwns(a.input)).finishedTerminals, []);
  resetHcCache();
  const many = { terminals: Array.from({ length: 12 }, (_, i) => ({ address: `x${i}`, name: `j${i}`, parent: "t1", state: "finished" })) };
  const b = rig(many);
  assert.equal((await sessionOwns(b.input)).finishedTerminals?.length, 8);
});

test("readRegistryStrict: null on a parse failure or a wrong shape, empty only when the file is missing", () => {
  const { state, input } = rig([]);
  assert.deepEqual(readRegistryStrict(input.agentDir)?.sessions, []);
  fs.writeFileSync(path.join(state, "sessions.json"), "xx");
  assert.equal(readRegistryStrict(input.agentDir), null);
  registry(state, [{ label: "a", child: "c" }, null, { label: "b" }]);
  assert.deepEqual(readRegistryStrict(input.agentDir)?.sessions.map((s) => s.child), ["c"]);
});

test("owns block: the finished list is its own section, addresses only; the line names the one-address rule; hasOwnFacts counts it", () => {
  const owns = { ...noOwnFacts(), finishedTerminals: ["t2"] };
  assert.equal(hasOwnFacts(owns), true);
  const b = ownsBlockText({ owns });
  assert.ok(b.includes("finished terminals this session started (remove by address only):\n- t2"), b);
  assert.ok(JUDGE_OWNS_LINE.includes("`hc rm` of exactly one address listed under finished terminals is in the session's own scope"));
  assert.ok(JUDGE_OWNS_LINE.includes("by name, of any other, live or unlisted terminal, of several terminals or of a pattern is judged as usual"));
});

test("runHcLs asks for --all and falls back to the plain list once when hc rejects it", { skip: !posix }, async () => {
  const root = trackedTmp("pf-owns-fin-bin-");
  const log = path.join(root, "args.log");
  const mk = (name: string, body: string): string => {
    const f = path.join(root, name);
    fs.writeFileSync(f, `#!/bin/sh\necho "$*" >> ${log}\n${body}\n`, { mode: 0o755 });
    return f;
  };
  assert.deepEqual(await runHcLs({ HC_BIN: mk("new", 'echo \'{"terminals":[]}\'') }), { terminals: [] });
  assert.equal(fs.readFileSync(log, "utf8"), "ls --all --json\n");
  fs.rmSync(log);
  const old = mk("old", 'case "$*" in *--all*) exit 2;; esac; echo \'{"terminals":[{"address":"t1"}]}\'');
  assert.deepEqual(await runHcLs({ HC_BIN: old }), { terminals: [{ address: "t1" }] });
  assert.equal(fs.readFileSync(log, "utf8"), "ls --all --json\nls --json\n");
  fs.rmSync(log);
  assert.equal(await runHcLs({ HC_BIN: mk("bad", "exit 3") }), undefined);
});
