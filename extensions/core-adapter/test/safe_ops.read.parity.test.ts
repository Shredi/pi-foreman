// Live parity of the read operations of safe_ops.py and of its request handling (step 09 of the ts move): answer, exit code, files, tree and the ordered git calls.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { buildReport, readCoverDir, staticAnalysis } from "../../../scripts/parity_cov.mjs";
import { main as safeOps } from "../safe-ops.ts";
import { needPython } from "./_parity.ts";
import { git, initRepo, type OpCase, type OpRun, SAFE_OPS_PY, sameOp, write } from "./_safeops.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";
const COVER = "PI_FOREMAN_PARITY_COVER";

// First, because every other case would prove nothing about coverage if the wrapper hid the script from the hook.
test("parity_cov.mjs counts the lines of safe_ops.py that run through the wrapper", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = mkTestTmp("pf-safeops-cover-");
  const before = process.env[COVER];
  try {
    process.env[COVER] = dir;
    await sameOp(t, { request: { op: "status", cwd: "." } });
    const stat = staticAnalysis(py.executable, SAFE_OPS_PY);
    const report = buildReport({ module: "scripts/safe_ops.py", stat, unit: [], parity: readCoverDir(dir), modulePath: fs.realpathSync.native(SAFE_OPS_PY) });
    const lineOf = (text: string): number => fs.readFileSync(SAFE_OPS_PY, "utf8").split(/\r?\n/).indexOf(text) + 1;
    const never = new Set(report.lines.neverList);
    assert.equal(never.has(lineOf('    res = {"action": "status", "branch": None, "head": None, "upstream": None, "ahead": None, "behind": None}')), false);
    assert.equal(never.has(lineOf('    res = {"action": "log"}')), true);
  } finally {
    if (before === undefined) delete process.env[COVER];
    else process.env[COVER] = before;
    rmTestTmp(dir);
  }
});

type Check = (run: OpRun) => void;
interface Named extends OpCase {
  check?: Check;
  /** Not on Windows, whose file names cannot hold it. */
  posix?: boolean;
}
const cases = (group: string, table: Record<string, Named>): void => {
  for (const [name, c] of Object.entries(table)) {
    test(`${group}: ${name}`, { skip: c.posix && win ? "a name Windows cannot hold" : false }, async (t: TestContext) => {
      const run = await sameOp(t, c);
      if (run) c.check?.(run);
    });
  }
};
const refused = (name: string, detail?: RegExp): Check => ({ answer }) => {
  assert.deepEqual([answer.ok, answer.precondition], [false, name]);
  if (detail) assert.match(answer.message, detail);
};
const failedWith = (type: string): Check => (run) => {
  assert.equal(run.exit, 1);
  assert.match(run.stderr, new RegExp(`^${type}`));
};
const ok = ({ answer }: OpRun): void => assert.equal(answer.ok, true, JSON.stringify(answer));
const op = (name: string, args?: unknown, more: Record<string, unknown> = {}): Record<string, unknown> => ({ op: name, cwd: ".", ...(args === undefined ? {} : { args }), ...more });

const commit = (cwd: string, name: string, text: string, msg = "c"): void => {
  write(cwd, name, text);
  git(cwd, "add", "--", name);
  git(cwd, "commit", "-q", "-m", msg);
};
const withRepo = (more: (cwd: string) => void) => (cwd: string): void => {
  initRepo(cwd);
  more(cwd);
};
const refreshIndex = (cwd: string): void => void git(cwd, "update-index", "--refresh");
const history = withRepo((cwd) => {
  commit(cwd, "f.txt", "a\nb\n", "second");
  commit(cwd, "sub/ü ñ.txt", "x\n", "drittes: Grüße 😀");
});
/** `main` is one commit ahead of and one behind its upstream. */
const diverged = withRepo((cwd) => {
  const bare = path.join(path.dirname(cwd), "repo");
  git(bare, "init", "-q", "--bare", "-b", "main");
  git(cwd, "remote", "add", "origin", "../repo");
  commit(cwd, "theirs.txt", "t\n", "theirs");
  git(cwd, "push", "-q", "-u", "origin", "main");
  git(cwd, "reset", "-q", "--hard", "HEAD~1");
  commit(cwd, "ours.txt", "o\n", "ours");
});
const empty = (cwd: string): void => void git(cwd, "init", "-q", "-b", "main");
const none = (): void => {};
const conflict = withRepo((cwd) => {
  git(cwd, "checkout", "-q", "-b", "side");
  commit(cwd, "tracked.txt", "side\n");
  git(cwd, "checkout", "-q", "main");
  commit(cwd, "tracked.txt", "main\n");
  assert.throws(() => git(cwd, "merge", "-q", "side"));
});

