// The twins of the worktree cases of tests/test_safe_ops.py, test_safe_ops_report_fixes.py, _hardening, _cache_litter, _mod_litter, _ignored_files, _disposable_link,
// _other_clone and _contain_refs: the same case names. A name that two classes use has its class in front. A refusal also has to leave the worktree and the branches as
// they were (`worktreeRig`). Cases that need foreman_close.py or foreman_worktree.py have no twin here.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { cleanPath, disposable } from "../safeops-archive.ts";
import { ActionError, DEFAULT_DISPOSABLE, opsConfig, Precondition } from "../safeops-core.ts";
import { ignoredInfo, ignoredText } from "../safeops-nested.ts";
import { crowded, git, initRepo, unreadable, worktreeRig, write, type WorktreeRig } from "./_safeops.ts";
import { GIT_HOUSEKEEPING_OFF } from "./_git-housekeeping.mjs";

const win = process.platform === "win32";
const links = { skip: win && "symlinks need a privilege on Windows" };
const gone = (r: WorktreeRig): void => assert.equal(fs.existsSync(r.wt), false);
/** `<tmp>/outside/keep.txt`, which every removal has to leave alone. */
const outside = (r: WorktreeRig): { dir: string; stays: () => void } => {
  write(r.tmp, "outside/keep.txt", "keep");
  return { dir: path.join(r.tmp, "outside"), stays: () => assert.equal(fs.readFileSync(path.join(r.tmp, "outside", "keep.txt"), "utf8"), "keep") };
};
const link = (r: WorktreeRig, target: string, rel: string): void => {
  fs.mkdirSync(path.dirname(path.join(r.wt, rel)), { recursive: true });
  fs.symlinkSync(target, path.join(r.wt, rel));
};
const patterns = (...worktreeDisposable: string[]): ReturnType<typeof opsConfig> => opsConfig(new Map([["worktreeDisposable", worktreeDisposable]]));
const wipe = (r: WorktreeRig): void => void git(r.wt, "clean", "-fdxq");

// ------------------------------------------------------------------ test_safe_ops.py: WorktreeRemoveTest

test("test_merged_worktree_removed_and_branch_deleted", async (t) => {
  const r = worktreeRig(t);
  r.put("node_modules/pkg/index.js"); // ignored but disposable
  const res = await r.opRemoved();
  assert.deepEqual([res.branch, res.branchDeleted], ["feat", true]);
  assert.deepEqual(r.branches(), ["main"]);
});

test("test_detached_worktree_deletes_no_branch", async (t) => {
  const r = worktreeRig(t, { detach: true });
  assert.equal((await r.opRemoved()).branch, null);
  assert.deepEqual(r.branches(), ["main"]);
});

test("test_main_worktree_refused", async (t) => {
  const r = worktreeRig(t);
  await r.opRefused("main_worktree", { args: { path: r.repo } });
});

test("test_not_a_worktree", async (t) => {
  const r = worktreeRig(t);
  fs.mkdirSync(path.join(r.repo, "plain"));
  await r.opRefused("not_linked_worktree", { args: { path: "plain" } });
});

test("test_untracked_file_blocks", async (t) => {
  const r = worktreeRig(t);
  r.put("new.txt");
  await r.opRefused("worktree_dirty");
});

test("test_ignored_non_disposable_file_blocks", async (t) => {
  const r = worktreeRig(t);
  r.put("results.log", "only copy");
  await r.opRefused("ignored_files");
  await r.opRemoved({ config: { worktreeDisposable: ["*.log"] } });
});

/** A worktree with a commit that is not in `main`. */
const ahead = (t: TestContext): WorktreeRig => {
  const r = worktreeRig(t);
  r.put("f.txt");
  r.commit("f.txt");
  return r;
};
/** The same with a remote, `<tmp>/remote.git`. */
const withRemote = (t: TestContext): WorktreeRig => {
  const r = ahead(t);
  const remote = path.join(r.tmp, "remote.git");
  git(r.repo, "init", "-q", "--bare", remote);
  git(r.repo, "remote", "add", "origin", remote);
  return r;
};

