// D260: a `[plan-review]` launch reads its plan in the folder of its launch entry (a linked worktree has its own plan), for the form check,
// the owner facts and the verdict record; an unreadable plan is named with its path and the reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { world } from "./_r46world.ts";
import { ownerFactsLines } from "../ownertext.ts";
import { rmTestTmp } from "./_tmpbase.ts";

const GOOD = "# Widget\n\n## Summary\nWe ship the widget.\n\n## Goal\nShip it.\n\n## Where this belongs\nThe harness.\n";
const NO_SECTION = "# Widget\n\n## Goal\nShip it.\n";
const git = (cwd: string, ...args: string[]): void => void execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });

/** A temp repo with a linked worktree that holds `plan`, the plan of the worktree. */
function linkedWorktree(t: { after(fn: () => void): void }, plan: string): string {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-d260-")));
  t.after(() => rmTestTmp(base));
  const repo = path.join(base, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-q", "-m", "init");
  const wt = path.join(base, "wt");
  git(repo, "worktree", "add", "-q", "-b", "side", wt);
  fs.mkdirSync(path.join(wt, ".workflow", "scratch"), { recursive: true });
  fs.writeFileSync(path.join(wt, ".workflow", "scratch", "plan-widget.md"), plan);
  return wt;
}

test("a plan-review launch with cwd = a linked worktree gets the facts and the form check of that worktree's plan", async (t) => {
  const w = world(t);
  const wt = linkedWorktree(t, GOOD);
  const a = await w.adapter("startup");
  fs.rmSync(w.planFile); // the session folder is read first, so only a plan kept in the worktree alone is the worktree's
  const r = await a.reviewLaunch(undefined, { cwd: wt });
  assert.equal(r.blocked, null, String(r.blocked));
  assert.match(r.task, /Summary section \(\.workflow\/scratch\/plan-widget\.md\): present \(checked by the harness\)/);
});

test("a plan in both folders: the session folder's plan is the one read (as at the checkpoint)", async (t) => {
  const w = world(t);
  const wt = linkedWorktree(t, GOOD);
  fs.writeFileSync(w.planFile, NO_SECTION); // the session's own plan is refused for its form
  const a = await w.adapter("startup");
  assert.match((await a.reviewLaunch(undefined, { cwd: wt })).blocked ?? "", /\[plan_form\]/);
});

test("the verdict of a plan-review run in a linked worktree is recorded for the worktree's plan", async (t) => {
  const sent: { message: { customType: string; content: string }; options: unknown }[] = [];
  const w = world(t, { sent });
  const wt = linkedWorktree(t, GOOD);
  const a = await w.adapter("startup");
  fs.rmSync(w.planFile); // only the worktree has the plan
  const r = await a.reviewLaunch(undefined, { cwd: wt });
  assert.equal(r.blocked, null, String(r.blocked));
  a.endRun(r.id, "Overall verdict: PASS");
  await new Promise((res) => setTimeout(res, 200));
  assert.deepEqual(sent.filter((m) => m.message.customType === "pi-foreman-plan-review-lost"), [], "the verdict found its plan");
  assert.equal((await w.traceEvents()).filter((e) => e.event === "plan_review").length, 1);
});

test("an unreadable plan is named with the path tried and the reason", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-d260-")));
  try {
    const [line] = ownerFactsLines(["plan-gone.md"], dir);
    assert.ok(line.startsWith(`Summary section (plan-gone.md): plan not readable at ${path.join(dir, "plan-gone.md")}: `), line);
    assert.match(line, /: (ENOENT|no such file)[^;]*; judge it as owner text/i);
  } finally {
    rmTestTmp(dir);
  }
});
