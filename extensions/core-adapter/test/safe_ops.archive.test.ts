// The twins of the archive cases of tests/test_safe_ops_result_append.py, _workflow_archive, _workflow_case, _workflow_race, _workflow_reasons, _workflow_untracked and
// test_foreman_close_archive_covers.py: the same case names. A name that two classes use has its class in front. A refusal also has to leave the worktree and the branches
// as they were (`worktreeRig`). Cases that run foreman_close.py have no twin here.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { archiveBeforeRemove, archiveWorkflow, type Snapshot, type WorktreeCheck, workflowArchivable, workflowCovered, workflowHasGit, workflowTracked } from "../safeops-archive.ts";
import { type GitContext, Precondition, withGitContext } from "../safeops-core.ts";
import { crowded, git, precondition, unreadable, withFs, worktreeRig, write, type WorktreeRig } from "./_safeops.ts";

const win = process.platform === "win32";
const links = { skip: win && "symlinks need a privilege on Windows" };
const folded = { skip: process.platform === "linux" && "the port takes the rule of its platform: letter case counts here" };
const posix = { skip: win && "no such file there" };

interface Rig extends WorktreeRig {
  /** The archive folder, `<tmp>/handoff/workflow`. */
  dest: string;
  /** What the adapter adds to the request. */
  key: { workflowArchive: string; cwd: string };
  archived: (rel: string) => string;
  /** Neither the folder nor anything in it was made. */
  noCopy: () => void;
  git: <T>(fn: (ctx: GitContext) => Promise<T>) => Promise<T>;
}
function rig(t: TestContext, ignore = "", files: Record<string, string> = {}): Rig {
  const r = worktreeRig(t, { ignore });
  for (const [rel, text] of Object.entries(files)) r.put(rel, text);
  const dest = path.join(r.tmp, "handoff", "workflow");
  return Object.assign(r, {
    dest, key: { workflowArchive: dest, cwd: r.wt },
    archived: (rel: string) => fs.readFileSync(path.join(dest, rel), "utf8"),
    noCopy: () => assert.equal(fs.existsSync(dest), false),
    git: <T>(fn: (ctx: GitContext) => Promise<T>) => withGitContext(r.io, {}, fn),
  });
}
const NOTE = ".workflow/ledger.md";
const noted = (t: TestContext, more: Record<string, string> = {}, ignore = ""): Rig => rig(t, ignore, { [NOTE]: "x\n", ...more });
const IGNORED = ".workflow/\n";

// ------------------------------------------------------------------ test_safe_ops_result_append.py: ResultAppendTest

const RESULT = ".workflow/result-20261203-1200-abcd1234.md";
/** A result that got a line after it was archived. */
const appended = async (r: Rig): Promise<Snapshot> => {
  r.put(RESULT, "result\n");
  const snap = await archiveWorkflow(r.io, r.wt, r.dest);
  fs.appendFileSync(path.join(r.wt, RESULT), "## Merge cleanup\n");
  return snap;
};

test("test_a_result_appended_after_the_archive_is_removed_with_the_worktree_and_archived_final", async (t) => {
  const r = rig(t, IGNORED);
  await appended(r);
  await r.opRemoved(r.key);
  assert.equal(r.archived(path.basename(RESULT)), "result\n## Merge cleanup\n");
});

test("test_the_byte_equal_check_stays_strict_for_a_stale_copy", async (t) => {
  const r = rig(t, IGNORED);
  const { copied } = await appended(r);
  await r.refused("ignored_files", { copied });
});

test("test_an_unrelated_ignored_file_is_still_refused", async (t) => {
  const r = rig(t, `${IGNORED}notes.secret\n`);
  await appended(r);
  r.put("notes.secret");
  await r.opRefused("ignored_files", r.key);
});

// ------------------------------------------------------------------ test_safe_ops_workflow_archive.py

