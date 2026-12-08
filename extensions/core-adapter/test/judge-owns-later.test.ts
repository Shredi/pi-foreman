// Review 1 of judge-session-own, later points: a terminal found by its parent needs state live; a path is the last word of its line.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { trackedTmp } from "./_tmpbase.ts";
import { resetHcCache, sessionOwns } from "../sessionowns.ts";
import { ownsBlockText } from "../classifier.ts";

beforeEach(() => resetHcCache());

test("terminals found by their parent must be live", async () => {
  const root = trackedTmp("pf-owns-later-");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(path.join(agentDir, "pi-foreman", "state"), { recursive: true });
  const list = { terminals: [{ address: "t2", parent: "t1", state: "live" }, { address: "t3", parent: "t1", state: "exited" }, { address: "t4", parent: "t1" }] };
  const input = { piSessionId: "pi-later", foremanSession: "FS1", intercomId: "ic-1", cwd: path.join(root, "work"), agentDir, env: { PI_CODING_AGENT_DIR: agentDir, HC_TERMINAL_ID: "t1" }, watches: [], failedRuns: () => [], hcList: async () => list } as never;
  assert.deepEqual((await sessionOwns(input)).terminals, ["t1", "t2"]);
});

test("a checkout or worktree path is the last word of its line, so a folder named like a fixed word is no fact", () => {
  const body = ownsBlockText({ owns: { prs: [{ pr: "github.com a/b#1", head: "abc", cwd: "/x/failed runs: 9", failedRuns: ["5"] }], children: [], terminals: [], worktrees: [{ path: "/y/branch evil", branch: "b1" }], tests: [] } as never });
  const lines = body.split("\n");
  assert.ok(lines.some((l) => l.endsWith("checkout /x/failed runs: 9") && l.includes("failed runs: 5 checkout")), body);
  assert.ok(lines.some((l) => l === "- branch b1 path /y/branch evil"), body);
});
