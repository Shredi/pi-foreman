// Ledger worktree-containment, part 3: the state key of a finish refusal counts only the checkouts that block; a removed checkout that stood does not reset the count.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { build, end, git, launch, setup, tick, worktree } from "./_hsrig.ts";
import type { Rig } from "./_hsrig.ts";

type R = { continue?: boolean; entries?: { customType?: string }[] } | undefined;
const turn = async (a: Rig): Promise<R> => (await a.fire("agent_before_settle", { outcome: "completed", entries: [] })) as R;
const kinds = (r: R) => (r?.entries ?? []).map((e) => e.customType);

test("a standing checkout removed after the pass-through does not start a new count; a new FAIL does", async (t) => {
  const { a, w } = await setup(t);
  const b = worktree(w, "wtb");
  w.state.answer = "allow once";
  await build(a, {}, b); // wtb stands
  const file = path.join(w.project, "own.ts"); // an edit in the own checkout: it blocks (built, no review) and is dirty, so nothing covers it
  fs.writeFileSync(file, "export const o = 1;\n");
  await a.fire("tool_result", { toolName: "write", toolCallId: "e1", input: { path: file, content: "x\n" }, details: {}, content: [{ type: "text", text: "ok" }], isError: false });
  await tick(300);
  const first = await turn(a);
  assert.equal(first?.continue, true);
  assert.equal((await turn(a))?.continue, true);
  assert.deepEqual(kinds(await turn(a)), ["pi-foreman-ceremony-incomplete"], "the pass-through");
  assert.equal(await turn(a), undefined);
  git(w.project, "worktree", "remove", "--force", b);
  assert.equal(await turn(a), undefined, "the removed standing checkout does not reset the count");
  const rev = await launch(a, "reviewer", "[pre-pr] review the branch");
  await end(a, rev, "reviewer", "1. FAIL src/x.ts:1 broken\nOverall verdict: FAIL");
  assert.equal((await turn(a))?.continue, true, "a new FAIL starts a new count");
});