test("test_a_not_ignored_workflow_folder_is_copied_then_removed", async (t) => {
  const r = noted(t);
  assert.deepEqual((await r.opRemoved(r.key)).workflowArchive, { dir: r.dest, files: 1 });
  assert.equal(r.archived("ledger.md"), "x\n");
});

test("ArchiveRemoveTest: test_the_key_in_args_is_ignored", async (t) => {
  const r = noted(t);
  assert.match(await r.opRefused("worktree_dirty", { args: { path: r.wt, workflowArchive: r.dest } }), /git status/);
  r.noCopy();
});

test("test_with_the_key_it_is_archived_and_removed", async (t) => {
  const r = noted(t, {}, IGNORED);
  await r.opRemoved(r.key);
  assert.equal(r.archived("ledger.md"), "x\n");
});

test("test_without_the_key_it_refuses", async (t) => { await noted(t, {}, IGNORED).opRefused("ignored_files"); });

test("test_a_link_inside_the_folder_refuses_and_keeps_both", links, async (t) => {
  const r = noted(t);
  fs.symlinkSync(path.join(r.repo, "tracked.txt"), path.join(r.wt, ".workflow", "lnk"));
  for (let n = 0; n < 2; n++) assert.match(await r.opRefused("worktree_dirty", r.key), /left out/); // a retry overwrites the same files
  assert.equal(r.archived("ledger.md"), "x\n");
  assert.deepEqual(fs.readdirSync(path.dirname(r.dest)), ["workflow"]);
});

for (const [name, rel] of [
  ["test_a_nested_repository_refuses", ".workflow/sub/deep/.git/HEAD"],
  ["test_a_top_level_dot_git_refuses", ".workflow/.git"],
  ["test_an_untracked_user_file_refuses_before_any_copy", "mine.txt"],
] as const) {
  test(name, async (t) => {
    const r = noted(t, { [rel]: "x\n" });
    await r.opRefused("worktree_dirty", r.key);
    r.noCopy();
  });
}

test("test_a_relative_archive_is_a_bad_request", async (t) => {
  const r = noted(t);
  await r.opRefused("bad_request", { ...r.key, workflowArchive: "rel/workflow" });
});

test("test_an_archive_inside_the_worktree_is_a_bad_request", async (t) => {
  const r = noted(t);
  await r.opRefused("bad_request", { ...r.key, workflowArchive: path.join(r.wt, "keep") });
});

// Port only, no Python twin: the port refuses more than Python. safe_ops.py takes the worktree itself as the archive folder, copies `.workflow/` into the worktree
// and removes it with the worktree; when the copies are ignored, as `*.log` is here, it answers ok and the notes are gone. The port refuses before it makes, copies
// or deletes anything (second opinion c1f10c72, finding 3).
const sep = path.sep;
const LOG = ".workflow/notes.log";
for (const [name, dest] of [
  ["the worktree itself", (wt: string) => wt],
  ["the worktree with a trailing separator", (wt: string) => `${wt}${sep}`],
  ["the worktree through a .. step", (wt: string) => `${wt}${sep}.workflow${sep}..`],
] as const) {
  test(`port only: an archive that is ${name} is a bad request and changes nothing`, async (t) => {
    const r = rig(t, `${IGNORED}*.log\n`, { [LOG]: "x\n" });
    const listed = (): string => git(r.repo, "worktree", "list", "--porcelain");
    const before = listed();
    assert.match(await r.opRefused("bad_request", { ...r.key, workflowArchive: dest(r.wt) }), /workflowArchive must be an absolute path outside the worktree/);
    assert.equal(listed(), before);
    assert.deepEqual(r.branches(), ["feat", "main"]);
    assert.equal(fs.readFileSync(path.join(r.wt, LOG), "utf8"), "x\n");
    assert.equal(fs.existsSync(path.join(r.wt, "notes.log")), false);
  });
}

