// D361: a removed worktree keeps a standing PASS for finish, `mark V` and the repeat-review refusal; a FAIL or an edited-after-review checkout is dropped as before; a removed checkout covers nothing.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { goneDropped } from "../reviewgates.ts";
import { build, end, git, launch, settle, setup, tick, worktree } from "./_hsrig.ts";
import type { Rig } from "./_hsrig.ts";

const LEDGER = "# Ledger: x\nTier: standard\n\n- [x] 1. item\n- [ ] V. fresh-eyes verification passed\n";
const markV = async (a: Rig): Promise<string> => {
  const r = (await a.tool("foreman_ledger")!.execute("id", { action: "mark", items: ["V"] }, undefined, undefined, a.ctx)) as { content: { text: string }[] };
  return r.content.map((c) => c.text).join("\n");
};
const builderIn = async (a: Rig, cwd: string): Promise<void> => {
  const b = await launch(a, "builder", "build it", { cwd });
  assert.equal(b.blocked, null, String(b.blocked));
  await end(a, b, "builder", "done", cwd);
};

test("goneDropped keeps a standing gone PASS and drops gone fail, none, not reviewed and a revised PASS", () => {
  const g = {
    "/p": { last: "pass" as const, revised: false },
    "/f": { last: "fail" as const, revised: false },
    "/n": { last: "none" as const, revised: false },
    "/u": { last: null, revised: true },
    "/r": { last: "pass" as const, revised: true },
  };
  const r = goneDropped(g, () => false);
  assert.deepEqual(Object.keys(r.gates), ["/p"]);
  assert.deepEqual(r.dropped, ["/f", "/n", "/u", "/r"]);
});

test("PASS in a side worktree, worktree removed: finish passes and mark V is accepted", async (t) => {
  const { a, w } = await setup(t);
  w.state.answer = "allow once";
  const b = worktree(w, "wtb", true);
  await a.writeLedger(LEDGER);
  await build(a, {}, b);
  git(w.project, "worktree", "remove", "--force", b);
  await tick(300);
  assert.equal(await settle(a), "", "the kept PASS counts for finish");
  const text = await markV(a);
  assert.doesNotMatch(text, /V closes after a reviewer PASS that still stands|refused/, text);
  assert.match(text, /\[x\] V\./);
});

test("FAIL in a side worktree, worktree removed, alone: finish stays refused", async (t) => {
  const { a, w } = await setup(t);
  w.state.answer = "allow once";
  const b = worktree(w, "wtb", true);
  await builderIn(a, b);
  const rev = await launch(a, "reviewer", "[pre-pr] review the branch", { cwd: b });
  await end(a, rev, "reviewer", "1. FAIL src/x.ts:1 broken\nOverall verdict: FAIL", b);
  git(w.project, "worktree", "remove", "--force", b);
  assert.notEqual(await settle(a), "");
});

test("a clean live worktree inside the removed one's PASS head stays open: a removed checkout is no coverer", async (t) => {
  const { a, w } = await setup(t);
  w.state.answer = "allow once";
  const b = worktree(w, "wtb", true);
  const c = path.join(path.dirname(b), "wtc");
  git(w.project, "worktree", "add", "-q", "-b", "wtc", c, "wtb"); // clean, HEAD equal to wtb's
  await builderIn(a, c); // built, no review
  await build(a, {}, b);
  assert.equal(await settle(a), "", "while wtb exists it covers wtc");
  git(w.project, "worktree", "remove", "--force", b);
  assert.notEqual(await settle(a), "", "wtc is open once wtb is gone");
});

test("a worktree removed and created again at the same path is a live checkout again: no credit beyond an equal live entry", async (t) => {
  const run = async (recreate: boolean): Promise<string[]> => {
    const { a, w } = await setup(t);
    w.state.answer = "allow once";
    const b = worktree(w, recreate ? "wtb" : "wtn", true);
    await build(a, {}, b);
    if (recreate) {
      git(w.project, "worktree", "remove", "--force", b);
      git(w.project, "worktree", "add", "-q", "-b", "wtb2", b, "wtb");
      assert.equal(fs.existsSync(b), true);
    }
    const seen = [await settle(a)];
    fs.writeFileSync(path.join(b, "later.ts"), "export const x = 1;\n"); // work after the re-creation
    await builderIn(a, b);
    seen.push(await settle(a));
    await end(a, await launch(a, "reviewer", "[pre-pr] review the branch", { cwd: b }), "reviewer", "Overall verdict: PASS", b);
    seen.push(await settle(a));
    return seen;
  };
  const control = await run(false);
  assert.deepEqual(control.map((x) => x === ""), [true, false, true], "the live control: stands, open after the edit, closed after the re-review");
  const again = await run(true);
  assert.deepEqual(again.map((x) => x === ""), [true, false, true]);
});
