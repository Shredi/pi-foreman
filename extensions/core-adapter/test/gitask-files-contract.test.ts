import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { before, test, type TestContext } from "node:test";
import type { GitAnswer } from "../gitask.ts";
import { answerFromFiles } from "./_gitfiles.ts";
import { GIT_HOUSEKEEPING_OFF } from "./_git-housekeeping.mjs";
import { isolateGitEnvForFile } from "./_gitask-env.ts";
import { rmTestTmp } from "./_tmpbase.ts";

const tmp = isolateGitEnvForFile();
// Every cwd is isolated. Disable user/system config for the real Git oracle only:
// an arbitrary config or discovery override in the reader's environment would require fallback.
const oracleEnv: NodeJS.ProcessEnv = {};
before(() => {
  for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) {
    oracleEnv[key] = process.env[key];
    delete process.env[key];
  }
  delete process.env.GIT_CEILING_DIRECTORIES;
});

const questions: Record<string, (arg: string) => string[]> = {
  topLevel: () => ["rev-parse", "--show-toplevel"],
  gitDirs: () => ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
  commonDir: () => ["rev-parse", "--git-common-dir"],
  superproject: () => ["rev-parse", "--show-superproject-working-tree"],
  branch: () => ["symbolic-ref", "--short", "-q", "HEAD"],
  head: () => ["rev-parse", "-q", "--verify", "HEAD"],
  shortHead: () => ["rev-parse", "--short", "HEAD"],
  commit: (ref) => ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
  tree: (sha) => ["rev-parse", "--verify", "--quiet", `${sha}^{tree}`],
  mergeHead: () => ["rev-parse", "-q", "--verify", "MERGE_HEAD"],
  remoteHead: () => ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"],
  originUrl: () => ["remote", "get-url", "origin"],
  remoteUrls: () => ["remote", "-v"],
  remoteNames: () => ["remote"],
  worktrees: () => ["worktree", "list", "--porcelain"],
  tracked: (arg) => ["ls-files", "--error-unmatch", "--", arg],
  ignored: (arg) => ["check-ignore", "-q", "--", arg],
  upstreamName: (arg) => ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${arg}@{upstream}`],
  pushConfig: () => ["config", "--get-regexp", "^(remote\\..*\\.push|remote\\.pushDefault|branch\\..*\\.pushRemote)$"],
  branchMerge: (arg) => ["config", "--get", `branch.${arg}.merge`],
};

function run(cwd: string, ...args: string[]): GitAnswer {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, env: { ...oracleEnv, ...process.env }, encoding: "utf8", timeout: 10_000, windowsHide: true });
  if (r.error && (r.error as NodeJS.ErrnoException).code !== "ENOENT") throw r.error;
  return r.status === 0 ? { ok: true, out: r.stdout } : { ok: false, status: r.status };
}
function git(cwd: string, ...args: string[]): string {
  const r = run(cwd, ...args);
  assert.ok(r.ok, `git ${args.join(" ")} failed`);
  return r.out.trimEnd();
}
function check(cwd: string, question: string, arg?: string, answered = true): void {
  const real = run(cwd, ...questions[question](arg ?? ""));
  const files = answerFromFiles(question, cwd, arg);
  const label = `${question} ${arg ?? ""} in ${path.basename(cwd)}`;
  if (answered) {
    assert.notEqual(files, null, `${label} must be answered from files`);
    assert.deepEqual(files, real, label);
  } else {
    assert.equal(files, null, `${label} must reach real git`);
  }
}
function fixture(t: TestContext, seeded = true): { root: string; repo: string; sha: string } {
  const root = fs.mkdtempSync(path.join(tmp, "case-"));
  t.after(() => rmTestTmp(root));
  const repo = path.join(root, "primary");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main", "--object-format=sha1", "--template=");
  if (!seeded) return { root, repo, sha: "" };
  fs.writeFileSync(path.join(repo, "a.txt"), "seed\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-qm", "seed");
  return { root, repo, sha: git(repo, "rev-parse", "HEAD") };
}
const paths = ["topLevel", "gitDirs", "commonDir", "superproject"];

test("files matches real git in a primary checkout, a nested cwd and a linked worktree", (t) => {
  const { root, repo, sha } = fixture(t);
  const sub = path.join(repo, "sub");
  fs.mkdirSync(sub);
  const linked = path.join(root, "linked");
  git(repo, "worktree", "add", "-qb", "topic/linked", linked);
  for (const dir of [repo, sub, linked]) {
    for (const q of [...paths, "branch", "head", "mergeHead", "remoteHead", "originUrl", "remoteUrls", "remoteNames"]) check(dir, q);
    for (const ref of ["HEAD", sha, "refs/heads/main", "main", "refs/heads/missing"]) check(dir, "commit", ref);
    check(dir, "tree", sha);
  }
});

test("files rereads HEAD, refs and objects after commit, branch switch and detach", (t) => {
  const { repo, sha } = fixture(t);
  for (const q of ["branch", "head"]) check(repo, q);
  check(repo, "commit", "HEAD");
  git(repo, "switch", "-qc", "next");
  fs.writeFileSync(path.join(repo, "b.txt"), "next\n");
  git(repo, "add", "b.txt");
  git(repo, "commit", "-qm", "next");
  for (const q of ["branch", "head"]) check(repo, q);
  for (const ref of ["HEAD", "main", "next", "refs/heads/next"]) check(repo, "commit", ref);
  check(repo, "tree", git(repo, "rev-parse", "HEAD"));
  git(repo, "switch", "-q", "main");
  for (const q of ["branch", "head"]) check(repo, q);
  git(repo, "switch", "-q", "--detach", sha);
  for (const q of ["branch", "head"]) check(repo, q);
  check(repo, "commit", "HEAD");
});

test("files defers packed refs and packed objects, but still finds a loose object after pack-refs", (t) => {
  const { repo, sha } = fixture(t);
  git(repo, "pack-refs", "--all");
  for (const ref of ["HEAD", "refs/heads/main", "main", "refs/heads/absent"]) check(repo, "commit", ref, false);
  git(repo, "switch", "-q", "--detach", sha); // HEAD no longer depends on the packed ref.
  check(repo, "commit", sha);
  check(repo, "tree", sha);
  git(repo, "gc", "--prune=now", "-q");
  check(repo, "commit", sha, false);
  check(repo, "tree", sha, false);
});

test("files defers present remotes and merge pseudorefs", (t) => {
  const { repo } = fixture(t);
  git(repo, "remote", "add", "origin", ".");
  for (const q of ["originUrl", "remoteUrls", "remoteNames"]) check(repo, q, undefined, false);
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  check(repo, "remoteHead", undefined, false);
  git(repo, "switch", "-qc", "topic");
  fs.writeFileSync(path.join(repo, "b.txt"), "merge\n");
  git(repo, "add", "b.txt");
  git(repo, "commit", "-qm", "merge");
  git(repo, "switch", "-q", "main");
  git(repo, "merge", "--no-ff", "--no-commit", "topic");
  check(repo, "mergeHead", undefined, false);
  check(repo, "head");
  check(repo, "commit", "HEAD");
});

for (const kind of ["branch", "tag", "packed tag"] as const) {
  test(`files defers MERGE_HEAD when it resolves to a ${kind}`, (t) => {
    const { repo, sha } = fixture(t);
    git(repo, kind === "branch" ? "branch" : "tag", "MERGE_HEAD");
    if (kind === "packed tag") {
      git(repo, "pack-refs", "--all");
      git(repo, "switch", "-q", "--detach", sha);
    }
    assert.deepEqual(run(repo, ...questions.mergeHead("")), { ok: true, out: `${sha}\n` });
    check(repo, "mergeHead", undefined, false);
  });
}

test("files defers MERGE_HEAD when packed-refs exists even without a match", (t) => {
  const { repo, sha } = fixture(t);
  git(repo, "pack-refs", "--all");
  git(repo, "switch", "-q", "--detach", sha);
  assert.deepEqual(run(repo, ...questions.mergeHead("")), { ok: false, status: 1 });
  check(repo, "mergeHead", undefined, false);
});

for (const [dir, record] of [["remotes", "URL: https://example.invalid/repo\n"], ["branches", "https://example.invalid/repo#main\n"]]) {
  test(`files defers legacy ${dir} entries in the common directory`, (t) => {
    const { root, repo } = fixture(t);
    const linked = path.join(root, "linked");
    git(repo, "worktree", "add", "-qb", "topic", linked);
    const legacy = path.join(repo, ".git", dir);
    fs.mkdirSync(legacy, { recursive: true });
    for (const q of ["originUrl", "remoteUrls", "remoteNames"]) check(linked, q);
    fs.writeFileSync(path.join(legacy, "origin"), record);
    const actual = run(linked, ...questions.originUrl(""));
    // Git builds without legacy remote support report an absent origin here.
    assert.deepEqual(actual, actual.ok ? { ok: true, out: "https://example.invalid/repo\n" } : { ok: false, status: 2 });
    for (const q of ["originUrl", "remoteUrls", "remoteNames"]) check(linked, q, undefined, false);
  });
}

test("files defers a symlink HEAD which Git reads as a symbolic ref", { skip: process.platform === "win32" }, (t) => {
  const { repo } = fixture(t);
  const head = path.join(repo, ".git", "HEAD");
  fs.unlinkSync(head);
  fs.symlinkSync("refs/heads/main", head);
  assert.deepEqual(run(repo, ...questions.branch("")), { ok: true, out: "main\n" });
  check(repo, "branch", undefined, false);
});

test("files defers loose ref symlinks resolved relative to the Git directory", { skip: process.platform === "win32" }, (t) => {
  const { repo } = fixture(t);
  const origin = path.join(repo, ".git", "refs", "remotes", "origin");
  fs.mkdirSync(origin, { recursive: true });
  fs.symlinkSync("refs/heads/main", path.join(origin, "HEAD"));
  assert.deepEqual(run(repo, ...questions.remoteHead("")), { ok: true, out: "main\n" });
  check(repo, "remoteHead", undefined, false);
});

test("files defers an apparent missing commit ref that is a Git symlink", { skip: process.platform === "win32" }, (t) => {
  const { repo, sha } = fixture(t);
  const ref = "refs/heads/alias";
  fs.symlinkSync("refs/heads/main", path.join(repo, ".git", ref));
  assert.deepEqual(run(repo, ...questions.commit(ref)), { ok: true, out: `${sha}\n` });
  check(repo, "commit", ref, false);
});

test("files answers only unambiguous commit refs and loose commit objects", (t) => {
  const { repo, sha } = fixture(t);
  git(repo, "tag", "main");
  git(repo, "tag", "-a", "annotated", "-m", "annotation");
  check(repo, "branch", undefined, false);
  check(repo, "commit", "main", false);
  check(repo, "commit", "refs/heads/main");
  check(repo, "commit", "refs/tags/main");
  check(repo, "commit", "refs/tags/annotated", false);
  for (const object of ["refs/tags/annotated", "HEAD^{tree}", "HEAD:a.txt"]) {
    const oid = git(repo, "rev-parse", object);
    check(repo, "commit", oid, false);
    check(repo, "tree", oid, false);
  }
  check(repo, "commit", "refs/heads/absent");
  for (const ref of ["absent", "1234567890abcdef1234567890abcdef12345678", sha.slice(0, 7), "HEAD~0"]) check(repo, "commit", ref, false);
  check(repo, "tree", "HEAD", false);
});

test("files defers the three worktree-local namespaces in a linked worktree", (t) => {
  const { root, repo, sha } = fixture(t);
  const linked = path.join(root, "linked");
  git(repo, "worktree", "add", "-qb", "topic", linked);
  for (const ns of ["worktree", "bisect", "rewritten"]) {
    const ref = `refs/${ns}/local`;
    check(linked, "commit", ref, false);
    git(linked, "update-ref", ref, sha);
    check(linked, "commit", ref, false);
    check(repo, "commit", ref, false);
  }
  git(linked, "switch", "-qc", "worktree/local");
  git(linked, "commit", "--allow-empty", "-qm", "different branch tip");
  check(linked, "branch", undefined, false);
  check(linked, "commit", "worktree/local", false);
});

test("files defers tree questions whose loose commit is replaced by a ref", (t) => {
  const { repo, sha } = fixture(t);
  fs.writeFileSync(path.join(repo, "a.txt"), "replacement\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-qm", "replacement");
  git(repo, "replace", sha, "HEAD");
  check(repo, "tree", sha, false);
  git(repo, "switch", "-q", "--detach");
  git(repo, "pack-refs", "--all");
  check(repo, "tree", sha, false);
});

test("files defers submodule gitfiles and nested superproject discovery", (t) => {
  const { root, repo } = fixture(t);
  const outer = path.join(root, "outer");
  fs.mkdirSync(outer);
  git(outer, "init", "-q", "-b", "main", "--template=");
  git(outer, "-c", "protocol.file.allow=always", "submodule", "add", "-q", repo, "sub");
  git(outer, "commit", "-qm", "submodule");
  const sub = path.join(outer, "sub");
  for (const q of [...paths, "branch", "head"]) check(sub, q, undefined, false);
  const nested = path.join(repo, "nested");
  fs.mkdirSync(nested);
  git(nested, "init", "-q", "-b", "main", "--template=");
  git(nested, "commit", "--allow-empty", "-qm", "nested");
  check(nested, "superproject", undefined, false);
  check(nested, "topLevel");
});

test("files defers superproject discovery when a bare ancestor's index has a gitlink", (t) => {
  const { root, repo, sha } = fixture(t);
  git(root, "init", "-q", "--bare", "--template=", ".");
  git(root, "update-index", "--add", "--cacheinfo", `160000,${sha},primary`);
  assert.deepEqual(run(repo, ...questions.superproject("")), { ok: true, out: `${fs.realpathSync.native(root).split(path.sep).join("/")}\n` });
  check(repo, "superproject", undefined, false);
});

test("files follows a POSIX symlink to the physical cwd, also with a following parent", { skip: process.platform === "win32" }, (t) => {
  const { root, repo } = fixture(t);
  const sub = path.join(repo, "sub");
  fs.mkdirSync(sub);
  const alias = path.join(root, "alias");
  fs.symlinkSync(sub, alias, "dir");
  for (const cwd of [alias, `${alias}/..`]) for (const q of [...paths, "branch", "head"]) check(cwd, q);
});

test("files defers include, includeIf, core.worktree, extensions and malformed config", (t) => {
  const { repo } = fixture(t);
  const file = path.join(repo, ".git", "config");
  const original = fs.readFileSync(file, "utf8");
  for (const extra of [
    '[include]\n path = other-config\n',
    '[includeIf "onbranch:main"]\n path = other-config\n',
    '[core]\n worktree = ..\n',
    '[extensions]\n preciousObjects = true\n',
    '[invalid\n',
  ]) {
    fs.writeFileSync(file, original + extra);
    for (const q of ["topLevel", "head", "originUrl", "remoteUrls", "remoteNames"]) check(repo, q, undefined, false);
  }
});

test("files defers a missing cwd, inside a git dir, bare repositories, unborn and malformed HEAD or refs", (t) => {
  const { root, repo } = fixture(t);
  const bare = path.join(root, "bare");
  git(root, "init", "-q", "--bare", "--template=", bare);
  for (const cwd of [path.join(root, "missing"), path.join(repo, ".git", "objects"), bare, path.join(bare, "objects"), fixture(t, false).repo]) {
    for (const q of [...paths, "branch", "head"]) check(cwd, q, undefined, false);
  }
  fs.writeFileSync(path.join(repo, ".git", "refs", "heads", "main"), "half-written");
  check(repo, "head", undefined, false);
  check(repo, "commit", "HEAD", false);
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "broken\n");
  check(repo, "branch", undefined, false);
});

test("files defers unreadable HEAD, ref and config files", { skip: process.platform === "win32" || process.getuid?.() === 0 }, (t) => {
  const { repo } = fixture(t);
  for (const rel of ["HEAD", "refs/heads/main", "config"]) {
    const file = path.join(repo, ".git", rel);
    const mode = fs.statSync(file).mode;
    fs.chmodSync(file, 0);
    try { check(repo, "head", undefined, false); } finally { fs.chmodSync(file, mode); }
  }
});

test("files defers unsupported Git environment variables, including unknown names", (t) => {
  const { repo } = fixture(t);
  for (const [key, value] of [["GIT_FOREMAN_UNKNOWN", "set"], ["GIT_DISCOVERY_ACROSS_FILESYSTEM", "invalid"], ...(process.platform === "win32" ? [["git_foreman_unknown", "set"]] : [])]) {
    process.env[key] = value;
    try { check(repo, "head", undefined, false); } finally { delete process.env[key]; }
  }
});

test("files allows housekeeping, identity and the child's no-prompt setting, but not shaping config", (t) => {
  const { repo } = fixture(t);
  const startup = [["core.fsmonitor", "false", "true"], ["protocol.ext.allow", "never", "always"]] as const;
  const pairs = [...GIT_HOUSEKEEPING_OFF, ...startup];
  const env = Object.fromEntries(pairs.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]]));
  Object.assign(process.env, env, {
    GIT_CONFIG_COUNT: String(pairs.length), GIT_AUTHOR_NAME: "t", GIT_COMMITTER_DATE: "2002-01-01T00:00:00Z", GIT_TERMINAL_PROMPT: "0",
  });
  try {
    check(repo, "head");
    for (const [i, [, value, other]] of startup.entries()) {
      const slot = `GIT_CONFIG_VALUE_${GIT_HOUSEKEEPING_OFF.length + i}`;
      process.env[slot] = other;
      check(repo, "head", undefined, false);
      process.env[slot] = value;
    }
    process.env.GIT_CONFIG_KEY_0 = "core.worktree";
    process.env.GIT_CONFIG_VALUE_0 = "..";
    check(repo, "topLevel", undefined, false);
  } finally {
    for (const key of [...Object.keys(env), "GIT_CONFIG_COUNT", "GIT_AUTHOR_NAME", "GIT_COMMITTER_DATE", "GIT_TERMINAL_PROMPT"]) delete process.env[key];
  }
});

test("files defers repository-shaping environment overrides and unimplemented questions", (t) => {
  const { repo } = fixture(t);
  for (const key of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
    process.env[key] = repo;
    try { check(repo, "head", undefined, false); } finally { delete process.env[key]; }
  }
  for (const q of ["worktrees", "tracked", "ignored", "upstreamName", "pushConfig", "branchMerge", "shortHead"]) check(repo, q, "main", false);
});