test("test_unmerged_head_blocks", async (t) => { await ahead(t).opRefused("not_merged"); });

test("test_head_in_pushed_upstream_passes", async (t) => {
  const r = withRemote(t);
  git(r.wt, "push", "-q", "-u", "origin", "feat");
  assert.equal((await r.opRemoved()).branchDeleted, true);
});

test("test_stash_referencing_branch_blocks", async (t) => {
  const r = worktreeRig(t);
  r.put("tracked.txt", "changed\n");
  git(r.wt, "stash", "push", "-q", "-m", "pf-safeops-test");
  await r.opRefused("stash_references_branch");
});

test("test_unknown_base_branch", async (t) => { await worktreeRig(t).opRefused("base_branch_unknown", { config: { baseBranch: "no-such-branch" } }); });

test("test_the_other_ops_still_need_git", async (t) => {
  const r = worktreeRig(t);
  const plain = path.join(r.tmp, "plain");
  fs.mkdirSync(plain);
  await r.opRefused("not_a_git_repo", { cwd: plain, args: { path: "x" } });
});

// ------------------------------------------------------------------ test_safe_ops_hardening.py: PlantedProgramTest

test("test_worktree_remove_runs_no_planted_fsmonitor_or_hook", { skip: win && "the planted programs are POSIX shell scripts" }, async (t) => {
  // Inherited command-scope settings can disable the control's fsmonitor before it runs.
  const inherited = Object.entries(process.env).filter(([key]) => /^GIT_CONFIG_(?:COUNT|(?:KEY|VALUE)_\d+)$/.test(key));
  for (const [key] of inherited) delete process.env[key];
  const fixture = Object.fromEntries(GIT_HOUSEKEEPING_OFF.flatMap(([key, value], i) => [
    [`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value],
  ]));
  fixture.GIT_CONFIG_COUNT = String(GIT_HOUSEKEEPING_OFF.length);
  Object.assign(process.env, fixture);
  t.after(() => {
    for (const key of Object.keys(fixture)) delete process.env[key];
    for (const [key, value] of inherited) if (value !== undefined) process.env[key] = value;
  });
  const r = worktreeRig(t);
  const marker = path.join(r.tmp, "ran.txt");
  const script = `#!/bin/sh\necho ran >> '${marker}'\n`;
  const plant = (at: string): string => {
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, script, { mode: 0o700 });
    return at;
  };
  git(r.repo, "config", "core.fsmonitor", plant(path.join(r.tmp, "planted.sh")));
  plant(path.join(r.repo, ".git", "hooks", "reference-transaction"));
  for (const control of [() => git(r.wt, "status", "--porcelain"), () => git(r.repo, "-c", "core.fsmonitor=false", "branch", "control")]) {
    control();
    assert.ok(fs.existsSync(marker), "control: plain git runs the planted program");
    fs.rmSync(marker);
  }
  assert.equal((await r.opRemoved()).branchDeleted, true);
  assert.equal(fs.existsSync(marker), false, "the port ran a planted program");
});

// ------------------------------------------------------------------ test_safe_ops_report_fixes.py: VerifiedMergedTest

/** A worktree whose branch was squash-merged (its tip is not in main), and the tip. */
const squashed = (t: TestContext): [WorktreeRig, string] => {
  const r = ahead(t);
  write(r.repo, "f.txt", "x\n");
  git(r.repo, "add", "f.txt");
  git(r.repo, "commit", "-q", "-m", "squash");
  return [r, git(r.wt, "rev-parse", "HEAD").trim()];
};

test("test_fact_removes_a_squash_merged_branch", async (t) => {
  const [r, head] = squashed(t);
  await r.opRefused("not_merged");
  const res = await r.opRemoved({ verifiedMerged: head, verifiedBranch: "feat" });
  assert.deepEqual([res.branch, res.branchDeleted], ["feat", true]);
  assert.deepEqual(r.branches(), ["main"]);
});

test("test_stale_sha_is_refused", async (t) => {
  const [r, head] = squashed(t);
  const other = git(r.repo, "rev-parse", "HEAD").trim();
  assert.notEqual(other, head);
  await r.opRefused("verified_merged_stale", { verifiedMerged: other, verifiedBranch: "feat" });
});

test("test_moved_head_is_refused", async (t) => {
  const [r, head] = squashed(t);
  r.put("g.txt");
  r.commit("g.txt");
  await r.opRefused("verified_merged_stale", { verifiedMerged: head, verifiedBranch: "feat" });
});

test("VerifiedMergedTest: test_key_in_args_is_ignored", async (t) => {
  const [r, head] = squashed(t);
  await r.opRefused("not_merged", { args: { path: r.wt, verifiedMerged: head, verifiedBranch: "feat" } });
});

test("test_default_branch_is_refused", async (t) => {
  const [r, head] = squashed(t);
  await r.opRefused("default_branch", { config: { baseBranch: "feat" }, verifiedMerged: head, verifiedBranch: "feat" });
});

test("test_fact_without_verified_branch_is_refused", async (t) => {
  const [r, head] = squashed(t);
  await r.opRefused("bad_request", { verifiedMerged: head });
});

test("test_other_verified_branch_is_refused", async (t) => {
  const [r, head] = squashed(t);
  await r.opRefused("branch_mismatch", { verifiedMerged: head, verifiedBranch: "other" });
});

test("test_unmerged_without_the_key_stays_refused", async (t) => { await squashed(t)[0].opRefused("not_merged"); });

// ------------------------------------------------------------------ test_safe_ops_report_fixes.py: DisposableUntrackedTest

test("test_untracked_disposable_folder_is_removed", async (t) => {
  const r = worktreeRig(t);
  r.put("build/out.js");
  r.put("dist/a/b.js");
  await r.opRemoved();
});

test("test_another_untracked_file_still_refuses", async (t) => {
  const r = worktreeRig(t);
  r.put("build/out.js");
  r.put("notes.txt");
  await r.opRefused("worktree_dirty");
});

test("test_tracked_change_still_refuses", async (t) => {
  const r = worktreeRig(t);
  r.put("build/out.js");
  r.put("tracked.txt", "changed\n");
  await r.opRefused("worktree_dirty");
});

for (const [name, at, file] of [
  ["test_symlink_inside_a_matched_folder_is_not_followed", "build/link", ""],
  ["test_matched_symlink_is_unlinked_not_followed", ".DS_Store", "keep.txt"],
  ["test_node_modules_bin_link_to_an_outside_folder_is_not_followed", "node_modules/.bin", ""],
] as const) {
  test(name, links, async (t) => {
    const r = worktreeRig(t);
    const out = outside(r);
    if (at.startsWith("build/")) r.put("build/out.js");
    link(r, path.join(out.dir, file), at);
    await r.opRemoved();
    out.stays();
  });
}

test("test_delete_refuses_a_path_resolving_outside", links, async (t) => {
  const r = worktreeRig(t);
  const out = outside(r);
  write(out.dir, "build/x.js", "keep");
  link(r, out.dir, "sub");
  const chk = { target: r.wt, mainDir: r.repo, branch: "feat", head: "", untracked: ["sub/build/"], withGit: [], workflowExempt: false };
  await assert.rejects(r.remove(chk), (e) => e instanceof ActionError && e.name === "untracked_outside");
  assert.ok(fs.existsSync(path.join(out.dir, "build", "x.js")));
  assert.ok(fs.existsSync(r.wt));
});

test("test_matched_folder_with_a_nested_repository_refuses", async (t) => {
  const r = worktreeRig(t);
  r.put("build/out.js");
  git(path.join(r.wt, "build"), "init", "-q");
  await r.opRefused("worktree_dirty");
});

// ------------------------------------------------------------------ test_safe_ops_contain_refs.py: ContainRefsTest

/** `origin/round` holds the commit of the worktree, `origin/other` does not; the worktree's branch follows neither. */
const pushed = (t: TestContext): WorktreeRig => {
  const r = withRemote(t);
  for (const ref of ["feat:round", "main:other"]) git(r.wt, "push", "-q", "origin", ref);
  git(r.repo, "fetch", "-q", "origin");
  return r;
};
const ROUND = "refs/remotes/origin/round";

test("test_not_contained_without_the_refs", async (t) => { await pushed(t).opRefused("not_merged"); });
test("test_a_remote_ref_that_holds_head_is_accepted", async (t) => { await pushed(t).opRemoved({ containRefs: [ROUND] }); });
test("test_a_remote_ref_without_head_still_refuses", async (t) => { await pushed(t).opRefused("not_merged", { containRefs: ["refs/remotes/origin/other"] }); });
test("test_a_missing_ref_is_ignored", async (t) => { await pushed(t).opRefused("not_merged", { containRefs: ["refs/remotes/origin/gone"] }); });
test("test_a_later_ref_is_used_after_an_ignored_one", async (t) => { await pushed(t).opRemoved({ containRefs: ["refs/remotes/origin/gone", "refs/heads/feat", ROUND] }); });
test("test_bad_shape_is_a_bad_request", async (t) => { await pushed(t).opRefused("bad_request", { containRefs: ROUND }); });

test("test_a_ref_outside_refs_remotes_is_ignored", async (t) => {
  const r = pushed(t);
  for (const ref of ["refs/heads/feat", "feat", "HEAD", "refs/tags/x", "--all"]) await r.opRefused("not_merged", { containRefs: [ref] });
});

test("test_revision_forms_of_a_ref_are_ignored", async (t) => {
  const r = pushed(t);
  git(r.wt, "push", "-q", "-f", "origin", "main:round"); // the remote no longer holds the commit
  git(r.repo, "fetch", "-q", "origin");
  for (const form of ["@{1}", "^0", "~0"]) await r.opRefused("not_merged", { containRefs: [ROUND + form] });
});

test("test_a_detached_worktree_is_not_accepted_by_a_contain_ref", async (t) => {
  const r = pushed(t);
  git(r.wt, "checkout", "-q", "--detach");
  await r.opRefused("not_merged", { containRefs: [ROUND] });
});

// ------------------------------------------------------------------ test_safe_ops_disposable_link.py: DisposableLinkTest

/** Links `at` to a folder outside the worktree; `ignore` is committed in the worktree. */
const linked = (t: TestContext, at: string, ignore?: string): [WorktreeRig, ReturnType<typeof outside>] => {
  const r = worktreeRig(t, { ignore: "" });
  if (ignore !== undefined) {
    r.put(".gitignore", ignore);
    r.commit(".gitignore");
  }
  const out = outside(r);
  link(r, out.dir, at);
  return [r, out];
};
for (const [name, at, ignore] of [
  ["test_untracked_link_is_removed_and_target_kept", "node_modules", undefined],
  ["test_untracked_nested_link_is_removed", "pkg/node_modules", undefined],
  ["test_ignored_link_is_removed_and_target_kept", "node_modules", "node_modules\n"],
  ["test_ignored_nested_link_is_removed", "pkg/node_modules", "node_modules\n"],
  ["test_dir_only_ignore_pattern_leaves_an_untracked_link_still_removed", "node_modules", "/node_modules/\n"],
] as const) {
  test(name, links, async (t) => {
    const [r, out] = linked(t, at, ignore);
    if (at.startsWith("pkg/") && ignore === undefined) {
      r.put("pkg/a.txt");
      r.commit("pkg/a.txt");
    }
    const chk = await r.check({ verifiedMerged: true });
    if (at === "node_modules") assert.ok(chk.untracked.includes(at));
    await r.remove(chk);
    gone(r);
    out.stays();
  });
}

test("test_link_with_another_name_is_refused", links, async (t) => { await linked(t, "other")[0].refused("worktree_dirty", { verifiedMerged: true }); });
test("test_ignored_link_with_another_name_is_refused", links, async (t) => { await linked(t, "other", "other\n")[0].refused("ignored_files", { verifiedMerged: true }); });

test("test_regular_file_named_like_the_folder_is_refused", async (t) => {
  const r = worktreeRig(t, { ignore: "" });
  r.put("node_modules");
  await r.refused("worktree_dirty", { verifiedMerged: true });
});

test("test_junction_is_removed_and_target_kept", { skip: !win && "junctions exist on Windows only" }, async (t) => {
  const r = worktreeRig(t, { ignore: "" });
  const out = outside(r);
  execFileSync("cmd", ["/c", "mklink", "/J", path.join(r.wt, "node_modules"), out.dir], { stdio: "pipe" });
  await r.remove(await r.check({ verifiedMerged: true }));
  gone(r);
  out.stays();
});

// ------------------------------------------------------------------ test_safe_ops_other_clone.py: OtherCloneTest

/** The rig is clone B; `a` is another clone with the same origin. */
const clones = (t: TestContext, origin = "https://example.invalid/project.git"): [WorktreeRig, string] => {
  const r = worktreeRig(t);
  const a = path.join(r.tmp, "clone-a");
  fs.mkdirSync(a);
  initRepo(a);
  git(a, "remote", "add", "origin", "https://example.invalid/project.git");
  git(r.repo, "remote", "add", "origin", origin);
  return [r, a];
};

test("test_a_linked_worktree_of_clone_b_is_removed_from_a_session_in_clone_a", async (t) => {
  const [r, a] = clones(t);
  const chk = await r.check({}, a);
  assert.deepEqual([chk.branch, chk.mainDir], ["feat", r.repo]);
  await r.remove(chk);
  gone(r);
});

test("test_the_main_worktree_of_clone_b_is_still_refused", async (t) => {
  const [r, a] = clones(t);
  await r.refused("main_worktree", {}, a, r.repo);
});

test("test_a_path_that_is_no_linked_worktree_is_still_refused", async (t) => {
  const [r, a] = clones(t);
  const [plain, sub] = [path.join(r.tmp, "plain"), path.join(r.repo, "sub")];
  for (const dir of [plain, sub]) fs.mkdirSync(dir);
  for (const p of [plain, sub, path.join(r.tmp, "missing")]) await r.refused("not_linked_worktree", {}, a, p);
});

test("test_an_unrelated_repository_keeps_its_refusal", async (t) => {
  const [r, a] = clones(t, "https://example.invalid/other.git");
  await r.refused("not_linked_worktree", {}, a);
});

// ------------------------------------------------------------------ test_safe_ops_cache_litter.py

/** Each listed cache with an ignored path of it: a file inside the folder, or the file itself. */
const SAMPLES: Record<string, string> = {
  ".pytest_cache/": ".pytest_cache/v/cache/lastfailed", ".mypy_cache/": ".mypy_cache/3.12/meta.json", ".ruff_cache/": ".ruff_cache/0.5/x", ".tox/": ".tox/py312/log/x.log",
  ".nox/": ".nox/s/bin/python", ".coverage": ".coverage", ".coverage.*": ".coverage.host.123", "htmlcov/": "htmlcov/index.html", "*.egg-info/": "pkg.egg-info/PKG-INFO",
  "*.tsbuildinfo": "tsconfig.tsbuildinfo", ".eslintcache": ".eslintcache", ".nyc_output/": ".nyc_output/out.json", ".next/": ".next/cache/x", ".nuxt/": ".nuxt/dist/x",
  ".svelte-kit/": ".svelte-kit/output/x", ".turbo/": ".turbo/log.txt", ".parcel-cache/": ".parcel-cache/data.mdb", ".parity-cover/": ".parity-cover/123-1.json",
};
const CACHES = Object.keys(SAMPLES);
const is = (path: string, want: boolean, list: readonly string[] = DEFAULT_DISPOSABLE): void => assert.equal(disposable(path, list), want, path);
/** Every untracked path of the worktree is ignored. */
const allIgnored = (t: TestContext): WorktreeRig => worktreeRig(t, { ignore: "*\n!tracked.txt\n!.gitignore\n" });
/** The check has to refuse and to name exactly `files`. */
const names = async (r: WorktreeRig, ...files: string[]): Promise<Precondition> => {
  const e = await r.refused("ignored_files");
  assert.deepEqual(e.files, files);
  assert.ok(ignoredText(e).includes(files[0]!));
  return e;
};

test("test_list_equals_the_config_defaults", () => {
  const defaults = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "..", "..", "config", "foreman.defaults.json"), "utf8"));
  assert.deepEqual(defaults.safety.ops.worktreeDisposable, DEFAULT_DISPOSABLE);
});

