// Read failures, limits and a disappearing entry in the untracked .pi/tasks/ scan.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { withGitContext } from "../safeops-core.ts";
import { checkWorktree } from "../safeops-worktree.ts";
import { crowded, precondition, withFs, worktreeRig, type WorktreeRig } from "./_safeops.ts";

const win = process.platform === "win32";
const dirty = "git status is not empty (changes or untracked files)";
const cannotRead = "untracked .pi/tasks/ could not be read";
const task = ".pi/tasks/s-1/output";
const read = (p: string): string => fs.readFileSync(p, "utf8");
const tasksOf = (r: WorktreeRig): string => path.join(r.wt, ".pi", "tasks");
const rig = (t: TestContext): WorktreeRig => worktreeRig(t, { ignore: "*.log\n" });
const refused = async (r: WorktreeRig, detail = dirty): Promise<void> => {
  assert.equal((await precondition(r.check(), "worktree_dirty")).detail, detail);
  assert.ok(fs.existsSync(r.wt));
};

test("lstat and listing errors or unknown entry kinds refuse without deleting", async (t) => {
  const r = rig(t);
  r.put(task);
  const pi = path.dirname(tasksOf(r));
  const tasks = tasksOf(r);
  const io = r.io;
  for (const p of [pi, tasks]) {
    for (const fail of [
      Object.assign(new Error("EACCES: permission denied"), { code: "EACCES", path: p }),
      new Error(`file access outside the sandbox: ${p}`),
    ]) {
      let triggered = false;
      const deny = (at: string): void => {
        if (path.resolve(at) !== p) return;
        triggered = true;
        throw fail;
      };
      r.io = withFs(io, { lstat: (at) => (deny(at), io.fs.lstat!(at)) });
      await refused(r);
      assert.ok(triggered, `lstat attempted for ${p}`);
      triggered = false;
      r.io = withFs(io, { scanNames: (at) => (deny(at), io.fs.scanNames!(at)) });
      await refused(r, p === pi ? dirty : cannotRead);
      assert.ok(triggered, `listing attempted for ${p}`);
    }
    r.io = withFs(io, { scanNames: (at) => io.fs.scanNames!(at).map((ent) => path.resolve(at) === p ? { ...ent, dir: null } : ent) });
    await refused(r, p === pi ? dirty : cannotRead);
    assert.equal(read(path.join(r.wt, task)), "x\n");
  }
});

test("tasks vanishes after listing .pi", async (t) => {
  const r = rig(t);
  r.put(task);
  const tasks = tasksOf(r);
  const moved = path.join(r.tmp, "moved-tasks");
  const io = r.io;
  r.io = withFs(io, { scanNames: (p) => {
    const entries = io.fs.scanNames!(p);
    if (path.resolve(p) === path.dirname(tasks)) fs.renameSync(tasks, moved);
    return entries;
  } });
  await refused(r);
  assert.equal(read(path.join(moved, "s-1", "output")), "x\n");
});

test("tasks over the cap refuses", async (t) => {
  const r = rig(t);
  r.put(task);
  r.io = crowded(r.io, tasksOf(r));
  await refused(r, "untracked .pi/tasks/ too large to check");
  assert.equal(read(path.join(r.wt, task)), "x\n");
});

test("unreadable tasks refuses", { skip: win || process.getuid?.() === 0 }, async (t) => {
  const r = rig(t);
  r.put(task);
  const tasks = tasksOf(r);
  try {
    const chk = withGitContext(r.io, {}, (ctx) => checkWorktree({ ...ctx, git: async (args, ...rest) => {
      const res = await ctx.git(args, ...rest);
      if (args[0] === "status") fs.chmodSync(tasks, 0);
      return res;
    } }, r.repo, r.wt, r.cfg));
    assert.equal((await precondition(chk, "worktree_dirty")).detail, cannotRead);
  } finally {
    fs.chmodSync(tasks, 0o700);
  }
  assert.equal(read(path.join(r.wt, task)), "x\n");
});
