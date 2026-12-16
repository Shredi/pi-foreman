import { test } from "node:test";
import assert from "node:assert/strict";
import { BINDINGS_ENV, bindLaunch, readBinding, recordUsageLaunch } from "../usage.ts";

test("a launch binding carries no worktree field (isolation worktrees are refused at the launch gate)", () => {
  const b = recordUsageLaunch(new Map(), { foremanSession: "fs1", workspace: "/w/foreman", role: "builder", model: null });
  const input: Record<string, unknown> = {};
  bindLaunch(input, { ...b, worktree: true } as typeof b);
  const read = readBinding({ [BINDINGS_ENV]: JSON.stringify(input.extensionBindings) });
  assert.ok(read);
  assert.equal("worktree" in read, false);
});