test("test_defaults_end_with_the_agreed_caches_in_order", () => {
  assert.deepEqual(DEFAULT_DISPOSABLE.slice(-CACHES.length), CACHES);
  assert.equal(DEFAULT_DISPOSABLE.length, 11 + CACHES.length);
});

test("test_glob_stays_inside_one_component", () => {
  is("src/app.tsbuildinfo", true);
  is("src/app.tsbuildinfo.md", false);
  is(".coveragerc", false);
  is(".coverage.host.123", true);
  is("x.egg-info.bak/a", false);
});

test("test_directory_pattern_does_not_match_a_file", () => is(".pytest_cache", false));

test("test_inner_slash_entry_without_trailing_slash_is_file_only", () => {
  for (const p of ["a/b/x", "a/b/", "x/a/b"]) is(p, false, ["a/b"]);
  is("a/b", true, ["a/b"]);
});

test("test_inner_slash_folder_entry_covers_everything_inside", () => {
  is("a/b/x", true, ["a/b/"]);
  is(".pi/tasks/abc/x.output", true);
  is(".pi/tasks", false);
});

test("test_each_listed_cache_is_cleaned", async (t) => {
  const r = allIgnored(t);
  for (const rel of Object.values(SAMPLES).flatMap((s) => [s, `pkg/sub/${s}`])) {
    r.put(rel);
    assert.equal((await r.check()).branch, "feat", rel);
    wipe(r);
  }
});

