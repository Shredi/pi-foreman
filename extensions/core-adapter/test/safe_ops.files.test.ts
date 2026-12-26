// The twins of the move and copy cases of tests/test_safe_ops.py, test_safe_ops_child_dst.py, test_safe_ops_handoff_src.py and test_safe_ops_hardening.py: the same case
// names, through the port's `main` with the `io` of a real run. (test_safe_ops_report_fixes.py has worktree cases only.)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { boardIo } from "../board.ts";
import { main } from "../safe-ops.ts";
import { defaultSpawner, type SpawnOptions, type Spawner } from "../spawn.ts";
import { git, initRepo, write } from "./_safeops.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";
const foldsCase = win || process.platform === "darwin";
const links = { skip: win && "symlinks need a privilege on Windows" };

type Answer = Record<string, any>;
interface Request { cwd?: string; config?: object; env?: Record<string, string>; spawner?: Spawner; [key: string]: unknown }
interface Rig {
  tmp: string;
  repo: string;
  /** `src` and `dst` are the args; the rest of `more` goes to the top level of the request. */
  op: (op: string, src: string, dst: string, more?: Request) => Promise<Answer>;
  has: (...parts: string[]) => boolean;
  text: (...parts: string[]) => string;
}
/** No global git config, as in the Python cases: that of a CI machine can switch git's own checks off (`safe.directory = *`). */
const noConfig = (tmp: string): Record<string, string> => ({ GIT_CONFIG_GLOBAL: path.join(tmp, ".no-such-config"), GIT_CONFIG_NOSYSTEM: "1" });
function rig(t: TestContext): Rig {
  const tmp = fs.realpathSync.native(mkTestTmp("pf-safeops-files-"));
  t.after(() => rmTestTmp(tmp));
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  initRepo(repo);
  return {
    tmp, repo,
    op: async (op, src, dst, { env, spawner, args, ...more } = {}) => {
      const stdin = JSON.stringify({ op, args: { src, dst, ...(args as object | undefined) }, cwd: repo, config: {}, ...more });
      const out = await main([], boardIo({ stdin, cwd: tmp, ...(spawner ? { spawner } : {}), env: { ...process.env, ...noConfig(tmp), ...env } }));
      assert.deepEqual([out.exit, out.stderr], [0, ""]);
      return JSON.parse(out.stdout);
    },
    has: (...parts) => fs.existsSync(path.join(tmp, ...parts)),
    text: (...parts) => fs.readFileSync(path.join(tmp, ...parts), "utf8"),
  };
}
function failed(res: Answer, name: string): void {
  assert.deepEqual([res.ok, res.precondition], [false, name], JSON.stringify(res));
  assert.ok(res.message.startsWith(`precondition failed: ${name}`));
}

// ------------------------------------------------------------------ test_safe_ops.py: MoveTest

test("test_untracked_file_moves_with_link_and_unlink", async (t) => {
  const r = rig(t);
  write(r.repo, "a.txt", "x");
  assert.equal((await r.op("move", "a.txt", "b.txt")).action, "rename_file");
  assert.equal(r.has("repo", "a.txt"), false);
  assert.equal(r.text("repo", "b.txt"), "x");
});

test("test_tracked_file_uses_git_mv", async (t) => {
  const r = rig(t);
  assert.equal((await r.op("move", "tracked.txt", "moved.txt")).action, "git_mv");
  assert.match(git(r.repo, "status", "--porcelain"), /R {2}tracked\.txt -> moved\.txt/);
});

test("test_untracked_directory_renames", async (t) => {
  const r = rig(t);
  write(r.repo, "d/x.txt", "x");
  assert.equal((await r.op("move", "d", "e")).action, "rename_dir");
  assert.equal(r.text("repo", "e", "x.txt"), "x");
});

test("MoveTest: test_dst_exists", async (t) => {
  const r = rig(t);
  write(r.repo, "a.txt", "x");
  write(r.repo, "b.txt", "keep");
  failed(await r.op("move", "a.txt", "b.txt"), "dst_exists");
  assert.equal(r.text("repo", "b.txt"), "keep");
  assert.ok(r.has("repo", "a.txt"));
});

test("test_dirty_tracked_src", async (t) => {
  const r = rig(t);
  write(r.repo, "tracked.txt", "changed\n");
  failed(await r.op("move", "tracked.txt", "moved.txt"), "src_dirty");
  assert.ok(r.has("repo", "tracked.txt"));
});

