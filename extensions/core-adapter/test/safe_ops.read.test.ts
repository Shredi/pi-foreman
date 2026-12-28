// The twin of tests/test_safe_ops_git.py for the port: the same case names, through the port's `main` with the `io` of a real run.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { boardIo } from "../board.ts";
import { pyJsonDumps, pyJsonParse } from "../pyjson.ts";
import { main } from "../safe-ops.ts";
import { MAX_BYTES } from "../safeops-read.ts";
import { git, initRepo, write } from "./_safeops.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";

interface Repo {
  tmp: string;
  repo: string;
  git: (...args: string[]) => string;
  commit: (name: string, text: string, msg?: string) => void;
  op: (op: string, args?: object, config?: object) => Promise<Record<string, any>>;
}
function rig(t: TestContext): Repo {
  const tmp = fs.realpathSync.native(mkTestTmp("pf-safeops-read-"));
  t.after(() => rmTestTmp(tmp));
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  initRepo(repo);
  return {
    tmp, repo, git: (...args) => git(repo, ...args),
    commit: (name, text, msg = "c") => {
      write(repo, name, text);
      git(repo, "add", name);
      git(repo, "commit", "-q", "-m", msg);
    },
    op: async (op, args = {}, config = {}) => {
      const out = await main([], boardIo({ stdin: JSON.stringify({ op, args, cwd: repo, config }), cwd: tmp }));
      assert.deepEqual([out.exit, out.stderr], [0, ""]);
      return JSON.parse(out.stdout);
    },
  };
}
function failed(res: Record<string, any>, name: string): void {
  assert.deepEqual([res.ok, res.precondition], [false, name], JSON.stringify(res));
  assert.ok(res.message.startsWith(`precondition failed: ${name}`));
}

test("test_status_counts_and_branch_fields", async (t) => {
  const r = rig(t);
  write(r.repo, "tracked.txt", "two\n");
  write(r.repo, "staged.txt", "s\n");
  r.git("add", "staged.txt");
  write(r.repo, "new.txt", "n\n");
  const res = await r.op("status");
  assert.equal(res.ok, true);
  assert.deepEqual(res.counts, { staged: 1, unstaged: 1, untracked: 1, conflicted: 0 });
  assert.deepEqual([res.branch, res.upstream, res.ahead], ["main", null, null]);
  assert.equal(res.head.length, 40);
  assert.deepEqual(Object.fromEntries(res.files.map((f: { path: string; xy: string }) => [f.path, f.xy])), { "tracked.txt": ".M", "staged.txt": "A.", "new.txt": "??" });
});

test("test_status_cap_at_200_entries", async (t) => {
  const r = rig(t);
  for (let i = 0; i < 250; i++) write(r.repo, `f${String(i).padStart(3, "0")}.txt`, "");
  const res = await r.op("status");
  assert.deepEqual([res.files.length, res.truncated, res.total], [200, true, 250]);
  assert.equal(res.counts.untracked, 250);
});

test("test_byte_cap_from_long_subjects", async (t) => {
  const r = rig(t);
  for (let i = 0; i < 40; i++) r.git("commit", "-q", "--allow-empty", "-m", `${String(i).padStart(2, "0")} ${"s".repeat(900)}`);
  const res = await r.op("log", { n: 40 });
  assert.deepEqual([res.truncated, res.total], [true, 40]);
  assert.ok(pyJsonDumps(pyJsonParse(JSON.stringify(res))).length <= MAX_BYTES);
});

test("test_log_default_20_and_n_bounds", async (t) => {
  const r = rig(t);
  for (let i = 0; i < 25; i++) r.git("commit", "-q", "--allow-empty", "-m", `c${i}`);
  const res = await r.op("log");
  assert.deepEqual([res.commits.length, res.commits[0].subject], [20, "c24"]);
  for (const n of [0, 201]) failed(await r.op("log", { n }), "bad_request");
});

test("test_log_option_like_rev_refused_without_side_effect", async (t) => {
  const r = rig(t);
  failed(await r.op("log", { rev: "--output=x" }), "bad_request");
  assert.equal(fs.existsSync(path.join(r.repo, "x")), false);
});

test("test_diff_stat_ranges", async (t) => {
  const r = rig(t);
  r.commit("f.txt", "a\nb\n");
  const res = await r.op("diff_stat", { range: "HEAD~1..HEAD" });
  assert.deepEqual(res.files, [{ path: "f.txt", added: 2, deleted: 0, binary: false }]);
  assert.deepEqual(res.totals, { files: 1, added: 2, deleted: 0 });
  failed(await r.op("diff_stat", { range: "HEAD..-x" }), "bad_request");
  failed(await r.op("diff_stat", { range: "HEAD:f.txt" }), "bad_request");
  failed(await r.op("diff_stat", { range: "0123456789abcdef0123456789abcdef01234567" }), "unknown_revision");
});

test("test_path_outside_and_inside_git", async (t) => {
  const r = rig(t);
  failed(await r.op("log", { path: "../x" }), "outside_workspace");
  failed(await r.op("diff_stat", { path: ".git/config" }), "inside_git_dir");
});

test("test_branch_state_ahead_behind_and_merged", async (t) => {
  const r = rig(t);
  const bare = path.join(r.tmp, "remote.git");
  git(r.tmp, "init", "-q", "--bare", bare);
  r.git("remote", "add", "origin", bare.split(path.sep).join("/"));
  r.git("push", "-q", "-u", "origin", "main");
  r.commit("f.txt", "x\n", "ahead");
  const cfg = { baseBranch: "main" };
  let res = await r.op("branch_state", {}, cfg);
  assert.deepEqual([res.upstream, res.ahead, res.behind], ["origin/main", 1, 0]);
  assert.deepEqual([res.base, res.mergedIntoBase, res.baseAhead], ["main", true, 0]);
  r.git("checkout", "-q", "-b", "side");
  r.commit("g.txt", "y\n", "side");
  res = await r.op("branch_state", {}, cfg);
  assert.deepEqual([res.branch, res.mergedIntoBase, res.baseAhead], ["side", false, 1]);
  failed(await r.op("branch_state", { branch: "nope" }), "unknown_branch");
});

test("test_planted_diff_external_and_fsmonitor_not_run", { skip: win && "POSIX shell scripts" }, async (t) => {
  const r = rig(t);
  const mark = path.join(r.tmp, "ran");
  const script = path.join(r.tmp, "plant.sh");
  fs.writeFileSync(script, `#!/bin/sh\ntouch '${mark}'\n`, { mode: 0o755 });
  r.git("config", "diff.external", script);
  r.git("config", "core.fsmonitor", script);
  write(r.repo, "tracked.txt", "changed\n");
  assert.equal((await r.op("diff_stat")).ok, true);
  assert.equal((await r.op("status")).ok, true);
  assert.equal(fs.existsSync(mark), false);
});
