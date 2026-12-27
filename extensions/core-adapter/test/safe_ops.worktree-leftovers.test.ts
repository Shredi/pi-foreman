// Twins of test_safe_ops_worktree_leftovers.py that call the safe_ops port, not a close/session/sweep caller.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { git, withFs, worktreeRig, write, type WorktreeRig } from "./_safeops.ts";

const win = process.platform === "win32";
const symlinks = { skip: win && "ordinary symlinks need a privilege on Windows" };
const junctions = { skip: !win && "junctions exist only on Windows" };
const at = (r: WorktreeRig, rel: string): string => path.join(r.wt, rel);
const mkdir = (p: string): void => { fs.mkdirSync(p, { recursive: true }); };
const denied = (): Error => Object.assign(new Error("denied by fixture"), { code: "EACCES" });

// Real Git must deregister the worktree first; recreate the leftover only at that boundary.
function afterRemove(r: WorktreeRig, create: () => void): void {
  const spawn = r.io.spawn;
  r.io = { ...r.io, spawn: async (cmd, args, opts) => {
    const result = await spawn(cmd, args, opts);
    if (args[6] === "worktree" && args[7] === "remove" && result.code === 0) create();
    return result;
  } };
}

function deregistered(r: WorktreeRig): void {
  assert.equal(git(r.repo, "worktree", "list", "--porcelain", "-z").split("\0").includes(`worktree ${r.wt.replaceAll("\\", "/")}`), false);
}

async function remains(r: WorktreeRig, detail: RegExp, more?: object): Promise<string> {
  const answer = await r.op(more);
  assert.deepEqual([answer.ok, answer.error], [false, "worktree_remains"], JSON.stringify(answer));
  const message: string = answer.message;
  assert.match(message, /Git removed the worktree entry, but the folder remains:/);
  assert.ok(message.includes(r.wt));
  assert.match(message, detail);
  assert.match(message, /you can delete the folder by hand$/);
  deregistered(r);
  return message;
}

test("test_only_empty_folders_are_cleared", async (t) => {
  const r = worktreeRig(t);
  afterRemove(r, () => mkdir(at(r, "a/b")));
  const out = await r.opRemoved();
  assert.equal(out.branchDeleted, true);
  deregistered(r);
});

test("test_files_are_kept_and_at_most_three_named_but_branch_and_trust_go", async (t) => {
  const r = worktreeRig(t);
  const store = path.join(r.tmp, "agent", "trust.json");
  fs.writeFileSync(store, JSON.stringify({ [r.wt]: true }));
  write(path.dirname(store), "pi-foreman/state/sessions.json", JSON.stringify({ version: 1, sessions: [{ id: "test", trusted: r.wt }] }));
  const files = [0, 1, 2, 3].map((n) => `left/data-${n}.txt`);
  afterRemove(r, () => {
    for (const file of files) r.put(file, "kept\n");
    mkdir(at(r, "empty/nested"));
  });
  const message = await remains(r, /remaining: left\/data-0\.txt, left\/data-1\.txt, left\/data-2\.txt\)/);
  assert.ok(!message.includes(files[3]!));
  for (const file of files) assert.equal(fs.readFileSync(at(r, file), "utf8"), "kept\n");
  assert.equal(fs.existsSync(at(r, "empty")), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(store, "utf8")), {});
  assert.ok(!r.branches().includes("feat"));
});

test("test_verified_branch_that_has_moved_is_reported_as_kept", async (t) => {
  const r = worktreeRig(t);
  const tip = git(r.wt, "rev-parse", "HEAD").trim();
  afterRemove(r, () => {
    r.put("left/data.txt", "kept\n");
    git(r.repo, "commit", "--allow-empty", "-qm", "move branch tip");
    git(r.repo, "branch", "-f", "feat", "HEAD");
  });
  await remains(r, /remaining: left\/data\.txt\); branch feat was not deleted/, { verifiedMerged: tip, verifiedBranch: "feat" });
  assert.notEqual(git(r.repo, "rev-parse", "feat").trim(), tip);
});

test("test_symlink_is_kept_without_visiting_its_target", symlinks, async (t) => {
  const r = worktreeRig(t);
  const outside = path.join(r.tmp, "outside");
  mkdir(path.join(outside, "empty"));
  const link = at(r, "links/external");
  afterRemove(r, () => { mkdir(path.dirname(link)); fs.symlinkSync(outside, link, "dir"); });
  await remains(r, /remaining: links\/external\)/);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.ok(fs.statSync(path.join(outside, "empty")).isDirectory());
});

test("test_replacement_worktree_link_is_not_touched", async (t) => {
  const r = worktreeRig(t);
  const outside = path.join(r.tmp, "outside");
  mkdir(path.join(outside, "empty"));
  // Python does not clear a junction at the root itself; only leftover junctions below it differ.
  afterRemove(r, () => fs.symlinkSync(outside, r.wt, win ? "junction" : "dir"));
  await remains(r, /folder remains: .*wt;/);
  assert.ok(fs.lstatSync(r.wt).isSymbolicLink());
  assert.ok(fs.statSync(path.join(outside, "empty")).isDirectory());
});