test("test_all_caches_together_are_cleaned", async (t) => {
  const r = allIgnored(t);
  for (const rel of Object.values(SAMPLES)) r.put(rel);
  await r.check();
});

test("test_unlisted_file_is_refused_and_named_among_caches", async (t) => {
  const r = allIgnored(t);
  for (const rel of [...Object.values(SAMPLES), ".env.local"]) r.put(rel);
  assert.equal(ignoredText(await names(r, ".env.local")), "ignored_files (.env.local)");
});

/** Each path alone in the worktree has to be refused and named. */
const eachNamed = async (t: TestContext, ...rels: string[]): Promise<void> => {
  const r = allIgnored(t);
  for (const rel of rels) {
    r.put(rel);
    await names(r, rel);
    wipe(r);
  }
};
test("test_near_misses_are_refused_and_named", (t) => eachNamed(t, ".coveragerc", "notes.tsbuildinfo.md", "x.egg-info.bak/a.txt", ".pytest_cache"));
test("test_folder_named_like_a_file_entry_is_refused_and_names_the_file", (t) => eachNamed(t, ".coverage.d/notes.md", "a.tsbuildinfo/work.txt", ".DS_Store/notes.md", ".eslintcache/x.json"));

test("test_symlink_named_like_a_cache_folder_is_removed_not_followed", links, async (t) => {
  const r = allIgnored(t);
  const out = outside(r);
  link(r, out.dir, ".pytest_cache");
  await r.remove(await r.check());
  gone(r);
  out.stays();
});

