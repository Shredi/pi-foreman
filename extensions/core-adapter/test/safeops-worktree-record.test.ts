import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { registerSafeOps, type SafeOpsDeps } from "../safeops.ts";
import { childSurface, roundWorktreeEntries, roundWorktrees } from "../roundsurface.ts";
import { samePath } from "../selffinish.ts";
import { r11Rig } from "./_r11rig.ts";

interface ToolResult { isError?: boolean; content: { text: string }[]; details: { decision: string; result: { path: string; branch: string } } }
type Tool = { name: string; execute: (...a: unknown[]) => Promise<ToolResult> };
const call = (tools: Map<string, Tool>, ctx: unknown) => tools.get("foreman_worktree_add")!.execute("add", { name: "parallel" }, undefined, undefined, ctx);

for (const state of ["ran", "refused", "record throws"] as const) test(`worktree add: ${state} records only a successful creation and never fails on recording`, async () => {
  const tools = new Map<string, Tool>();
  const recorded: unknown[] = [];
  const traces: Record<string, unknown>[] = [];
  const ctx = { cwd: process.cwd() };
  const made = { path: path.resolve("fake-worktrees", "parallel"), branch: "round/parallel" };
  registerSafeOps({ registerTool: (t: Tool) => void tools.set(t.name, t) } as never, {
    isChild: false, script: "unused", env: () => ({}),
    session: async () => ({ python: "/fake-python", isChild: false, opsConfig: {}, trace: (r) => void traces.push(r) }),
    spawner: async () => ({ code: 0, stdout: JSON.stringify(state === "refused" ? { ok: false, precondition: "worktree_add_refused", message: "refused" } : { ok: true, action: "worktree_add", ...made }), stderr: "", timedOut: false }),
    recordWorktree: async (got, data) => {
      recorded.push([got, data]);
      if (state === "record throws") throw new Error("record failed");
    },
  } as SafeOpsDeps);
  const r = await call(tools, ctx);
  assert.equal(!!r.isError, state === "refused", r.content[0].text);
  assert.deepEqual(recorded, state === "refused" ? [] : [[ctx, made]]);
  assert.deepEqual(traces.filter((x) => x.event === "manifest_record_failed"), state === "record throws" ? [{ event: "manifest_record_failed", kind: "worktree", error: "record failed" }] : []);
});

test("tool-made worktree gives the builder a write root and the reviewer a read root", async (t) => {
  const tools = new Map<string, Tool>();
  const r = await r11Rig(t, {}, { git: "real", piExtra: { registerTool: (tool: Tool) => void tools.set(tool.name, tool) } });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: r.project });
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "init");
  const added = await call(tools, r.ctx);
  assert.equal(added.details.decision, "ran", added.content[0].text);
  const { path: worktree, branch } = added.details.result;
  const stateDir = path.join(r.agentDir, "pi-foreman", "state");
  const entries = roundWorktreeEntries(stateDir, r.sessionId);
  assert.equal(entries.length, 1);
  assert.ok(samePath(entries[0].path, worktree));
  assert.equal(entries[0].branch, branch);
  const rounds = roundWorktrees(stateDir, r.sessionId);
  assert.deepEqual(childSurface(rounds, worktree, "builder"), { write: rounds, read: rounds });
  assert.deepEqual(childSurface(rounds, worktree, "reviewer"), { write: [], read: rounds });
});