test("test_dotdot_traversal", async (t) => {
  const r = rig(t);
  write(r.repo, "a.txt", "x");
  failed(await r.op("move", "a.txt", "../outside.txt"), "outside_workspace");
  assert.equal(r.has("outside.txt"), false);
  write(r.tmp, "other.txt", "o");
  failed(await r.op("move", "../repo/../other.txt", "b.txt"), "outside_workspace");
  assert.ok(r.has("other.txt"));
});

test("test_git_dir_target", async (t) => {
  const r = rig(t);
  write(r.repo, "a.txt", "x");
  failed(await r.op("move", "a.txt", ".git/a.txt"), "inside_git_dir");
  failed(await r.op("move", ".git/HEAD", "head.txt"), "inside_git_dir");
  if (foldsCase) failed(await r.op("move", "a.txt", win ? ".GIT\\a.txt" : ".GIT/a.txt"), "inside_git_dir");
});

test("test_src_missing", async (t) => failed(await rig(t).op("move", "nope.txt", "b.txt"), "src_missing"));

test("test_symlink_escape", links, async (t) => {
  const r = rig(t);
  write(r.tmp, "outside/secret.txt", "s");
  fs.symlinkSync(path.join(r.tmp, "outside", "secret.txt"), path.join(r.repo, "link.txt"));
  fs.symlinkSync(path.join(r.tmp, "outside"), path.join(r.repo, "out"));
  failed(await r.op("move", "link.txt", "b.txt"), "outside_workspace");
  write(r.repo, "a.txt", "x");
  failed(await r.op("move", "a.txt", "out/a.txt"), "outside_workspace");
  assert.equal(r.has("outside", "a.txt"), false);
});

test("test_cli_round_trip", async (t) => {
  const r = rig(t);
  write(r.repo, "a.txt", "x");
  const res = await r.op("move", "a.txt", "a.txt");
  assert.deepEqual([res.ok, res.precondition], [false, "dst_exists"]);
});

// ------------------------------------------------------------------ test_safe_ops.py: CopyTest

test("test_file_copy_keeps_metadata", async (t) => {
  const r = rig(t);
  write(r.repo, "a.txt", "data");
  fs.utimesSync(path.join(r.repo, "a.txt"), 1_000_000_000, 1_000_000_000);
  const res = await r.op("copy", "a.txt", "b.txt");
  assert.deepEqual([res.action, res.bytes], ["copy_file", 4]);
  assert.equal(Math.trunc(fs.statSync(path.join(r.repo, "b.txt")).mtimeMs / 1000), 1_000_000_000);
});

test("test_directory_copy", async (t) => {
  const r = rig(t);
  write(r.repo, "d/x.txt", "x");
  write(r.repo, "d/sub/y.txt", "y");
  const res = await r.op("copy", "d", "e");
  assert.deepEqual([res.action, res.files], ["copy_dir", 2]);
  assert.equal(r.text("repo", "e", "sub", "y.txt"), "y");
  assert.ok(r.has("repo", "d", "x.txt"));
});

test("CopyTest: test_dst_exists", async (t) => {
  const r = rig(t);
  write(r.repo, "a.txt", "x");
  write(r.repo, "b.txt", "keep");
  failed(await r.op("copy", "a.txt", "b.txt"), "dst_exists");
  assert.equal(r.text("repo", "b.txt"), "keep");
});

test("test_size_cap", async (t) => {
  const r = rig(t);
  write(r.repo, "d/x.txt", "x".repeat(10));
  write(r.repo, "d/y.txt", "y".repeat(10));
  failed(await r.op("copy", "d", "e", { config: { copyMaxBytes: 15 } }), "size_cap");
  assert.equal(r.has("repo", "e"), false);
  failed(await r.op("copy", "d/x.txt", "z.txt", { config: { copyMaxBytes: 5 } }), "size_cap");
});

test("test_dotdot_and_git_dir", async (t) => {
  const r = rig(t);
  write(r.repo, "a.txt", "x");
  failed(await r.op("copy", "a.txt", "../b.txt"), "outside_workspace");
  failed(await r.op("copy", "a.txt", ".git/b.txt"), "inside_git_dir");
});

test("test_symlink_inside_directory", links, async (t) => {
  const r = rig(t);
  write(r.repo, "d/x.txt", "x");
  fs.symlinkSync(path.join(r.repo, "tracked.txt"), path.join(r.repo, "d", "l.txt"));
  failed(await r.op("copy", "d", "e"), "src_symlink");
  assert.equal(r.has("repo", "e"), false);
});

