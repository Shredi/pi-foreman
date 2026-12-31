// The twins of tests/test_safe_ops_pi_tasks.py's shared check and removal cases.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { ActionError, opsConfig } from "../safeops-core.ts";
import { git, precondition, worktreeRig, write, type WorktreeRig } from "./_safeops.ts";

const win = process.platform === "win32";
const folded = win || process.platform === "darwin";
const dirty = "git status is not empty (changes or untracked files)";
const nested = "an untracked folder holds a nested repository: ";
const task = ".pi/tasks/s-1/output";
const read = (p: string): string => fs.readFileSync(p, "utf8");
const tasksOf = (r: WorktreeRig): string => path.join(r.wt, ".pi", "tasks");
const rig = (t: TestContext): WorktreeRig => worktreeRig(t, { ignore: "*.log\n" });
const patterns = (...globs: string[]): ReturnType<typeof opsConfig> => opsConfig(new Map([["worktreeDisposable", globs]]));
const link = (at: string, dest: string): void => {
  fs.symlinkSync(dest, at, win ? "junction" : "dir");
  assert.ok(fs.lstatSync(at).isSymbolicLink());
};
const refused = async (r: WorktreeRig, detail = dirty): Promise<void> => {
  assert.equal((await precondition(r.check(), "worktree_dirty")).detail, detail);
  assert.ok(fs.existsSync(r.wt));
};
const removed = async (r: WorktreeRig, plan = [".pi/tasks/"]): Promise<void> => {
  const chk = await r.check();
  assert.deepEqual(chk.untracked, plan);
  assert.equal((await r.remove(chk)).get("branchDeleted"), true);
  assert.equal(fs.existsSync(r.wt), false);
};

for (const ignored of [false, true]) test(`only tasks${ignored ? " with an ignored log" : ""} are removed`, async (t) => {
  const r = rig(t);
  r.put(task);
  if (ignored) r.put(".pi/tasks/s-1/ignored.log");
  assert.equal(git(r.wt, "status", "--porcelain", "-z", "--untracked-files=normal"), "?? .pi/\0");
  await removed(r);
});

test("every sibling blocks even when empty, ignored or disposable", async (t) => {
  const r = rig(t);
  r.put(task);
  const pi = path.join(r.wt, ".pi");
  for (const [rel, data] of [
    ["settings.json", '{"custom":true}'], ["settings.json", '{"packages":[".."]}'], ["extensions/x.ts", "export {}"],
    ["personal.txt", "keep"], ["personal.log", "keep"], ["empty", null], [".DS_Store", "keep"], ["node_modules/index.js", "keep"],
  ] as const) {
    const p = path.join(pi, rel);
    if (data === null) fs.mkdirSync(p);
    else write(pi, rel, data);
    await refused(r);
    assert.equal(read(path.join(r.wt, task)), "x\n", rel);
    assert.equal(fs.statSync(p).isDirectory() ? null : read(p), data, rel);
    fs.rmSync(path.join(pi, rel.split("/")[0]!), { recursive: true });
  }
});

test("a user's file without tasks, and tasks as a file, both block", async (t) => {
  const r = rig(t);
  for (const rel of [".pi/personal.txt", ".pi/tasks"]) {
    r.put(rel, "keep");
    await refused(r);
    assert.equal(read(path.join(r.wt, rel)), "keep");
    fs.unlinkSync(path.join(r.wt, rel));
  }
});

for (const shape of ["tasks outside", "tasks inside", "pi outside"] as const) test(`a directory ${win ? "junction" : "link"} for ${shape} blocks`, async (t) => {
  const r = rig(t);
  const [name, where] = shape.split(" ");
  const dest = path.join(where === "inside" ? r.wt : r.tmp, "dest");
  const keep = name === "pi" ? "tasks/keep" : "keep";
  write(dest, keep, "keep");
  if (where === "inside") {
    r.commit("dest/keep");
    git(r.repo, "merge", "--ff-only", "feat");
  }
  const pi = path.join(r.wt, ".pi");
  if (name === "tasks") fs.mkdirSync(pi);
  const entry = name === "tasks" ? tasksOf(r) : pi;
  link(entry, dest);
  await refused(r);
  assert.ok(fs.lstatSync(entry).isSymbolicLink());
  assert.equal(read(path.join(dest, keep)), "keep");
});