cases("request", {
  "not JSON": { request: "{", setup: none, check: refused("bad_request", /unknown op/) },
  "nothing": { request: "", setup: none, check: refused("bad_request") },
  "no object": { request: "[1]", setup: none, check: refused("bad_request") },
  "a number over the digit limit": { request: `{"op":"status","n":${"1".repeat(4301)}}`, setup: none, check: refused("bad_request") },
  "no op": { request: "{}", setup: none, check: refused("bad_request") },
  "op of another type": { request: { op: 1 }, setup: none, check: refused("bad_request") },
  "an op that names a member of Object": { request: { op: "constructor" }, setup: none, check: refused("bad_request") },
  "a list as op": { request: { op: ["status"] }, setup: none, interpreterText: true, check: failedWith("TypeError") },
  "an object as op": { request: { op: {} }, setup: none, interpreterText: true, check: failedWith("TypeError") },
  "nesting over the limit": { request: "[".repeat(1_000_000), setup: none, interpreterText: true, check: failedWith("RecursionError") },
  "the last of two equal keys": { request: '{"op":"log","op":"status","cwd":"."}', check: ok },
});

cases("cwd", {
  "missing": { request: { op: "status" }, check: refused("bad_request", /cwd is not a directory/) },
  "empty": { request: op("status", undefined, { cwd: "" }), check: refused("bad_request") },
  "a file": { request: op("status", undefined, { cwd: "tracked.txt" }), check: refused("bad_request") },
  "with a NUL": { request: op("status", undefined, { cwd: "a\0b" }), check: refused("bad_request") },
  "a small number": { request: op("status", undefined, { cwd: 999 }), check: refused("bad_request") },
  "zero": { request: op("status", undefined, { cwd: 0 }), check: refused("bad_request") },
  "a number no descriptor can have": { request: op("status", undefined, { cwd: 2 ** 40 }), check: failedWith("OverflowError") },
  "a negative one": { request: op("status", undefined, { cwd: -(2 ** 40) }), check: failedWith("OverflowError") },
  "a float": { request: op("status", undefined, { cwd: 1.5 }), check: failedWith("TypeError") },
  "a list": { request: op("status", undefined, { cwd: ["."] }), check: failedWith("TypeError") },
  "an empty list": { request: op("status", undefined, { cwd: [] }), check: refused("bad_request") },
  "an object": { request: op("status", undefined, { cwd: { a: 1 } }), check: failedWith("TypeError") },
  "absolute": { request: op("status", undefined, { cwd: "{cwd}" }), check: ok },
  "a folder of the repository": { request: op("status", undefined, { cwd: "sub" }), setup: history, check: ok },
  "no repository": { request: op("status"), setup: none, check: refused("not_a_git_repo") },
  "inside .git": { request: op("status", undefined, { cwd: ".git" }), check: refused("not_a_git_repo") },
  "a bare repository": { request: op("status"), setup: (cwd) => void git(cwd, "init", "-q", "--bare"), check: refused("not_a_git_repo") },
  "no git on PATH": { request: op("status"), env: { PATH: path.resolve("no-such-folder") }, check: refused("git_missing") },
  "a PATH entry outside the drive of the working folder, then git": { request: op("status"), env: { PATH: [path.resolve("no-such-folder"), process.env.PATH].join(path.delimiter) }, check: ok }, // Windows CI: the checkout is on D:, the temp folder on C:
  "GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE do not count": {
    request: op("status"), env: { GIT_DIR: "nowhere", GIT_WORK_TREE: "nowhere", GIT_INDEX_FILE: "nowhere", LC_ALL: "de_DE.UTF-8", GIT_TERMINAL_PROMPT: "1" }, check: ok,
  },
});