test("on Windows a junction is a link: moved as such, never copied or followed", { skip: !win && "Windows" }, async (t) => {
  const r = rig(t);
  write(r.repo, "real/x.txt", "x");
  write(r.repo, "d/a.txt", "a");
  for (const at of ["j", "d/j"]) fs.symlinkSync(path.join(r.repo, "real"), path.join(r.repo, at), "junction");
  failed(await r.op("copy", "j", "k"), "src_symlink");
  failed(await r.op("copy", "d", "e"), "src_symlink");
  assert.equal(r.has("repo", "e"), false);
  assert.equal((await r.op("move", "j", "k")).action, "rename_link");
  assert.ok(fs.lstatSync(path.join(r.repo, "k")).isSymbolicLink());
  assert.equal(r.text("repo", "real", "x.txt"), "x");
});

// ------------------------------------------------------------------ test_safe_ops.py: NonGitWorkspaceTest

test("test_move_and_copy_work_inside_the_folder", async (t) => {
  const r = rig(t);
  write(r.tmp, "plain/a.txt", "x");
  write(r.tmp, "plain/d/y.txt", "y");
  const cwd = path.join(r.tmp, "plain");
  assert.equal((await r.op("move", "a.txt", "b.txt", { cwd })).action, "rename_file");
  assert.equal(r.has("plain", "a.txt"), false);
  assert.equal(r.text("plain", "b.txt"), "x");
  assert.equal((await r.op("copy", "d", "d2", { cwd })).action, "copy_dir");
  assert.equal(r.text("plain", "d2", "y.txt"), "y");
  assert.equal((await r.op("move", "d2", "d3", { cwd })).action, "rename_dir");
});

test("test_a_path_outside_the_folder_and_an_existing_destination_are_refused", async (t) => {
  const r = rig(t);
  write(r.tmp, "plain/a.txt", "x");
  write(r.tmp, "plain/b.txt", "keep");
  write(r.tmp, "other.txt", "o");
  const cwd = path.join(r.tmp, "plain");
  failed(await r.op("move", "a.txt", "../out.txt", { cwd }), "outside_workspace");
  failed(await r.op("copy", "a.txt", path.join(r.tmp, "out.txt"), { cwd }), "outside_workspace");
  failed(await r.op("copy", "../other.txt", "c.txt", { cwd }), "outside_workspace");
  failed(await r.op("move", "a.txt", "b.txt", { cwd }), "dst_exists");
  failed(await r.op("move", "a.txt", ".git/a.txt", { cwd }), "inside_git_dir");
  assert.equal(r.has("out.txt"), false);
  assert.equal(r.text("plain", "b.txt"), "keep");
});

/** A file git leaves alone, so that the case does not need git's hook samples. */
const inGitDir = (r: Rig): string => {
  write(r.repo, ".git/hooks/sample", "s");
  return path.join(r.repo, ".git");
};

test("test_a_git_dir_as_the_folder_keeps_the_refusal", async (t) => {
  const r = rig(t);
  const cwd = inGitDir(r);
  failed(await r.op("copy", "hooks/sample", "hooks/pc-x", { cwd }), "not_a_git_repo");
  assert.equal(r.has("repo", ".git", "hooks", "pc-x"), false);
});

test("test_a_refused_owner_keeps_the_refusal", async (t) => {
  const r = rig(t);
  const cwd = inGitDir(r);
  write(r.repo, "a.txt", "x");
  const env = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
  const asked = spawnSync("git", ["rev-parse", "--git-dir"], { cwd: r.repo, encoding: "utf8", env: { ...process.env, ...noConfig(r.tmp), ...env, LC_ALL: "C" } });
  assert.match(asked.stderr, /dubious ownership/, "git itself refuses the owner here");
  failed(await r.op("move", "a.txt", "b.txt", { env }), "not_a_git_repo");
  failed(await r.op("copy", "hooks/sample", "hooks/pc-b", { cwd, env }), "not_a_git_repo");
  assert.ok(r.has("repo", "a.txt"));
  assert.equal(r.has("repo", ".git", "hooks", "pc-b"), false);
});

test("test_a_bare_repo_as_the_folder_keeps_the_refusal", async (t) => {
  const r = rig(t);
  git(r.tmp, "init", "-q", "--bare", "bare.git");
  failed(await r.op("move", "HEAD", "HEAD.moved", { cwd: path.join(r.tmp, "bare.git") }), "not_a_git_repo");
  assert.ok(r.has("bare.git", "HEAD"));
});