test("port only: an archive beside the worktree whose name starts with the worktree's is archived and removed", async (t) => {
  const r = noted(t);
  const dir = `${r.wt}-notes`;
  assert.deepEqual((await r.opRemoved({ ...r.key, workflowArchive: dir })).workflowArchive, { dir, files: 1 });
  assert.equal(fs.readFileSync(path.join(dir, "ledger.md"), "utf8"), "x\n");
});

test("test_a_copy_error_refuses_and_keeps_the_worktree", async (t) => {
  const r = noted(t);
  const real = r.io.fs;
  r.io = withFs(r.io, { writeFile: (p, data, opts) => {
    if (path.basename(p) !== "ledger.md") return real.writeFile(p, data, opts);
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES", syscall: "open", path: p });
  } });
  assert.match(await r.opRefused("worktree_dirty", r.key), /archive failed: (?:Permission denied|Access is denied)/);
});

test("test_an_unwritable_archive_folder_refuses", async (t) => {
  const r = noted(t);
  write(r.tmp, "blocker", "file\n");
  await r.opRefused("worktree_dirty", { ...r.key, workflowArchive: path.join(r.tmp, "blocker", "workflow") });
});

test("test_pi_tmp_is_disposable", async (t) => { await rig(t, "", { ".pi-tmp/x": "t\n" }).opRemoved(); });

/** A commit that is not in main, and notes. */
const merged = (t: TestContext): [Rig, string] => {
  const r = rig(t, "", { "new.txt": "n\n" });
  r.commit("new.txt");
  r.put(NOTE, "v\n");
  return [r, git(r.wt, "rev-parse", "HEAD").trim()];
};

test("test_verified_merged_with_the_key_archives_and_removes", async (t) => {
  const [r, sha] = merged(t);
  assert.equal((await r.opRemoved({ ...r.key, verifiedMerged: sha, verifiedBranch: "feat" })).workflowArchive.files, 1);
  assert.equal(r.archived("ledger.md"), "v\n");
});

test("test_a_stale_merge_refuses_before_the_copy", async (t) => {
  const [r] = merged(t);
  await r.opRefused("verified_merged_stale", { ...r.key, verifiedMerged: "0".repeat(40), verifiedBranch: "feat" });
  r.noCopy();
});

/** `rel` is tracked, and the branch is merged. */
const tracked = (t: TestContext, rel = ".workflow/x/r.md"): Rig => {
  const r = rig(t, "", { [rel]: "t\n" });
  r.commit(rel);
  git(r.repo, "merge", "-q", "--ff-only", "feat");
  return r;
};

test("test_tracked_files_are_removed_as_before_without_an_archive", async (t) => {
  const r = tracked(t);
  await r.opRemoved(r.key);
  r.noCopy();
});

test("test_tracked_files_are_not_deleted_before_git_refuses", async (t) => {
  const r = tracked(t);
  r.put(".workflow/x/extra.md"); // untracked inside a tracked folder
  await r.opRefused("worktree_dirty", r.key);
  r.noCopy();
});

test("test_a_tracked_closed_folder_is_not_left_out", async (t) => {
  const r = tracked(t, ".workflow/closed/a.md");
  assert.ok(!("workflowArchive" in (await r.opRemoved(r.key))));
});

/** An empty folder `<tmp>/<name>`, and that nothing was written to it. */
const empty = (r: Rig, name: string): [string, () => void] => {
  const dir = path.join(r.tmp, name);
  fs.mkdirSync(dir);
  return [dir, () => assert.deepEqual(fs.readdirSync(dir), [])];
};

test("test_a_link_as_the_archive_folder_is_a_bad_request", links, async (t) => {
  const r = noted(t);
  const [real, untouched] = empty(r, "real");
  fs.mkdirSync(path.dirname(r.dest));
  fs.symlinkSync(real, r.dest);
  await r.opRefused("bad_request", r.key);
  untouched();
});