test("test_unit_level", () => {
  for (const p of ["sub/.DS_Store", "src/app.tsbuildinfo"]) is(p, true);
  for (const p of [".DS_Store/notes.md", ".DS_Store/", "a.tsbuildinfo/work.txt", ".coverage.d/"]) is(p, false);
});

test("test_user_entry_without_slash_does_not_cover_a_folder", async (t) => {
  const r = allIgnored(t);
  r.put("node_modules/pkg/index.js");
  r.cfg = patterns("node_modules");
  await names(r, "node_modules/pkg/index.js");
  r.cfg = patterns("node_modules/");
  assert.equal((await r.check()).branch, "feat");
});

// ------------------------------------------------------------------ test_safe_ops_mod_litter.py

const MOD = "integrations/herdr-app/x/";

test("test_file_entry_matches_a_file_at_any_depth", () => ["gpui-kit.d.ts", `${MOD}gpui-kit.d.ts`].forEach((p) => is(p, true)));
test("test_folder_of_that_name_is_not_matched", () => ["gpui-kit.d.ts/", `${MOD}gpui-kit.d.ts/`, `${MOD}gpui-kit.d.ts/index.d.ts`].forEach((p) => is(p, false)));
test("test_jsconfig_is_not_in_the_defaults", () => ["jsconfig.json", `${MOD}jsconfig.json`].forEach((p) => is(p, false)));