// ------------------------------------------------------------------ test_safe_ops_child_dst.py

function childRig(t: TestContext): Rig & { own: string; foreign: string } {
  const r = rig(t);
  const [own, foreign] = [path.join(r.tmp, "scratch", "own"), path.join(r.tmp, "scratch", "foreign")];
  fs.mkdirSync(own, { recursive: true });
  fs.mkdirSync(foreign);
  write(r.repo, "a.txt", "a\n");
  return { ...r, own, foreign };
}

test("test_copy_into_own_root_allowed", async (t) => {
  const r = childRig(t);
  const res = await r.op("copy", "a.txt", path.join(r.own, "a.txt"), { dstRoots: [r.own] });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(r.text("scratch", "own", "a.txt"), "a\n");
});

test("test_foreign_and_dotdot_refused", async (t) => {
  const r = childRig(t);
  failed(await r.op("copy", "a.txt", path.join(r.foreign, "a.txt"), { dstRoots: [r.own] }), "outside_workspace");
  failed(await r.op("copy", "a.txt", `${r.own}/../foreign/a.txt`, { dstRoots: [r.own] }), "outside_workspace");
});

test("test_symlink_escape_refused", links, async (t) => {
  const r = childRig(t);
  fs.symlinkSync(r.foreign, path.join(r.own, "link"));
  failed(await r.op("copy", "a.txt", path.join(r.own, "link", "a.txt"), { dstRoots: [r.own] }), "outside_workspace");
});

test("test_git_inside_root_refused", async (t) => {
  const r = childRig(t);
  fs.mkdirSync(path.join(r.own, ".git"));
  failed(await r.op("copy", "a.txt", path.join(r.own, ".git", "a.txt"), { dstRoots: [r.own] }), "inside_git_dir");
});

test("test_args_dst_roots_ignored_and_move_gets_none", async (t) => {
  const r = childRig(t);
  failed(await r.op("copy", "a.txt", path.join(r.own, "a.txt"), { args: { dstRoots: [r.own] } }), "outside_workspace");
  failed(await r.op("move", "a.txt", path.join(r.own, "m.txt"), { dstRoots: [r.own] }), "outside_workspace");
  assert.ok(r.has("repo", "a.txt"));
});

// ------------------------------------------------------------------ test_safe_ops_handoff_src.py

function handoffRig(t: TestContext): Rig & { own: string; foreign: string; plan: string } {
  const r = rig(t);
  write(r.tmp, "handoffs/own/plan.md", "own plan\n");
  write(r.tmp, "handoffs/foreign/plan.md", "foreign plan\n");
  fs.mkdirSync(path.join(r.repo, "scratch"));
  const own = path.join(r.tmp, "handoffs", "own");
  return { ...r, own, foreign: path.join(r.tmp, "handoffs", "foreign"), plan: path.join(own, "plan.md") };
}

test("test_copy_from_own_handoff_dir_allowed", async (t) => {
  const r = handoffRig(t);
  const res = await r.op("copy", r.plan, "scratch/plan.md", { srcRoots: [r.own] });
  assert.deepEqual([res.ok, res.action], [true, "copy_file"], JSON.stringify(res));
  assert.equal(r.text("repo", "scratch", "plan.md"), "own plan\n");
  write(r.own, "sub/r.md", "r\n");
  assert.equal((await r.op("copy", path.join(r.own, "sub"), "scratch/sub", { srcRoots: [r.own] })).ok, true);
  assert.ok(r.has("repo", "scratch", "sub", "r.md"));
});

test("test_copy_from_own_handoff_dir_root_realpathd", links, async (t) => {
  const r = handoffRig(t);
  const alias = path.join(r.tmp, "alias");
  fs.symlinkSync(path.join(r.tmp, "handoffs"), alias);
  assert.equal((await r.op("copy", r.plan, "scratch/a.md", { srcRoots: [path.join(alias, "own")] })).ok, true);
  assert.equal((await r.op("copy", path.join(alias, "own", "plan.md"), "scratch/b.md", { srcRoots: [r.own] })).ok, true);
});