test(`a ${win ? "junction" : "link"} inside tasks is not followed and only the link goes`, async (t) => {
  const r = rig(t);
  r.put(task);
  write(r.tmp, "outside/.git/keep", "keep");
  link(path.join(tasksOf(r), "link"), path.join(r.tmp, "outside"));
  await removed(r);
  assert.equal(read(path.join(r.tmp, "outside", ".git", "keep")), "keep");
});

test("nested .git files and directories at both depths, with platform case folding", async (t) => {
  const r = rig(t);
  r.put(task);
  for (const marker of [".git", ".GIT"]) for (const depth of ["", "a/b/c/"]) for (const contents of ["", "/HEAD"]) {
    const rel = `${depth}${marker}${contents}`;
    write(tasksOf(r), rel, "keep");
    if (marker === ".git" || folded) await refused(r, `${nested}.pi/tasks/`);
    else assert.deepEqual((await r.check()).untracked, [".pi/tasks/"]);
    assert.equal(read(path.join(tasksOf(r), rel)), "keep");
    assert.equal(read(path.join(r.wt, task)), "x\n");
    fs.rmSync(path.join(tasksOf(r), depth, marker), { recursive: true });
  }
});

test("case-variant .GIT in untracked .workflow/ follows the platform case rule", async (t) => {
  const r = rig(t);
  r.put(".workflow/note.md");
  for (const depth of ["", "a/b/c/"]) for (const contents of ["", "/HEAD"]) {
    const marker = `${depth}.GIT`;
    const file = `.workflow/${marker}${contents}`;
    r.put(file);
    const chk = r.check({ topLevel: [".workflow"] });
    if (folded) assert.equal((await precondition(chk, "worktree_dirty")).detail, `${nested}.workflow/`);
    else assert.deepEqual((await chk).untracked, [".workflow/"]);
    assert.equal(read(path.join(r.wt, file)), "x\n");
    assert.equal(read(path.join(r.wt, ".workflow/note.md")), "x\n");
    fs.rmSync(path.join(r.wt, ".workflow", marker), { recursive: true });
  }
});

test("a nested repository beside tasks blocks", async (t) => {
  const r = rig(t);
  r.put(task);
  const other = path.join(r.wt, ".pi", "other");
  fs.mkdirSync(other);
  git(other, "init", "-q");
  await refused(r);
  assert.ok(fs.existsSync(path.join(other, ".git", "HEAD")));
  assert.equal(read(path.join(r.wt, task)), "x\n");
});

test("case variants are not admitted", async (t) => {
  const r = rig(t);
  for (const rel of [".pi/Tasks/output", ".PI/tasks/output"]) {
    r.put(rel);
    await refused(r);
    assert.equal(read(path.join(r.wt, rel)), "x\n");
    fs.rmSync(path.join(r.wt, rel.split("/")[0]!), { recursive: true });
  }
});

test("the configured list still decides, with a matching .pi/ keeping its old behavior", async (t) => {
  const r = rig(t);
  r.put(task);
  r.cfg = patterns("node_modules/");
  await refused(r);
  assert.equal(read(path.join(r.wt, task)), "x\n");
  r.put(".pi/personal.txt");
  r.cfg = patterns(".pi/", ".pi/tasks/");
  await removed(r, [".pi/"]);
});

test("Git refuses an untracked file added to .pi/ after the check", async (t) => {
  const r = rig(t);
  r.put(task);
  const chk = await r.check();
  r.put(".pi/just-added", "keep");
  await assert.rejects(r.remove(chk), (e) => e instanceof ActionError && e.name === "git_failed");
  assert.equal(fs.existsSync(tasksOf(r)), false);
  assert.equal(read(path.join(r.wt, ".pi/just-added")), "keep");
});

test("tracked .pi still matches tasks directly and checks only its top level", async (t) => {
  const r = rig(t);
  r.put(".pi/tracked");
  r.commit(".pi/tracked");
  git(r.repo, "merge", "--ff-only", "feat");
  r.put(task);
  r.put(".pi/tasks/sub/.git/HEAD");
  await removed(r);
});

test("an ignored file outside tasks still blocks", async (t) => {
  const r = rig(t);
  r.put(task);
  r.put("personal.log", "keep");
  const e = await precondition(r.check(), "ignored_files");
  assert.deepEqual(e.files, ["personal.log"]);
  assert.equal(read(path.join(r.wt, task)), "x\n");
  assert.equal(read(path.join(r.wt, "personal.log")), "keep");
});