test("test_a_link_as_a_parent_of_the_archive_is_a_bad_request", links, async (t) => {
  const r = noted(t);
  const [real, untouched] = empty(r, "real");
  fs.symlinkSync(real, path.join(r.tmp, "h"));
  await r.opRefused("bad_request", { ...r.key, workflowArchive: path.join(r.tmp, "h", "workflow") });
  untouched();
});

test("test_archive_workflow_does_not_follow_a_link_inside_dest", links, async (t) => {
  const r = rig(t, "", { ".workflow/sub/a.md": "a\n" });
  const [outside, untouched] = empty(r, "outside");
  fs.mkdirSync(r.dest, { recursive: true });
  fs.symlinkSync(outside, path.join(r.dest, "sub"));
  const res = await archiveWorkflow(r.io, r.wt, r.dest);
  assert.equal(res.files, 0);
  assert.ok(res.leftOut.some((x) => x.includes("link")));
  untouched();
});

test("test_a_resolved_nonexisting_archive_below_a_link_is_removed", links, async (t) => {
  const r = noted(t);
  const [real] = empty(r, "realbase");
  fs.symlinkSync(real, path.join(r.tmp, "baselink"));
  const dir = path.join(real, "gone", "h", "workflow");
  assert.deepEqual((await r.opRemoved({ ...r.key, workflowArchive: dir })).workflowArchive, { dir, files: 1 });
  assert.equal(fs.readFileSync(path.join(dir, "ledger.md"), "utf8"), "x\n");
});

test("test_since_preserves_done_and_log_siblings_and_skips_links", async (t) => {
  const all = ["LEDGER-topic.done.md", "LEDGER-topic.log", "LEDGER-topic.md", "old-other.md"].map((n) => `.workflow/${n}`);
  const r = rig(t, "", Object.fromEntries(all.map((rel) => [rel, "old\n"])));
  for (const rel of all) fs.utimesSync(path.join(r.wt, rel), 1000, 1000);
  const res = await archiveWorkflow(r.io, r.wt, r.dest, { since: 2000, ledger: path.join(r.wt, ".workflow", "LEDGER-topic.md") });
  assert.deepEqual([...res.copied.keys()].sort(), all.slice(0, 3));
  assert.ok(res.leftOut.includes("1 files older than the session"));
});

test("test_since_skips_symlink_done_and_log_siblings", links, async (t) => {
  const r = rig(t, "", { ".workflow/LEDGER-topic.md": "# Ledger: topic\n" });
  write(r.tmp, "outside.txt", "secret\n");
  const ledger = path.join(r.wt, ".workflow", "LEDGER-topic.md");
  for (const end of [".done.md", ".log"]) fs.symlinkSync(path.join(r.tmp, "outside.txt"), ledger.replace(".md", end));
  fs.utimesSync(ledger, 1000, 1000);
  const res = await archiveWorkflow(r.io, r.wt, r.dest, { since: 2000, ledger });
  assert.deepEqual([...res.copied.keys()], [".workflow/LEDGER-topic.md"]);
  assert.deepEqual(fs.readdirSync(r.dest), ["LEDGER-topic.md"]);
});

// ------------------------------------------------------------------ test_safe_ops_workflow_case.py

/** Removed as before, or refused with nothing deleted; never copied. */
const noDamage = async (r: Rig): Promise<void> => {
  const res = await r.op(r.key);
  if (res.ok) assert.equal(fs.existsSync(r.wt), false);
  else {
    assert.ok(res.precondition && res.precondition !== "git_failed", JSON.stringify(res));
    assert.ok(fs.existsSync(path.join(r.wt, ".Workflow", "keep.md")));
  }
  r.noCopy();
};

test("test_tracked_variant_on_a_case_insensitive_disk", folded, (t) => noDamage(tracked(t, ".Workflow/keep.md")));