test("test_copy_from_foreign_handoff_dir_refused", async (t) => {
  const r = handoffRig(t);
  const srcRoots = [r.own];
  failed(await r.op("copy", path.join(r.foreign, "plan.md"), "scratch/plan.md", { srcRoots }), "outside_workspace");
  failed(await r.op("copy", `${r.own}/../foreign/plan.md`, "scratch/plan.md", { srcRoots }), "outside_workspace");
  // no roots, roots inside args, or another op: the workspace-only rule
  failed(await r.op("copy", r.plan, "scratch/plan.md", { srcRoots: [] }), "outside_workspace");
  failed(await r.op("copy", r.plan, "scratch/plan.md", { args: { srcRoots } }), "outside_workspace");
  failed(await r.op("move", r.plan, "scratch/plan.md", { srcRoots }), "outside_workspace");
  assert.ok(r.has("handoffs", "own", "plan.md"));
  // the root itself is not a source; malformed srcRoots are a bad request
  failed(await r.op("copy", r.own, "scratch/own", { srcRoots }), "outside_workspace");
  failed(await r.op("copy", r.plan, "scratch/plan.md", { srcRoots: ["relative/dir"] }), "bad_request");
  failed(await r.op("copy", r.plan, "scratch/plan.md", { srcRoots: r.own }), "bad_request");
  assert.equal(r.has("repo", "scratch", "plan.md"), false);
});

test("test_copy_handoff_src_symlink_refused", links, async (t) => {
  const r = handoffRig(t);
  const srcRoots = [r.own];
  write(r.tmp, "elsewhere/secret.txt", "s\n");
  const secret = path.join(r.tmp, "elsewhere", "secret.txt");
  fs.symlinkSync(secret, path.join(r.own, "link.md"));
  failed(await r.op("copy", path.join(r.own, "link.md"), "scratch/x.md", { srcRoots }), "outside_workspace");
  fs.symlinkSync(r.plan, path.join(r.own, "inner.md"));
  failed(await r.op("copy", path.join(r.own, "inner.md"), "scratch/y.md", { srcRoots }), "src_symlink");
  fs.mkdirSync(path.join(r.own, "d"));
  fs.symlinkSync(secret, path.join(r.own, "d", "l.md"));
  failed(await r.op("copy", path.join(r.own, "d"), "scratch/d", { srcRoots }), "src_symlink");
  assert.deepEqual(fs.readdirSync(path.join(r.repo, "scratch")), []);
});

test("test_copy_handoff_src_dst_outside_workspace_refused", async (t) => {
  const r = handoffRig(t);
  const srcRoots = [r.own];
  failed(await r.op("copy", r.plan, path.join(r.own, "copy.md"), { srcRoots }), "outside_workspace");
  failed(await r.op("copy", r.plan, "../out.md", { srcRoots }), "outside_workspace");
  failed(await r.op("copy", r.plan, ".git/x.md", { srcRoots }), "inside_git_dir");
  assert.equal(r.has("handoffs", "own", "copy.md"), false);
  assert.equal(r.has("out.md"), false);
});

// ------------------------------------------------------------------ test_safe_ops_hardening.py

test("test_every_git_call_carries_the_overrides", async (t) => {
  const r = rig(t);
  const calls: { args: readonly string[]; options: SpawnOptions | undefined; hooks: string[] }[] = [];
  const spawner: Spawner = (command, args, options) => {
    const hooks = args.find((a) => a.startsWith("core.hooksPath="))!.slice("core.hooksPath=".length);
    calls.push({ args, options, hooks: fs.readdirSync(hooks) });
    return defaultSpawner(command, args, options);
  };
  write(r.repo, "a.txt", "x\n");
  assert.equal((await r.op("move", "a.txt", "b.txt", { spawner })).ok, true);
  assert.ok(calls.length > 0);
  for (const { args, options, hooks } of calls) {
    assert.deepEqual(args.slice(0, 5), ["-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "-c"]);
    assert.match(args[5]!, /^core\.hooksPath=/);
    assert.deepEqual(hooks, []);
    assert.equal(options?.env?.GIT_CONFIG_NOSYSTEM, "1");
  }
});

test("a git mv runs no planted fsmonitor or hook", { skip: win && "the planted programs are POSIX shell scripts" }, async (t) => {
  const r = rig(t);
  const marker = path.join(r.tmp, "ran.txt");
  const script = path.join(r.tmp, "planted.sh");
  fs.writeFileSync(script, `#!/bin/sh\necho ran >> '${marker}'\n`, { mode: 0o755 });
  git(r.repo, "config", "core.fsmonitor", script);
  assert.equal(spawnSync("git", ["status", "--porcelain"], { cwd: r.repo }).status, 0);
  assert.ok(fs.existsSync(marker), "control: plain git runs it");
  fs.rmSync(marker);
  assert.equal((await r.op("move", "tracked.txt", "moved.txt")).action, "git_mv");
  assert.equal(fs.existsSync(marker), false);
});