cases("status", {
  "clean, no upstream": {
    request: op("status"),
    check: ({ answer, calls }) => {
      assert.deepEqual([answer.ok, answer.branch, answer.upstream, answer.files], [true, "main", null, []]);
      assert.equal(calls.length, 2);
      assert.ok(calls[0]!.tree.some(([p, kind]) => p === "tmp/pf-nohooks-<random>" && kind === "dir"), "the hooks folder is there at the first call");
    },
  },
  "staged, changed, untracked, renamed, deleted": {
    request: op("status", {}),
    setup: withRepo((cwd) => {
      commit(cwd, "old name.txt", "1\n2\n3\n4\n");
      commit(cwd, "gone.txt", "g\n");
      git(cwd, "mv", "old name.txt", "neu ü.txt");
      fs.rmSync(path.join(cwd, "gone.txt"));
      write(cwd, "tracked.txt", "two\n");
      write(cwd, "staged.txt", "s\n");
      git(cwd, "add", "staged.txt");
      write(cwd, "new/n.txt", "n\n");
      write(cwd, "x.log", "ignored\n");
    }),
    check: ({ answer }) => {
      assert.deepEqual(answer.counts, { staged: 2, unstaged: 2, untracked: 1, conflicted: 0 });
      assert.deepEqual(answer.files.find((f: { orig?: string }) => f.orig), { path: "neu ü.txt", xy: "R.", orig: "old name.txt" });
    },
  },
  "a conflict": { request: op("status"), setup: conflict, check: ({ answer }) => assert.equal(answer.counts.conflicted, 1) },
  "detached": {
    request: op("status"), setup: withRepo((cwd) => void git(cwd, "checkout", "-q", "--detach")),
    check: ({ answer }) => assert.deepEqual([answer.branch, answer.detached], [null, true]),
  },
  "ahead and behind": { request: op("status"), setup: diverged, check: ({ answer }) => assert.deepEqual([answer.upstream, answer.ahead, answer.behind], ["origin/main", 1, 1]) },
  "no commits": { request: op("status"), setup: empty, check: ({ answer }) => assert.deepEqual([answer.ok, answer.head], [true, null]) },
  "names with a newline, a tab and a trailing space": {
    posix: true, request: op("status"),
    setup: withRepo((cwd) => { for (const n of ["a\nb", "tab\there", "end ", "last\n"]) write(cwd, n, "x"); }),
    check: ({ answer }) => assert.equal(answer.files.length, 4),
  },
  "over 200 entries": {
    request: op("status"), setup: withRepo((cwd) => { for (let i = 0; i < 250; i++) write(cwd, `f${i}.txt`, ""); }),
    check: ({ answer }) => assert.deepEqual([answer.files.length, answer.truncated, answer.total], [200, true, 250]),
  },
  "over 16 KiB, counted in escaped characters": {
    request: op("status"), setup: withRepo((cwd) => { for (let i = 0; i < 60; i++) write(cwd, `${"ü".repeat(60)}${i}`, ""); }),
    check: ({ answer }) => assert.ok(answer.truncated && answer.files.length < 60),
  },
  "an argument": { request: op("status", { n: 1 }), check: refused("bad_request", /unknown arg n/) },
  "args null": { request: op("status", null), check: ok },
  "args a list": { request: op("status", []), check: refused("bad_request", /args must be an object/) },
});