test("test_tracked_variant_with_case_insensitive_mock", folded, async (t) => {
  const r = tracked(t, ".Workflow/keep.md");
  assert.equal(await r.git((ctx) => workflowTracked(ctx, r.wt)), true);
  assert.equal(await r.git((ctx) => workflowArchivable(ctx, r.wt)), false);
  await noDamage(r);
});

test("test_untracked_variant_is_not_archived_and_refuses_as_before", folded, async (t) => {
  const r = rig(t, "", { ".Workflow/n.md": "n\n" });
  assert.equal(await r.git((ctx) => workflowArchivable(ctx, r.wt)), false);
  await r.opRefused("worktree_dirty", r.key);
  r.noCopy();
});

test("test_exact_untracked_name_is_archivable", async (t) => {
  const r = noted(t);
  assert.equal(await r.git((ctx) => workflowArchivable(ctx, r.wt)), true);
});

test("test_check_worktree_default_keeps_the_exemption_for_tracked_workflow", async (t) => {
  const r = rig(t, "", { ".gitignore": ".workflow/scratch/\n", ".workflow/README.md": "r\n" });
  r.commit(".gitignore", ".workflow/README.md");
  r.put(".workflow/scratch/n.md");
  assert.equal((await r.check({ verifiedMerged: true, topLevel: [".workflow"] })).target, r.wt);
});

// ------------------------------------------------------------------ test_safe_ops_workflow_race.py

const EXEMPT = { topLevel: [".workflow"], archiveWorkflow: true };
const checked = async (t: TestContext): Promise<[Rig, WorktreeCheck]> => {
  const r = noted(t);
  return [r, await r.check(EXEMPT)];
};
const archive = (r: Rig, chk: WorktreeCheck): ReturnType<typeof archiveBeforeRemove> => r.git((ctx) => archiveBeforeRemove(ctx, chk, r.dest));
const refuses = async (r: Rig, chk: WorktreeCheck): Promise<Precondition> => {
  const e = await precondition(archive(r, chk), "worktree_dirty");
  assert.ok(fs.existsSync(r.wt));
  return e;
};
const drop = (r: Rig): void => fs.rmSync(path.join(r.wt, ".workflow"), { recursive: true });

test("test_folder_made_tracked_after_the_check_refuses", async (t) => {
  const [r, chk] = await checked(t);
  git(r.wt, "add", "-f", NOTE);
  assert.match((await refuses(r, chk)).detail, /changed after the check/);
  r.noCopy();
});

test("test_case_variant_appearing_after_the_check_refuses", folded, async (t) => {
  const [r, chk] = await checked(t);
  drop(r);
  r.put(".Workflow/n.md");
  await refuses(r, chk);
  r.noCopy();
});

test("test_folder_gone_entirely_goes_on", async (t) => {
  const [r, chk] = await checked(t);
  drop(r);
  assert.equal(await archive(r, chk), null);
});

for (const [name, rel] of [["test_file_written_during_the_copy_refuses", ".workflow/late.md"], ["test_file_changed_during_the_copy_refuses", NOTE]] as const) {
  test(name, async (t) => {
    const [r, chk] = await checked(t);
    const real = r.io.fs;
    r.io = withFs(r.io, { writeFile: (p, data, opts) => {
      real.writeFile(p, data, opts);
      r.put(rel, "xxxxxx\n");
    } });
    assert.match((await refuses(r, chk)).detail, /while it was archived/);
  });
}

test("test_an_unchanged_folder_still_archives", async (t) => {
  const [r, chk] = await checked(t);
  assert.equal((await archive(r, chk))?.files, 1);
  assert.ok(chk.untracked.includes(".workflow/"));
});

test("test_reused_old_archive_folder_gets_a_fresh_mtime", async (t) => { // the last lines of the Python case ask foreman_close.py
  const [r, chk] = await checked(t);
  fs.mkdirSync(r.dest, { recursive: true });
  const old = Date.now() / 1000 - 90 * 86400;
  fs.utimesSync(r.dest, old, old);
  await archive(r, chk);
  assert.ok(fs.lstatSync(r.dest).mtimeMs > Date.now() - 3600_000);
});

