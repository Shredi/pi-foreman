// Twins of test_safe_ops_worktree_leftovers.py that call the safe_ops port, not a close/session/sweep caller.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test } from "node:test";
import { ActionError, withGitContext } from "../safeops-core.ts";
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

for (const unknownInode of [false, true]) test(`cleanup does not list a different device (inode ${unknownInode ? "unknown" : "known"})`, async (t) => {
  const r = worktreeRig(t);
  const empty = at(r, "empty"), mount = at(r, "mount"), child = path.join(mount, "nested");
  afterRemove(r, () => { mkdir(empty); mkdir(child); mkdir(at(r, "on-device")); });
  r.put(".workflow/sub/note", "original\n");
  const listed: string[] = [];
  const root = r.io.fs;
  r.io = withFs(r.io, { scanNames(p) {
    if (p === empty || p === mount) listed.push(p);
    return root.scanNames!(p);
  } });
  const { lstatSync, fstatSync } = nodeFs;
  Object.assign(nodeFs, {
    lstatSync: (p: fs.PathLike, opts?: fs.StatSyncOptions) => {
      if (!opts?.bigint) return lstatSync(p, opts);
      const st = lstatSync(p, { bigint: true });
      const name = String(p);
      if (name === empty || name === mount) st.dev += 1n;
      if (unknownInode) st.ino = 0n;
      return st;
    },
    fstatSync: (fd: number, opts?: fs.StatOptions) => {
      if (!opts?.bigint || !unknownInode) return fstatSync(fd, opts);
      return Object.assign(fstatSync(fd, { bigint: true }), { ino: 0n });
    },
  });
  syncBuiltinESMExports();
  try {
    const dest = path.join(r.tmp, "arch");
    const result = await r.op({ workflowArchive: dest });
    assert.deepEqual(listed, [], "no listing of an empty or nonempty folder on a different device");
    assert.deepEqual([result.ok, result.error], [false, "worktree_remains"]);
    assert.match(result.message, /remaining: empty, mount\)/);
    assert.equal(fs.readFileSync(path.join(dest, "sub/note"), "utf8"), "original\n");
    assert.ok(!fs.existsSync(at(r, "on-device")), "same-device cleanup still works");
    assert.ok(fs.statSync(empty).isDirectory() && fs.statSync(child).isDirectory());
    deregistered(r);
  } finally {
    Object.assign(nodeFs, { lstatSync, fstatSync });
    syncBuiltinESMExports();
  }
});