test("test_gpui_kit_file_at_any_depth_is_cleaned", async (t) => {
  const r = allIgnored(t);
  for (const rel of [`${MOD}gpui-kit.d.ts`, "gpui-kit.d.ts"]) {
    r.put(rel);
    assert.equal((await r.check()).branch, "feat", rel);
    wipe(r);
  }
});

test("test_folder_named_gpui_kit_is_refused_and_names_the_file", (t) => eachNamed(t, `${MOD}gpui-kit.d.ts/index.d.ts`));

test("test_jsconfig_still_offends_and_is_named", async (t) => {
  const r = allIgnored(t);
  r.put(`${MOD}gpui-kit.d.ts`);
  r.put(`${MOD}jsconfig.json`);
  assert.equal(ignoredText(await names(r, `${MOD}jsconfig.json`)), `ignored_files (${MOD}jsconfig.json)`);
});

// ------------------------------------------------------------------ test_safe_ops_ignored_files.py

test("test_inner_slash_pattern_is_anchored_at_the_top_level", () => {
  for (const p of [".pi/tasks/", ".pi/tasks/abc/x.output"]) is(p, true);
  for (const p of ["x/.pi/tasks/", "x/.pi/tasks/a.output", ".pi/tasks", ".pi/", ".pi/settings.json", ".pi/tasksx/a"]) is(p, false);
});