const bigLog = withRepo((cwd) => { for (let i = 0; i < 40; i++) git(cwd, "commit", "-q", "--allow-empty", "-m", `${i} ${"s".repeat(900)}`); });
cases("log", {
  "all, with a Unicode subject": { request: op("log"), setup: history, check: ({ answer }) => assert.equal(answer.commits[0].subject, "drittes: Grüße 😀") },
  "n": { request: op("log", { n: 1 }), setup: history, check: ({ answer }) => assert.equal(answer.commits.length, 1) },
  ...Object.fromEntries([0, 201, 1.5, true, "5", null, -1].map((n) => [`n = ${JSON.stringify(n)}`, { request: op("log", { n }), check: refused("bad_request", /n must be an integer/) }])),
  "n = 1.0 is a float": { request: '{"op":"log","cwd":".","args":{"n":1.0}}', check: refused("bad_request") },
  "a range": { request: op("log", { rev: "HEAD~1..HEAD" }), setup: history, check: ({ answer }) => assert.equal(answer.commits.length, 1) },
  "a symmetric range": { request: op("log", { rev: "HEAD~2...main" }), setup: history, check: ok },
  "a revision with a newline at the end": { request: op("log", { rev: "main\n" }), setup: history },
  "a revision with two newlines at the end": { request: op("log", { rev: "main\n\n" }), check: refused("bad_request") },
  ...Object.fromEntries(["", "--output=x", "HEAD..-x", "..HEAD", "HEAD..", "HEAD:f.txt", "ü", "a b", "x".repeat(201), 7, ["HEAD"]].map((rev) => [
    `rev = ${JSON.stringify(rev).slice(0, 20)}`, { request: op("log", { rev }), check: refused("bad_request", /^precondition failed: bad_request \(rev /) },
  ])),
  "an unknown revision": { request: op("log", { rev: "nope" }), check: refused("unknown_revision", /nope does not resolve/) },
  "a range of four dots": { request: op("log", { rev: "HEAD....b" }), check: refused("unknown_revision", /\.b does not resolve/) },
  "a revision of 200 characters": { request: op("log", { rev: "x".repeat(200) }), check: refused("unknown_revision") },
  "a path": { request: op("log", { path: "sub/ü ñ.txt" }), setup: history, check: ({ answer }) => assert.equal(answer.commits.length, 1) },
  "a path from a folder": { request: op("log", { path: "../f.txt" }, { cwd: "sub" }), setup: history, check: ({ answer }) => assert.equal(answer.commits.length, 1) },
  "an absolute path, the root itself": { request: op("log", { path: "{cwd}" }), setup: history, check: ({ calls }) => assert.equal(calls.at(-1)!.argv.at(-1), ".") },
  "a path that is not there": { request: op("log", { path: "nope" }), check: ({ answer }) => assert.deepEqual(answer.commits, []) },
  "a path that reads like a pattern": { request: op("log", { path: "*.txt" }), check: ({ answer }) => assert.deepEqual(answer.commits, []) },
  ...Object.fromEntries(["", "-x", "a\0b", "ü".repeat(1025), 5, []].map((p) => [`path = ${JSON.stringify(p).slice(0, 20)}`, { request: op("log", { path: p }), check: refused("bad_request", /path must be/) }])),
  "a path under 1024 characters and over 1024 UTF-16 units": { request: op("log", { path: `${"😀/../".repeat(200)}tracked.txt` }), check: ({ answer }) => assert.equal(answer.commits.length, 1) },
  "a path outside": { request: op("log", { path: "../x" }), check: refused("outside_workspace") },
  "a path in .git": { request: op("log", { path: ".git/config" }), check: refused("inside_git_dir") },
  "a path in .GIT": { request: op("log", { path: "sub\\.GIT/x" }) },
  "a path no file system takes": { posix: true, request: '{"op":"log","cwd":".","args":{"path":"\\ud800"}}', check: failedWith("UnicodeEncodeError") },
  "no commits": { request: op("log"), setup: empty, check: ({ answer }) => assert.deepEqual([answer.ok, answer.commits], [true, []]) },
  "over 16 KiB": { request: op("log", { n: 40 }), setup: bigLog, check: ({ answer }) => assert.deepEqual([answer.truncated, answer.total], [true, 40]) },
  "a subject that is not UTF-8": {
    request: op("log"),
    setup: withRepo((cwd) => {
      fs.writeFileSync(path.join(cwd, "..", "msg"), Buffer.from("caf\xe9 \xff\n", "latin1"));
      git(cwd, "-c", "i18n.commitEncoding=x-none", "commit", "-q", "--allow-empty", "-F", "../msg");
    }),
    check: ({ answer }) => assert.equal(answer.commits[0].subject, "caf\udce9 \udcff"),
  },
  "a subject with the field separator": { request: op("log"), setup: withRepo((cwd) => void git(cwd, "commit", "-q", "--allow-empty", "-m", "a\x1fb")), check: ({ answer }) => assert.equal(answer.commits.length, 1) },
  "an unknown argument": { request: op("log", { limit: 1 }), check: refused("bad_request", /unknown arg limit/) },
  "detached": { request: op("log"), setup: withRepo((cwd) => void git(cwd, "checkout", "-q", "--detach")), check: ok },
  "no repository": { request: op("log"), setup: none, check: refused("not_a_git_repo") },
});

cases("diff_stat", {
  "the work tree, a binary file and a Unicode name": {
    request: op("diff_stat"),
    setup: withRepo((cwd) => {
      commit(cwd, "grün.txt", "1\n");
      write(cwd, "grün.txt", "1\n2\n");
      write(cwd, "tracked.txt", "");
      write(cwd, "bin", "a\0b");
      git(cwd, "add", "bin");
    }),
    check: ({ answer }) => {
      assert.deepEqual(answer.totals, { files: 3, added: 1, deleted: 1 });
      assert.ok(answer.files.some((f: { binary: boolean }) => f.binary));
    },
  },
  "a range": { request: op("diff_stat", { range: "HEAD~2..HEAD" }), setup: history, check: ({ answer }) => assert.equal(answer.totals.files, 2) },
  "a range and a path": { request: op("diff_stat", { range: "HEAD~2", path: "sub" }), setup: history, check: ({ answer }) => assert.equal(answer.totals.files, 1) },
  "names with a newline and a tab": {
    posix: true, request: op("diff_stat"), setup: withRepo((cwd) => {
      refreshIndex(cwd);
      for (const n of ["a\nb", "tab\there"]) { write(cwd, n, "x\n"); git(cwd, "add", "--", n); }
    }),
    check: ({ answer }) => assert.deepEqual(answer.files.map((f: { path: string }) => f.path), ["a\nb", "tab\there"]),
  },
  "no changes": { request: op("diff_stat"), setup: withRepo(refreshIndex), check: ({ answer }) => assert.deepEqual(answer.files, []) },
  "no commits": { request: op("diff_stat"), setup: empty, check: refused("no_commits") },
  "an option as range": { request: op("diff_stat", { range: "HEAD..-x" }), check: refused("bad_request", /option-like/) },
  "an unknown id": { request: op("diff_stat", { range: "0123456789abcdef0123456789abcdef01234567" }), check: refused("unknown_revision") },
  "a blob": { request: op("diff_stat", { range: "HEAD^^" }), check: refused("unknown_revision") },
  "a path outside": { request: op("diff_stat", { path: "../x" }), check: refused("outside_workspace") },
  "a path in .git": { request: op("diff_stat", { path: ".git/config" }), check: refused("inside_git_dir") },
  "an unknown argument": { request: op("diff_stat", { rev: "HEAD" }), check: refused("bad_request") },
  "no repository": { request: op("diff_stat"), setup: none, check: refused("not_a_git_repo") },
});

const side = withRepo((cwd) => {
  git(cwd, "checkout", "-q", "-b", "side/ü");
  git(cwd, "checkout", "-q", "-b", "side/a");
  commit(cwd, "g.txt", "y\n", "side");
});
cases("branch_state", {
  "main, no upstream": { request: op("branch_state"), check: ({ answer }) => assert.deepEqual([answer.branch, answer.upstream, answer.base, answer.mergedIntoBase], ["main", null, "refs/heads/main", true]) },
  "ahead of the base": { request: op("branch_state"), setup: side, check: ({ answer }) => assert.deepEqual([answer.branch, answer.mergedIntoBase, answer.baseAhead, answer.baseBehind], ["side/a", false, 1, 0]) },
  "an upstream, ahead and behind": { request: op("branch_state"), setup: diverged, check: ({ answer }) => assert.deepEqual([answer.upstream, answer.ahead, answer.behind], ["origin/main", 1, 1]) },
  "the default branch of the remote": {
    request: op("branch_state"), setup: (cwd) => { diverged(cwd); git(cwd, "remote", "set-head", "origin", "main"); },
    check: ({ answer }) => assert.equal(answer.base, "refs/remotes/origin/main"),
  },
  "a named branch": { request: op("branch_state", { branch: "main" }), setup: side, check: ({ answer }) => assert.equal(answer.branch, "main") },
  "a branch with a newline at the end": { request: op("branch_state", { branch: "main\n" }) },
  ...Object.fromEntries(["", "-x", "a..b", "side/ü", "a b", "main\n\n", "x".repeat(201), 3].map((branch) => [
    `branch = ${JSON.stringify(branch).slice(0, 20)}`, { request: op("branch_state", { branch }), setup: side, check: refused("bad_request", /plain branch name/) },
  ])),
  "an unknown branch": { request: op("branch_state", { branch: "nope" }), check: refused("unknown_branch") },
  "detached": { request: op("branch_state"), setup: withRepo((cwd) => void git(cwd, "checkout", "-q", "--detach")), check: ({ answer }) => assert.deepEqual([answer.ok, answer.branch], [true, null]) },
  "no commits": { request: op("branch_state"), setup: empty, check: refused("no_commits") },
  "a configured base": { request: op("branch_state", {}, { config: { baseBranch: "main" } }), setup: side, check: ({ answer }) => assert.equal(answer.base, "main") },
  "a whole config": { request: op("branch_state", {}, { config: { safety: { ops: { baseBranch: "main" } } } }), setup: side, check: ({ answer }) => assert.equal(answer.base, "main") },
  "a configured base that is not there": { request: op("branch_state", {}, { config: { baseBranch: "it's" } }), check: ({ answer }) => assert.deepEqual([answer.ok, answer.base], [true, null]) },
  "a blank configured base": { request: op("branch_state", {}, { config: { baseBranch: "  " } }), check: ({ answer }) => assert.equal(answer.base, "refs/heads/main") },
  "a configured base with a NUL": { request: op("branch_state", {}, { config: { baseBranch: "a\0" } }), check: failedWith("ValueError") },
  "no base": {
    request: op("branch_state"), setup: withRepo((cwd) => void git(cwd, "branch", "-m", "trunk")),
    check: ({ answer }) => assert.deepEqual([answer.ok, answer.base, answer.mergedIntoBase], [true, null, null]),
  },
  "a base without a common commit": {
    request: op("branch_state"), setup: withRepo((cwd) => { git(cwd, "checkout", "-q", "--orphan", "other"); git(cwd, "commit", "-q", "-m", "root"); }),
    check: ({ answer }) => assert.deepEqual([answer.mergedIntoBase, answer.baseAhead, answer.baseBehind], [false, 1, 1]),
  },
  "an unknown argument": { request: op("branch_state", { n: 1 }), check: refused("bad_request") },
  "no repository": { request: op("branch_state"), setup: none, check: refused("not_a_git_repo") },
});

cases("the script itself, no wrapper", Object.fromEntries(["status", "log", "diff_stat", "branch_state"].map((name) => [name, { request: op(name), setup: history, unwrapped: true, check: ok }])));

const gitFailed = (text: RegExp): Check => ({ answer }) => {
  assert.deepEqual([answer.ok, answer.error], [false, "git_failed"], JSON.stringify(answer));
  assert.match(answer.message, text);
};
const brokenIndex = withRepo((cwd) => fs.writeFileSync(path.join(cwd, ".git", "index"), "no index"));
/** The commit before the last one of `side` has no object: a walk over the history fails. */
const brokenHistory = withRepo((cwd) => {
  git(cwd, "checkout", "-q", "-b", "side");
  commit(cwd, "f.txt", "a\n", "lost");
  const lost = git(cwd, "rev-parse", "HEAD").trim();
  commit(cwd, "f.txt", "b\n", "last");
  fs.rmSync(path.join(cwd, ".git", "objects", lost.slice(0, 2), lost.slice(2)), { force: true });
});
cases("a damaged repository", {
  status: { request: op("status"), setup: brokenIndex, check: gitFailed(/^git_failed: git status: ./) },
  diff_stat: { request: op("diff_stat"), setup: brokenIndex, check: gitFailed(/^git_failed: git diff: ./) },
  log: { request: op("log"), setup: brokenHistory, check: gitFailed(/^git_failed: git log: ./) },
  branch_state: { request: op("branch_state", undefined, { config: { baseBranch: "main" } }), setup: brokenHistory, check: gitFailed(/^git_failed: git rev-list failed$/) },
});

test("a git whose interpreter is missing is `os_error`", { skip: win && "POSIX scripts" }, async (t) => {
  const bin = mkTestTmp("pf-safeops-bin-");
  t.after(() => rmTestTmp(bin));
  fs.writeFileSync(path.join(bin, "git"), "#!/no/such/interpreter\n", { mode: 0o755 });
  const run = await sameOp(t, { request: op("status"), env: { PATH: bin } });
  if (run) assert.deepEqual([run.answer.ok, run.answer.error], [false, "os_error"]);
});

test("a git that does not answer in time is `timeout`", async (t) => {
  const run = await sameOp(t, {
    request: op("status"),
    patch: { python: `
def late(args, **kw):
    raise subprocess.TimeoutExpired(args, kw["timeout"])
subprocess.run = late`, port: () => ({}) },
    main: (argv, io) => safeOps(argv, { ...io, spawn: () => Promise.resolve({ code: null, stdout: "", stderr: "", timedOut: true }) }),
  });
  if (run) assert.deepEqual([run.answer.ok, run.answer.error], [false, "timeout"]);
});