// ------------------------------------------------------------------ test_safe_ops_workflow_reasons.py

/** `workflow_has_git` of the notes folder or of `rel` in it. */
const reason = (r: Rig, rel = ""): ReturnType<typeof workflowHasGit> => workflowHasGit(r.io, path.join(r.wt, ".workflow", rel));

test("test_clean_folder_has_no_reason", async (t) => assert.equal(await reason(noted(t, { ".workflow/sub/plan.md": "x\n" })), null));
test("test_nested_git_at_depth_is_nested", async (t) => assert.equal(await reason(noted(t, { ".workflow/sub/deep/.git/HEAD": "x\n" })), "nested"));
test("test_read_error_is_unreadable", async (t) => assert.equal(await reason(noted(t), "missing"), "unreadable"));
test("test_missing_root_is_unreadable_not_clean", async (t) => assert.notEqual(await reason(rig(t)), null));

/** Notes with more entries than the walk allows. */
const tooMany = (t: TestContext): Rig => {
  const r = noted(t);
  r.io = crowded(r.io, path.join(r.wt, ".workflow"));
  return r;
};
test("test_over_the_cap_is_too_large", async (t) => assert.equal(await reason(tooMany(t)), "too_large"));

const TOP = { topLevel: [".workflow"] };
test("test_nested_repository_keeps_the_nested_wording", async (t) => {
  assert.match((await noted(t, { ".workflow/sub/.git": "gitdir: x\n" }).refused("worktree_dirty", TOP)).detail, /holds a nested repository: \.workflow\//);
});

test("test_over_the_cap_says_too_large_not_nested", async (t) => {
  assert.equal((await tooMany(t).refused("worktree_dirty", TOP)).detail, "untracked .workflow/ too large to check");
});

test("test_read_error_says_could_not_be_read_not_nested", async (t) => {
  const r = noted(t);
  r.io = unreadable(r.io, path.join(r.wt, ".workflow"));
  assert.equal((await r.refused("worktree_dirty", TOP)).detail, "untracked .workflow/ could not be read");
});

// ------------------------------------------------------------------ test_safe_ops_workflow_untracked.py

test("test_untracked_workflow_passes_with_the_exemption_and_is_removed", async (t) => {
  const r = noted(t, { ".workflow/scratch/plan.md": "x\n" });
  const chk = await r.check(TOP);
  assert.deepEqual(chk.untracked, [".workflow/"]);
  assert.equal((await r.remove(chk)).get("branchDeleted"), true);
  assert.equal(fs.existsSync(r.wt), false);
});

test("test_without_the_exemption_it_still_refuses", async (t) => { await noted(t).refused("worktree_dirty"); });

for (const [name, rel] of [
  ["test_nested_repository_at_any_depth_refuses", ".workflow/sub/deep/.git/HEAD"],
  ["test_nested_git_file_refuses", ".workflow/sub/.git"],
  ["test_another_untracked_file_refuses", "notes.txt"],
] as const) {
  test(name, async (t) => { await noted(t, { [rel]: "gitdir: x\n" }).refused("worktree_dirty", TOP); });
}

test("test_over_the_walk_cap_refuses", async (t) => { await tooMany(t).refused("worktree_dirty", TOP); });
test("test_nested_workflow_folder_refuses", async (t) => { await rig(t, "", { "sub/.workflow/LEDGER.md": "x\n" }).refused("worktree_dirty", TOP); });

test("test_tracked_change_under_workflow_refuses", async (t) => {
  const r = noted(t);
  r.commit(NOTE);
  r.put(NOTE, "changed\n");
  await r.refused("worktree_dirty", TOP);
});

/** The session's folder lies in no repository. */
const plain = (t: TestContext): [Rig, string] => {
  const r = rig(t);
  return [r, empty(r, "plain")[0]];
};

test("test_absolute_path_names_the_repository", async (t) => {
  const [r, cwd] = plain(t);
  const chk = await r.check({}, cwd);
  assert.deepEqual([chk.target, chk.branch], [r.wt, "feat"]);
  assert.equal((await r.remove(chk)).get("path"), r.wt);
  assert.equal(fs.existsSync(r.wt), false);
});

test("test_relative_path_still_refuses", async (t) => {
  const [r, cwd] = plain(t);
  for (const raw of ["../wt", "wt"]) await r.refused("not_a_git_repo", {}, cwd, raw);
});

test("test_main_worktree_is_still_never_removed", async (t) => {
  const [r, cwd] = plain(t);
  await r.refused("main_worktree", {}, cwd, r.repo);
});

test("test_absolute_path_outside_any_repository_refuses", async (t) => {
  const [r, cwd] = plain(t);
  await r.refused("not_a_git_repo", {}, cwd, empty(r, "other")[0]);
});

test("test_session_inside_another_repository_keeps_its_refusal", async (t) => {
  const r = rig(t);
  const [other] = empty(r, "other");
  git(other, "init", "-q", "-b", "main");
  await r.refused("not_linked_worktree", {}, other);
});

// ------------------------------------------------------------------ test_foreman_close_archive_covers.py: ArchiveCovers

const A = ".workflow/notes/a.md";

test("test_a_note_changed_after_the_copy_blocks_when_something_was_left_out", async (t) => {
  const r = noted(t, { ".workflow/big.bin": "", [A]: "one\n" }, IGNORED);
  fs.truncateSync(path.join(r.wt, ".workflow/big.bin"), 64 * 1024 * 1024 + 1);
  const { copied } = await archiveWorkflow(r.io, r.wt, r.dest);
  r.put(A, "two!\n");
  assert.deepEqual((await r.refused("ignored_files", { verifiedMerged: true, copied })).files.sort(), [".workflow/big.bin", A]);
});

test("test_an_oserror_in_the_compare_counts_as_not_covered", async (t) => {
  const r = noted(t, { [A]: "one\n" }, IGNORED);
  const { copied } = await archiveWorkflow(r.io, r.wt, r.dest);
  const broken = withFs(r.io, { readFile: () => {
    throw Object.assign(new Error("EIO: boom"), { code: "EIO" });
  } });
  assert.equal(workflowCovered(broken, r.wt, A, copied), false);
  assert.equal(workflowCovered(r.io, r.wt, A, copied), true);
  assert.equal(workflowCovered(r.io, r.wt, A, null), false);
});

test("test_the_copied_dict_names_workspace_relative_paths", async (t) => {
  const r = noted(t, { [A]: "one\n" }, IGNORED);
  const snap = await archiveWorkflow(r.io, r.wt, r.dest);
  assert.deepEqual([[...snap.copied.keys()].sort(), snap.special], [[NOTE, A], 0]);
});

test("test_archive_before_remove_archives_and_removes_with_a_socket", posix, async (t) => {
  const r = noted(t, { ".workflow/scratch/a.md": "x\n", ".workflow/h/b": "x\n" }, IGNORED);
  const cwd = path.join(r.wt, ".workflow", "h"); // a relative name: the path of a socket has a short limit
  spawnSync(process.execPath, ["-e", "require('node:net').createServer().listen('app.sock', () => process.kill(process.pid, 'SIGKILL'))"], { cwd });
  assert.ok(fs.lstatSync(path.join(cwd, "app.sock")).isSocket());
  execFileSync("mkfifo", [path.join(cwd, "pipe")]);
  const chk = await r.check(EXEMPT);
  assert.equal((await archive(r, chk))?.files, 3);
  await r.remove(chk);
  assert.equal(fs.existsSync(r.wt), false);
  assert.equal(r.archived("scratch/a.md"), "x\n");
});