test("Linux CI: cleanup leaves a real tmpfs and its empty child in place", { skip: process.platform !== "linux" || !("CI" in process.env) }, async (t) => {
  const r = worktreeRig(t);
  const mount = at(r, "mounted"), empty = path.join(mount, "empty");
  let mounted = false;
  afterRemove(r, () => {
    mkdir(mount);
    execFileSync("sudo", ["-n", "mount", "-t", "tmpfs", "-o", "size=1m", "tmpfs", mount], { timeout: 30_000 });
    mounted = true;
    mkdir(empty);
  });
  try {
    await remains(r, /remaining: mounted\)/);
    assert.ok(mounted && fs.statSync(empty).isDirectory());
  } finally {
    if (mounted) execFileSync("sudo", ["-n", "umount", mount], { timeout: 30_000 });
  }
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
  // Neither implementation clears a junction at the worktree root itself.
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
    rmdirEntry(p, plain, ids) { if (p === locked) throw denied(); root.rmdirEntry!(p, plain, ids); },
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
    rmdirEntry(p, plain, ids) {
      assert.ok(!swapped || (p !== folder && p !== path.join(folder, "empty")), "no attempt to remove the replaced folder or its outside child");
      root.rmdirEntry!(p, plain, ids);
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
  r.io = withFs(r.io, { rmdirEntry(p, plain, ids) {
    root.rmdirEntry!(p, plain, ids);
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

// Reload just the walk's module (its PLATFORM is captured at import). Keep native Git, paths in the rest of the port, and a real fixture FileRoot.
type WorktreeModule = typeof import("../safeops-worktree.ts");
async function walkAs(platform: NodeJS.Platform): Promise<WorktreeModule> {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...descriptor, value: platform });
  try {
    return await import(`../safeops-worktree.ts?leftovers=${platform}`) as WorktreeModule;
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
}

const errno = (code: string): Error => Object.assign(new Error(code), { code });
const drivePath = (p: string): string => win ? p : `C:${p.replaceAll("/", "\\")}`;

for (const kind of ["link", "empty folder"] as const) {
  test(`post-Git rmdir (${kind}) rechecks a parent swapped after the walk's checks`, async (t) => {
    const r = worktreeRig(t);
    const remove = kind === "link" ? (await walkAs("win32")).removeWorktree : null;
    const chk = await r.check();
    const parent = at(r, "sub");
    const entry = path.join(parent, "entry");
    const outside = path.join(r.tmp, "outside");
    const victim = path.join(outside, "entry");
    mkdir(victim);
    afterRemove(r, () => {
      if (kind === "link") {
        mkdir(parent);
        fs.symlinkSync(outside, entry, win ? "junction" : "dir");
      } else mkdir(entry);
    });
    const root = r.io.fs;
    let swaps = 0;
    r.io = withFs(r.io, {
      readlink(p) {
        const target = root.readlink!(p);
        return p === entry && target !== null ? drivePath(target) : target;
      },
      rmdirEntry(p, plain, ids) {
        if (p === entry) {
          replaceWithLink(parent, outside);
          swaps++;
        }
        root.rmdirEntry!(p, plain, ids);
      },
    });
    const removal = remove ? withGitContext(r.io, {}, (ctx) => remove(ctx, chk)) : r.remove(chk);
    const failure: unknown = await removal.then(() => null, (error: unknown) => error);
    assert.equal(swaps, 1, "the walk reached the real rmdir with the parent swapped");
    assert.ok(fs.lstatSync(parent).isSymbolicLink());
    assert.ok(fs.existsSync(victim), "the empty folder outside the worktree must stay");
    assert.ok(failure instanceof ActionError, String(failure));
    assert.equal(failure.name, "worktree_remains");
    deregistered(r);
  });
}

interface LinkCase {
  read?: (drive: string) => string | null;
  shape?: "root" | "dir" | "swapped" | "redirected parent";
  rmdirError?: string;
  gitFails?: boolean;
  posix?: boolean;
  reads?: number;
  attempts?: number;
  gone?: boolean;
}
const linkCases: Record<string, LinkCase> = {
  "drive-letter link goes, only by checked rmdir": { gone: true, attempts: 1 },
  "drive-letter link with an extended path prefix goes": { read: (p) => `\\\\?\\${p}`, gone: true, attempts: 1 },
  "drive-letter link with an NT prefix goes": { read: (p) => `\\??\\${p}`, gone: true, attempts: 1 },
  "relative link stays": { read: () => "../deps" },
  "drive-relative link stays": { read: (p) => `${p.slice(0, 2)}deps` },
  "rooted link with no drive stays": { read: (p) => p.slice(2) },
  "UNC link stays": { read: () => "\\\\server\\share\\deps" },
  "extended UNC link stays": { read: () => "\\\\?\\UNC\\server\\share\\deps" },
  "volume GUID link stays": { read: () => "\\\\?\\Volume{12345678-9abc-def0-1234-56789abcdef0}\\deps" },
  "marked mount with readlink EINVAL stays": { read: () => { throw errno("EINVAL"); } },
  "marked mount with no readlink answer stays": { read: () => null },
  "link with a denied readlink stays": { read: () => { throw errno("EACCES"); } },
  "link with a denied rmdir stays": { rmdirError: "EACCES", attempts: 1 },
  "link that vanished during readlink is gone": { read: () => { throw errno("ENOENT"); }, gone: true },
  "link that vanished before rmdir is gone": { rmdirError: "ENOENT", gone: true, attempts: 1 },
  "directory is not a link even with a drive-letter readlink answer": { shape: "dir", reads: 0 },
  "worktree root link stays": { shape: "root", reads: 0 },
  "expanded directory replaced by a link stays": { shape: "swapped", reads: 0 },
  "link under a redirected parent stays": { shape: "redirected parent", reads: 0 },
  "no cleanup after a failed Git removal": { gitFails: true, reads: 0 },
  "the same drive-letter link stays on POSIX": { posix: true, reads: 0 },
};

for (const [name, c] of Object.entries(linkCases)) {
  test(`post-Git leftover rule: ${name}`, { skip: win && c.posix && "POSIX" }, async (t) => {
    const { removeWorktree } = await walkAs(c.posix ? process.platform : "win32");
    const r = worktreeRig(t);
    const chk = await r.check();
    const outside = path.join(r.tmp, "deps");
    const link = c.shape === "root" ? r.wt : at(r, c.shape === "redirected parent" ? "sub/entry" : "entry");
    const insideParent = path.dirname(link);
    const movedParent = path.join(r.tmp, "other-parent");
    const keptFile = path.join(outside, "keep");
    write(outside, "keep", "untouched\n");
    const makeLink = (p: string): void => fs.symlinkSync(outside, p, win ? "junction" : "dir");
    const removeLink = (p: string): void => { if (win) fs.rmdirSync(p); else fs.unlinkSync(p); };
    if (c.gitFails) {
      makeLink(link);
      const spawn = r.io.spawn;
      r.io.spawn = (cmd, args, opts) => args[6] === "worktree" && args[7] === "remove"
        ? Promise.resolve({ code: 1, stdout: "", stderr: "refused", timedOut: false }) : spawn(cmd, args, opts);
    } else afterRemove(r, () => {
      mkdir(insideParent);
      if (c.shape === "dir") write(link, "keep", "untouched\n");
      else if (c.shape === "swapped") mkdir(link);
      else if (c.shape === "redirected parent") {
        mkdir(movedParent);
        makeLink(path.join(movedParent, "entry"));
        makeLink(link);
      } else makeLink(link);
    });
    const root = r.io.fs;
    let reads = 0;
    let attempts = 0;
    r.io = withFs(r.io, {
      readlink(p) {
        if (p !== link) return root.readlink!(p);
        reads++;
        try {
          return c.read ? c.read(drivePath(outside)) : drivePath(outside);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") removeLink(p);
          throw e;
        }
      },
      scanNames(p) {
        if (p === link && c.shape !== "dir" && c.shape !== "swapped") assert.fail("must not list the link's target");
        const entries = root.scanNames!(p);
        if (p === link && c.shape === "swapped") {
          fs.renameSync(p, path.join(r.tmp, "original"));
          makeLink(p);
        }
        if (p === insideParent && c.shape === "redirected parent") replaceWithLink(p, movedParent);
        return entries;
      },
      rmdirEntry(p, plain, ids) {
        if (p !== link) return root.rmdirEntry!(p, plain, ids);
        attempts++;
        assert.equal(plain, true, "must recheck the parent at rmdir");
        if (c.rmdirError === "ENOENT") removeLink(p);
        if (c.rmdirError) throw errno(c.rmdirError);
        if (win) root.rmdirEntry!(p, plain, ids);
        else removeLink(p); // POSIX rmdir cannot take a directory symlink; emulate Windows on this leaf only.
      },
      unlink(p, ids) { assert.notEqual(p, link, "must use rmdir, not unlink"); root.unlink!(p, ids); },
      rmtree(p, step, ids) { assert.ok(p !== link && p !== r.wt, "must not remove the tree recursively"); return root.rmtree!(p, step, ids); },
    });
    const removal = withGitContext(r.io, {}, (ctx) => removeWorktree(ctx, chk));
    if (c.gone) {
      assert.equal((await removal).get("branchDeleted"), true);
      assert.equal(fs.existsSync(r.wt), false);
    } else {
      const error = c.gitFails ? "git_failed" : "worktree_remains";
      await assert.rejects(removal, (e) => e instanceof ActionError && e.name === error);
      if (c.shape === "dir") assert.equal(fs.readFileSync(path.join(link, "keep"), "utf8"), "untouched\n");
      else assert.ok(fs.lstatSync(link).isSymbolicLink());
    }
    if (!c.gitFails) deregistered(r);
    assert.equal(reads, c.reads ?? 1, "readlink used only for eligible entries");
    assert.equal(attempts, c.attempts ?? 0, "only eligible links are passed to rmdir");
    assert.equal(fs.readFileSync(keptFile, "utf8"), "untouched\n");
  });
}