test("test_failed_rmdir_and_unreadable_directory_do_not_stop_other_cleanup", async (t) => {
  const r = worktreeRig(t);
  const [locked, unreadable, clear] = ["locked", "unreadable", "clear"].map((rel) => at(r, `${rel}/nested`)) as [string, string, string];
  afterRemove(r, () => { for (const p of [locked, unreadable, clear]) mkdir(p); });
  const root = r.io.fs;
  const { scanNames } = root;
  r.io = withFs(r.io, {
    rmdirEntry(p, plain) { if (p === locked) throw denied(); root.rmdirEntry!(p, plain); },
    scanNames(p) { if (p === unreadable) throw denied(); return scanNames!(p); },
  });
  await remains(r, /remaining: locked\/nested, unreadable\/nested\)/);
  assert.ok(fs.existsSync(locked));
  assert.ok(fs.existsSync(unreadable));
  assert.equal(fs.existsSync(path.dirname(clear)), false);
});

function replaceWithLink(folder: string, outside: string): void {
  fs.renameSync(folder, `${folder}-original`);
  fs.symlinkSync(outside, folder, win ? "junction" : "dir");
}

test("test_parent_swapped_after_git_remove_keeps_outside_worktree_and_its_empty_folders", async (t) => {
  const r = worktreeRig(t);
  const parent = path.join(r.tmp, "parent");
  mkdir(parent);
  const moved = path.join(parent, "wt");
  git(r.repo, "worktree", "move", r.wt, moved);
  r.wt = moved;
  const outside = path.join(r.tmp, "outside");
  const victim = path.join(outside, "wt", "empty");
  mkdir(victim);
  let swapped = false;
  afterRemove(r, () => { replaceWithLink(parent, outside); swapped = true; });
  const { scanNames } = r.io.fs;
  r.io = withFs(r.io, { scanNames(p) {
    assert.ok(!swapped || p !== moved, "a redirected parent must stop the walk before listing its children");
    return scanNames!(p);
  } });
  await remains(r, /folder remains: .*wt;/, { args: { path: moved } });
  assert.ok(fs.statSync(victim).isDirectory());
});

async function listingSwap(r: WorktreeRig, rel: string, withChild: boolean): Promise<void> {
  const folder = at(r, rel);
  const outside = path.join(r.tmp, "outside");
  const victim = path.join(outside, "empty");
  mkdir(withChild ? victim : outside);
  afterRemove(r, () => mkdir(withChild ? path.join(folder, "empty") : folder));
  const root = r.io.fs;
  const { scanNames } = root;
  let swapped = false;
  r.io = withFs(r.io, {
    scanNames(p) {
      const entries = scanNames!(p);
      if (!swapped && p === folder && !fs.existsSync(at(r, ".git"))) { replaceWithLink(folder, outside); swapped = true; }
      return entries;
    },
    rmdirEntry(p, plain) {
      assert.ok(!swapped || (p !== folder && p !== path.join(folder, "empty")), "no attempt to remove the replaced folder or its outside child");
      root.rmdirEntry!(p, plain);
    },
  });
  const message = await remains(r, withChild ? /remaining: (?:sub\/)?empty\)/ : /remaining: sub\)/);
  assert.ok(swapped);
  assert.ok(fs.statSync(withChild ? victim : outside).isDirectory());
  assert.ok(fs.lstatSync(folder).isSymbolicLink());
  assert.ok(message.includes(r.wt));
}

test("test_listed_folder_swapped_for_link_does_not_visit_its_outside_children", (t) => listingSwap(worktreeRig(t), "sub", true));
test("test_worktree_itself_swapped_for_link_does_not_visit_its_outside_children", (t) => listingSwap(worktreeRig(t), "", true));
test("test_listed_empty_folder_swapped_for_link_is_not_passed_to_final_rmdir", (t) => listingSwap(worktreeRig(t), "sub", false));

test("the final look catches a path recreated after the last rmdir", async (t) => {
  const r = worktreeRig(t);
  afterRemove(r, () => mkdir(at(r, "empty")));
  const root = r.io.fs;
  r.io = withFs(r.io, { rmdirEntry(p, plain) {
    root.rmdirEntry!(p, plain);
    if (p === r.wt) r.put("late.txt", "kept\n");
  } });
  await remains(r, /folder remains: .*wt;/);
  assert.equal(fs.readFileSync(at(r, "late.txt"), "utf8"), "kept\n");
});

async function ignoredJunctions(r: WorktreeRig, rels: string[]): Promise<void> {
  const targets = rels.map((rel, n) => {
    const outside = path.join(r.tmp, `outside-${n}`);
    write(outside, "keep.txt", "outside\n");
    const p = at(r, `node_modules/${rel}`);
    mkdir(path.dirname(p));
    fs.symlinkSync(outside, p, "junction");
    return path.join(outside, "keep.txt");
  });
  r.put("node_modules/marker.txt");
  const chk = await r.check();
  assert.deepEqual([chk.untracked, chk.withGit], [[], ["node_modules/"]]);
  await r.opRemoved();
  for (const target of targets) assert.equal(fs.readFileSync(target, "utf8"), "outside\n");
}

test("test_op_remove_clears_top_level_ignored_node_modules_junction", junctions, (t) => ignoredJunctions(worktreeRig(t), ["pkg"]));
test("test_op_remove_clears_two_junctions_across_nested_levels", junctions, (t) => ignoredJunctions(worktreeRig(t), ["pkg/first", "pkg/deeper/second"]));