test("test_plain_patterns_keep_their_meaning", () => {
  for (const p of ["a/node_modules/b", "sub/.DS_Store", "Thumbs.db"]) is(p, true);
  is("a/b.pyc", false);
});

test("test_defaults_carry_the_new_entries", () => [".pi/tasks/", ".DS_Store", "Thumbs.db"].forEach((p) => assert.ok(DEFAULT_DISPOSABLE.includes(p), p)));

test("test_clean_path", () => {
  assert.equal(cleanPath("a\x1b[31m‮b\nc\x9d"), "a?[31m?b?c?");
  assert.equal(cleanPath("a".repeat(500)).length, 120);
});

const someIgnored = (t: TestContext, ...rels: string[]): WorktreeRig => {
  const r = worktreeRig(t, { ignore: ".pi/\n.workflow/\njunk/\npkg/\n*.env\n*.pyc\n.DS_Store\nx/\n" });
  for (const rel of rels) r.put(rel);
  return r;
};
const TASK = ".pi/tasks/t1/x.output";

test("test_task_logs_are_disposable", async (t) => assert.equal((await someIgnored(t, TASK).check()).branch, "feat"));

test("test_other_ignored_file_is_refused_and_named", async (t) => {
  const e = await names(someIgnored(t, TASK, "a.env"), "a.env");
  assert.equal(e.total, 1);
  assert.match(e.detail, /a\.env/);
});

test("test_pi_dir_with_tasks_and_another_file_names_only_the_other", async (t) => { await names(someIgnored(t, TASK, ".pi/settings.json"), ".pi/settings.json"); });

test("test_pi_dir_with_only_tasks_and_empty_dirs_passes", async (t) => {
  const r = someIgnored(t, TASK);
  fs.mkdirSync(path.join(r.wt, ".pi", "empty"));
  await r.check();
});

test("test_nested_pi_tasks_is_refused", async (t) => { await names(someIgnored(t, `x/${TASK}`), `x/${TASK}`); });

test("test_symlinked_pi_tasks_is_removed_and_not_followed", links, async (t) => {
  const r = someIgnored(t);
  const out = outside(r);
  link(r, out.dir, ".pi/tasks");
  await r.remove(await r.check());
  gone(r);
  out.stays();
});

test("test_symlink_inside_a_walked_folder_is_a_leaf", links, async (t) => {
  const r = someIgnored(t);
  link(r, outside(r).dir, "junk/link");
  await names(r, "junk/link");
});

test("test_os_litter_and_pycache_only_folder_are_cleaned", async (t) => { await someIgnored(t, ".DS_Store", "pkg/__pycache__/m.cpython-313.pyc", "pkg/sub/.DS_Store").check(); });
test("test_pyc_outside_pycache_is_refused", async (t) => { await names(someIgnored(t, "pkg/m.pyc"), "pkg/m.pyc"); });

test("test_control_characters_are_cleaned", { skip: win && "control characters are not valid in Windows file names" }, async (t) => {
  assert.ok(!(await names(someIgnored(t, "a\x1b[31mb‮.env"), "a?[31mb?.env")).detail.includes("\x1b"));
});

test("test_more_than_three_files_give_a_count", async (t) => {
  const all = [0, 1, 2, 3, 4].map((n) => `${n}.env`);
  const e = await names(someIgnored(t, ...all), ...all);
  assert.equal(e.total, 5);
  assert.equal(ignoredText(e), "ignored_files (0.env, 1.env, 2.env, +2 more)");
  assert.deepEqual(ignoredInfo(e), [["files", all.slice(0, 3)], ["filesMore", 2n]]);
});

test("test_walk_over_the_cap_names_the_folder", async (t) => {
  const r = someIgnored(t, "junk/f.pyc");
  r.io = crowded(r.io, path.join(r.wt, "junk"));
  await names(r, "junk/");
});

test("test_unreadable_folder_names_the_folder", async (t) => {
  const r = someIgnored(t, "junk/f.pyc");
  r.io = unreadable(r.io, path.join(r.wt, "junk"));
  await names(r, "junk/");
});

test("test_top_level_exemption_still_applies_inside_a_walk", async (t) => {
  const r = someIgnored(t, ".workflow/LEDGER.md");
  await r.refused("ignored_files");
  await r.check({ topLevel: [".workflow"] });
});

test("test_user_list_replaces_the_defaults", async (t) => {
  const r = someIgnored(t, TASK);
  r.cfg = patterns("node_modules/");
  await names(r, TASK);
});

test("test_clean_path_and_text_line_encode_strictly", () => {
  const name = cleanPath("a\udcff.env");
  assert.equal(name, "a?.env");
  assert.equal(ignoredText(new Precondition("ignored_files", `x: ${name}`, [name], 1)), "ignored_files (a?.env)");
});
