// Live parity of `worktree_remove` of safe_ops.py, without and with the archive of `.workflow/`: answer, exit code, files, kinds, modes, link targets, trust store,
// registry and the ordered git calls with the tree at each. The worktree of a case is `../wt` beside the repository, on branch `feat`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import type { RecordRoots } from "../paritykit.ts";
import { main as safeOps } from "../safe-ops.ts";
import { needPython } from "./_parity.ts";
import { git, initRepo, type OpCase, type OpRun, type Patch, sameOp, write } from "./_safeops.ts";
import { buildSubmoduleRig } from "./_submodules.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";
const missing = {
  posix: win && "not on Windows: links need a privilege there, and it has no such entry",
  rights: (win || process.getuid?.() === 0) && "permission bits stop nobody here",
  folded: process.platform === "linux" && "the file system tells letter case apart",
};

type Check = (run: OpRun) => void;
interface Named extends OpCase { check: Check; needs?: keyof typeof missing }
const cases = (group: string, table: Record<string, Named>): void => {
  for (const [name, c] of Object.entries(table)) {
    test(`${group}: ${name}`, { skip: c.needs ? missing[c.needs] : false }, async (t: TestContext) => {
      const run = await sameOp(t, { index: !c.unwrapped, ...c });
      if (!run) return;
      for (const { argv } of run.calls) assert.ok(!argv.some((a) => a === "-f" || a.startsWith("--force")), argv.join(" "));
      c.check(run);
    });
  }
};

const all = (...checks: Check[]): Check => (run) => checks.forEach((c) => c(run));
const removed = (more: Record<string, unknown> = {}): Check => (run) => {
  const { answer } = run;
  assert.deepEqual([answer.ok, answer.action], [true, "worktree_remove"], JSON.stringify(answer));
  for (const [k, v] of Object.entries({ branch: "feat", branchDeleted: true, ...more })) assert.deepEqual(answer[k], v, k);
  assert.deepEqual(below(run, "wt"), []);
};
const refused = (name: string, detail?: RegExp): Check => (run) => {
  assert.deepEqual([run.answer.ok, run.answer.precondition], [false, name], JSON.stringify(run.answer));
  if (detail) assert.match(run.answer.message, detail);
  assert.ok(!subs(run).includes("worktree remove"));
  if (run.calls.length > 0) assert.deepEqual(run.end.filter(([p]) => p.startsWith("wt")), run.calls[0]!.tree.filter(([p]) => p.startsWith("wt")), "nothing of the worktree went");
};
const failed = (name: string, detail?: RegExp): Check => ({ answer }) => {
  assert.deepEqual([answer.ok, answer.error], [false, name], JSON.stringify(answer));
  if (detail) assert.match(answer.message, detail);
};
const paths = (run: OpRun): string[] => run.end.map(([p]) => p);
const below = (run: OpRun, dir: string): string[] => paths(run).filter((p) => p === dir || p.startsWith(`${dir}/`));
const there = (...names: string[]): Check => (run) => names.forEach((n) => assert.ok(paths(run).includes(n), `${n} is missing: ${paths(run).join(" ")}`));
const gone = (...names: string[]): Check => (run) => names.forEach((n) => assert.deepEqual(below(run, n), []));
const subs = (run: OpRun): string[] => run.calls.map((c) => (c.argv[6] === "worktree" ? `worktree ${c.argv[7]}` : c.argv[6]!));
const calls = (...want: string[]): Check => (run) => assert.deepEqual(subs(run), want);
/** Paths that were gone when `git worktree remove` started. */
const goneFirst = (...names: string[]): Check => (run) => {
  const { tree } = run.calls.find((c) => c.argv[7] === "remove")!;
  for (const n of names) assert.ok(!tree.some(([p]) => p === n || p.startsWith(`${n}/`)), `${n} was there`);
};

const ask = (more: Record<string, unknown> = {}, p: unknown = "../wt"): Record<string, unknown> => ({ op: "worktree_remove", cwd: ".", args: { path: p }, ...more });
const config = (...worktreeDisposable: string[]): Record<string, unknown> => ({ config: { worktreeDisposable } });

type Step = (cwd: string, roots: RecordRoots) => void;
const wtOf = (cwd: string): string => path.join(path.dirname(cwd), "wt");
const IGNORE = "*.log\nnode_modules/\njunk/\n.pi/\n";
/** The repository, `first` in it, the worktree, then `then`. */
const tree = (first: Step[], then: Step[], ...add: string[]): Step => (cwd, roots) => {
  initRepo(cwd);
  write(cwd, ".gitignore", IGNORE);
  git(cwd, "commit", "-q", "-a", "-m", "ignore");
  for (const f of first) f(cwd, roots);
  git(cwd, "worktree", "add", "-q", ...(add.length > 0 ? add : ["-b", "feat"]), wtOf(cwd));
  for (const f of then) f(cwd, roots);
};
const wt = (...then: Step[]): Step => tree([], then);
/** The same with a tracked folder `sub`. */
const wtSub = (...then: Step[]): Step => tree([(cwd) => { write(cwd, "sub/t", "t"); git(cwd, "add", "."); git(cwd, "commit", "-q", "-m", "s"); }], then);
const file = (rel: string, text = "x\n"): Step => (cwd) => write(wtOf(cwd), rel, text);
const dir = (rel: string): Step => (cwd) => void fs.mkdirSync(path.join(wtOf(cwd), rel), { recursive: true });
const link = (rel: string, target: string): Step => (cwd) => {
  const at = path.join(wtOf(cwd), rel);
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at);
};
const directoryLink = (target: string, at: string): void => {
  fs.symlinkSync(win ? path.resolve(path.dirname(at), target) : target, at, win ? "junction" : "dir");
};
const fifo = (rel: string): Step => (cwd) => void execFileSync("mkfifo", [path.join(wtOf(cwd), rel)]);
const beside = (rel: string, text = "keep\n"): Step => (cwd) => write(path.dirname(cwd), rel, text);
const inRepo = (...args: string[]): Step => (cwd) => void git(cwd, ...args);
const inTree = (...args: string[]): Step => (cwd) => void git(wtOf(cwd), ...args);
const commit = (rel = "f.txt"): Step => (cwd) => {
  write(wtOf(cwd), rel, `${rel}\n`);
  git(wtOf(cwd), "add", "-f", "--", rel);
  git(wtOf(cwd), "commit", "-q", "-m", rel);
};
const remote: Step = (cwd) => {
  const at = path.join(path.dirname(cwd), "remote.git");
  git(cwd, "init", "-q", "--bare", at);
  git(cwd, "remote", "add", "origin", "../remote.git");
};
const TOP = "rev-parse", LIST = ["config", "config", "worktree list"];
/** The calls of a check that passes with the default base `main` and no origin. */
const CHECKED = [TOP, ...LIST, "status", "status", "rev-parse", "symbolic-ref", "rev-parse", "merge-base", "stash"];

cases("worktree_remove", {
  "a merged worktree with litter": {
    request: ask(), setup: wtSub(file("node_modules/pkg/index.js"), file("dist/a.js"), file(".DS_Store"), file("sub/.DS_Store"), file("sub/build/x")),
    check: all(removed(), calls(...CHECKED, "worktree remove", "branch"), goneFirst("wt/dist", "wt/.DS_Store"), there("cwd/tracked.txt")),
  },
  "a relative cwd below the repository": { request: ask({ cwd: "sub" }, "../../wt"), setup: wt((cwd) => fs.mkdirSync(path.join(cwd, "sub"))), check: removed() },
  "from the worktree itself, by an absolute path": { request: ask({ cwd: "{cwd}/../wt" }, "{cwd}/../wt"), setup: wt(), check: removed() },
  "a cwd without git, an absolute path": { request: ask({ cwd: "../out" }, "{cwd}/../wt"), setup: wt(beside("out/a")), check: removed() },
  "a cwd without git, a relative path": { request: ask({ cwd: "../out" }), setup: wt(beside("out/a")), check: refused("not_a_git_repo") },
  "a cwd without git, an absolute path without git": { request: ask({ cwd: "../out" }, "{cwd}/../other"), setup: wt(beside("out/a"), beside("other/a")), check: refused("not_a_git_repo") },
  "a missing cwd": { request: ask({ cwd: "nope" }), setup: wt(), check: refused("bad_request", /cwd is not a directory/) },
  "a cwd that is no text": { request: ask({ cwd: null }), setup: wt(), check: refused("bad_request") },
  "no path": { request: { op: "worktree_remove", cwd: "." }, setup: wt(), check: refused("bad_request", /non-empty path/) },
  "a blank path": { request: ask({}, "  "), setup: wt(), check: refused("bad_request") },
  "a path with a NUL": { request: ask({}, "../wt\0"), setup: wt(), check: refused("bad_request") },
  "a path that is a number": { request: ask({}, 7), setup: wt(), check: refused("bad_request") },
  "args that are a list": { request: { op: "worktree_remove", cwd: ".", args: ["../wt"] }, setup: wt(), check: refused("bad_request") },
  "the main worktree": { request: ask({}, "."), setup: wt(), check: refused("main_worktree") },
  "the main worktree, asked from the linked one": { request: ask({ cwd: "../wt" }, "../cwd"), setup: wt(), check: refused("main_worktree") },
  "a folder that is no worktree": { request: ask({}, "plain"), setup: wt((cwd) => fs.mkdirSync(path.join(cwd, "plain"))), check: refused("not_linked_worktree") },
  "a folder in the worktree": { request: ask({}, "../wt/sub"), setup: wt(dir("sub")), check: refused("not_linked_worktree") },
  "a missing folder": { request: ask({}, "../nope"), setup: wt(), check: refused("not_linked_worktree") },
  "a worktree whose folder is gone": { request: ask(), setup: wt((cwd) => fs.rmSync(wtOf(cwd), { recursive: true })), check: all(refused("not_linked_worktree"), calls(TOP, "worktree list")) },
  "through a link": { request: ask({}, "../l"), setup: wt((cwd) => fs.symlinkSync("wt", path.join(path.dirname(cwd), "l"))), needs: "posix", check: all(removed(), there("l")) },
  "with other letter case": { request: ask({}, "../WT"), setup: wt(), needs: "folded", check: (run) => assert.equal(run.answer.ok, true) },
  "locked": { request: ask(), setup: wt(inRepo("worktree", "lock", "../wt")), check: refused("worktree_locked") },
  "locked with a reason": { request: ask(), setup: wt(inRepo("worktree", "lock", "--reason", "on a stick", "../wt")), check: refused("worktree_locked") },
  "a changed file": { request: ask(), setup: wt(file("tracked.txt", "two\n")), check: refused("worktree_dirty", /git status is not empty/) },
  "a staged file": { request: ask(), setup: wt(file("n.txt"), inTree("add", "n.txt")), check: refused("worktree_dirty") },
  "a deleted file": { request: ask(), setup: wt((cwd) => fs.rmSync(path.join(wtOf(cwd), "tracked.txt"))), check: refused("worktree_dirty") },
  "a renamed file": { request: ask(), setup: wt(inTree("mv", "tracked.txt", "a.txt")), check: refused("worktree_dirty") },
  "an untracked file": { request: ask(), setup: wt(file("new.txt")), check: refused("worktree_dirty") },
  "an untracked .pi/ containing only tasks (including ignored logs)": {
    request: ask(),
    setup: tree([(cwd) => { write(cwd, ".gitignore", "*.log\n"); git(cwd, "commit", "-qam", "ignore logs only"); }],
      [file(".pi/tasks/s-1/output"), file(".pi/tasks/s-1/ignored.log")]),
    check: all(removed(), calls(...CHECKED, "worktree remove", "branch"), goneFirst("wt/.pi/tasks"), (run) => {
      const { tree } = run.calls.find((c) => c.argv[7] === "remove")!;
      assert.ok(tree.some(([p]) => p === "wt/.pi"), "only tasks is removed before Git runs");
    }),
  },
  "an untracked folder": { request: ask(), setup: wt(file("new/a.txt"), file("dist/a.js")), check: all(refused("worktree_dirty"), there("wt/dist/a.js")) },
  "untracked litter that holds a repository": { request: ask(), setup: wt((cwd) => { fs.mkdirSync(path.join(wtOf(cwd), "dist")); initRepo(path.join(wtOf(cwd), "dist")); }), check: all(refused("worktree_dirty", /holds a nested repository: dist\//), there("wt/dist/.git")) },
  "a broken .git file of the worktree": { request: ask(), setup: wt((cwd) => { fs.rmSync(path.join(wtOf(cwd), ".git")); file(".git", "gitdir: nowhere\n")(cwd, {} as RecordRoots); }), check: refused("worktree_dirty", /git status failed/) },
  "an ignored file": { request: ask(), setup: wt(file("results.log"), file("junk/a"), file("junk/node_modules/b")), check: refused("ignored_files", /outside safety\.ops\.worktreeDisposable: (junk\/a|results\.log)\)/) },
  "an ignored file the config allows": { request: ask(config("*.log")), setup: wt(file("results.log")), check: removed() },
  "a whole config": { request: ask({ config: { safety: { ops: { worktreeDisposable: ["*.log"] } } } }), setup: wt(file("results.log")), check: removed() },
  "no disposable names": { request: ask(config()), setup: wt(file("node_modules/a")), check: refused("ignored_files") },
  "an ignored folder with only litter": { request: ask(), setup: wt(file("junk/node_modules/b"), dir("junk/empty")), check: removed() },
  "an ignored repository in litter": { request: ask(), setup: wt((cwd) => { fs.mkdirSync(path.join(wtOf(cwd), "node_modules/p"), { recursive: true }); initRepo(path.join(wtOf(cwd), "node_modules/p")); }), check: removed() },
  "links with the name of a folder": {
    request: ask(), setup: tree([(cwd) => { write(cwd, ".gitignore", "node_modules\n"); write(cwd, "sub/t", "t"); git(cwd, "add", "."); git(cwd, "commit", "-q", "-m", "i"); }], [link("node_modules", "../deps"), link("dist", "../deps"), link("sub/build", "../../deps"), beside("deps/keep")]),
    needs: "posix", check: all(removed(), goneFirst("wt/node_modules", "wt/dist", "wt/sub/build"), there("deps/keep")),
  },
  "a dangling link with the name of a folder": { request: ask(), setup: wt(link("dist", "nowhere")), needs: "posix", check: removed() },
  "links inside litter": { request: ask(), setup: wt(file("dist/a"), link("dist/l", "../../deps"), link("dist/f", "../../deps/keep"), beside("deps/keep")), needs: "posix", check: all(removed(), there("deps/keep")) },
  "a link of another name": { request: ask(), setup: wt(link("other", "../deps"), beside("deps/keep")), needs: "posix", check: refused("worktree_dirty") },
  "a pipe in litter": { request: ask(), setup: wt(dir("dist"), fifo("dist/p")), needs: "posix", check: removed() },
  "names git quotes": { request: ask(config("ü*/", "a b/", "q\"/")), setup: wt(file("ü 😀/a"), file("a b/c"), ...(win ? [] : [file("q\"/d")])), check: removed() },
  "litter below a tracked folder": { request: ask(), setup: wtSub(file("sub/dist/a"), file("sub/__pycache__/b")), check: removed() },

  "detached at a merged commit": { request: ask(), setup: tree([], [], "--detach"), check: all(removed({ branch: null, branchDeleted: false }), calls(...CHECKED, "worktree remove")) },
  "detached with a commit of its own": { request: ask(), setup: tree([], [commit()], "--detach"), check: refused("not_merged") },
  "an unmerged commit": { request: ask(), setup: wt(commit()), check: refused("not_merged", /neither merged into refs\/heads\/main/) },
  "a commit that the base has": { request: ask(), setup: wt(commit(), inRepo("merge", "-q", "--ff-only", "feat")), check: removed() },
  "a branch without a commit": { request: ask(), setup: wt(inTree("checkout", "-q", "--orphan", "feat2"), inTree("rm", "-r", "-q", "-f", ".")), check: refused("not_merged", /no HEAD commit/) },
  "a commit in its upstream": { request: ask(), setup: tree([remote], [commit(), inTree("push", "-q", "-u", "origin", "feat")]), check: removed() },
  "a commit its upstream lacks": { request: ask(), setup: tree([remote], [commit(), inTree("push", "-q", "-u", "origin", "feat"), commit("g.txt")]), check: refused("not_merged") },
  "an upstream, but the branch is not merged into HEAD": { request: ask(), setup: tree([remote, inRepo("push", "-q", "-u", "origin", "main")], [commit(), inTree("push", "-q", "-u", "origin", "feat"), inTree("reset", "-q", "--hard", "HEAD~1"), commit("h.txt"), inTree("push", "-q", "-f", "origin", "feat")]), check: removed() },
  "a named base": { request: ask({ config: { baseBranch: "dev" } }), setup: wt(commit(), inRepo("branch", "dev", "feat")), check: (run) => assert.deepEqual([run.answer.ok, run.answer.branchDeleted, /not fully merged/.test(run.answer.branchMessage)], [true, false, true]) },
  "an unknown base": { request: ask({ config: { baseBranch: "no-such" } }), setup: wt(), check: refused("base_branch_unknown") },
  "a contained ref": { request: ask({ containRefs: ["refs/heads/x", "refs/remotes/o/nope", "refs/remotes/o/y"] }), setup: wt(commit(), inTree("update-ref", "refs/remotes/o/y", "HEAD")), check: (run) => assert.deepEqual([run.answer.ok, run.answer.branchDeleted], [true, false]) },
  "contained refs that do not count": {
    request: ask({ containRefs: ["refs/heads/feat", "refs/remotes/o/blob", "refs/remotes/o/y^", "refs/remotes/o/old"] }),
    setup: wt(commit(), inTree("update-ref", "refs/heads/z/y", "HEAD"), (cwd) => { git(cwd, "update-ref", "refs/remotes/o/blob", git(cwd, "rev-parse", "HEAD:tracked.txt").trim()); git(cwd, "update-ref", "refs/remotes/o/old", "HEAD"); }), check: refused("not_merged"),
  },
  "a contained ref never counts for a detached worktree": { request: ask({ containRefs: ["refs/remotes/o/y"] }), setup: tree([], [commit(), inTree("update-ref", "refs/remotes/o/y", "HEAD")], "--detach"), check: refused("not_merged") },
  "contained refs that are no list": { request: ask({ containRefs: "refs/remotes/o/y" }), setup: wt(), check: refused("bad_request", /containRefs/) },
  "contained refs with a number": { request: ask({ containRefs: [1] }), setup: wt(), check: refused("bad_request", /containRefs/) },
  "a stash of the branch": { request: ask(), setup: wt(file("tracked.txt", "two\n"), inTree("stash", "push", "-q", "-m", "mine")), check: refused("stash_references_branch") },
  "a stash of another branch at the same commit": { request: ask(), setup: wt((cwd) => { write(cwd, "tracked.txt", "two\n"); git(cwd, "stash"); }), check: refused("stash_references_branch") },
  "a stash of another branch at another commit": { request: ask(), setup: wt((cwd) => { write(cwd, "b", "b"); git(cwd, "add", "b"); git(cwd, "commit", "-q", "-m", "b"); write(cwd, "tracked.txt", "two\n"); git(cwd, "stash"); }), check: removed() },
  "a branch checked out twice stays": {
    request: ask(), setup: wt((cwd) => { git(cwd, "worktree", "add", "-q", "-f", "../wt2", "feat"); }),
    check: (run) => assert.deepEqual([run.answer.ok, run.answer.branchDeleted, typeof run.answer.branchMessage], [true, false, "string"]),
  },
  "a branch with a slash and its config": { request: ask(), setup: tree([remote], [commit(), inTree("push", "-q", "-u", "origin", "feat/a-b")], "-b", "feat/a-b"), check: removed({ branch: "feat/a-b" }) },
  "unwrapped": { request: ask(), setup: wt(file("node_modules/a")), unwrapped: true, check: ({ answer }) => assert.equal(answer.branchDeleted, true) },

  "another clone of the same project": {
    request: ask({}, "{cwd}/../wt"), setup: (cwd) => { const other = path.join(path.dirname(cwd), "other"); fs.mkdirSync(other); initRepo(other); git(other, "remote", "add", "origin", "https://x.invalid/p"); git(other, "worktree", "add", "-q", "-b", "feat", wtOf(cwd)); initRepo(cwd); git(cwd, "remote", "add", "origin", "https://x.invalid/p"); },
    check: all(removed(), there("other/tracked.txt")),
  },
  "a clone of another project": {
    request: ask({}, "{cwd}/../wt"), setup: (cwd) => { const other = path.join(path.dirname(cwd), "other"); fs.mkdirSync(other); initRepo(other); git(other, "remote", "add", "origin", "https://x.invalid/q"); git(other, "worktree", "add", "-q", "-b", "feat", wtOf(cwd)); initRepo(cwd); git(cwd, "remote", "add", "origin", "https://x.invalid/p"); },
    check: refused("not_linked_worktree"),
  },
  "a folder without git in a repository without an origin": { request: ask({}, "../plain"), setup: wt(beside("plain/a")), check: refused("not_linked_worktree") },
});

const shaOf = (cwd: string, rev = "feat"): string => git(cwd, "rev-parse", rev).trim();
/** Same dates and content on both sides and in this file: the id of the commit of `commit()` is known only after the setup, so a trial repository gives it. */
let trial: string | undefined;
const featSha = (): string => {
  if (trial) return trial;
  const top = mkTestTmp("pf-trial-");
  try {
    const cwd = path.join(top, "cwd");
    fs.mkdirSync(cwd);
    wt(commit())(cwd, {} as RecordRoots);
    return trial = shaOf(cwd);
  } finally {
    rmTestTmp(top);
  }
};
const verified = (more: Record<string, unknown> = {}): Record<string, unknown> => ask({ verifiedMerged: "<sha>", verifiedBranch: "feat", ...more });
const withSha = (request: Record<string, unknown>): string => JSON.stringify(request).replaceAll("<sha>", () => featSha());

cases("worktree_remove, verified merge", {
  "a squash merge": { request: withSha(verified()), setup: tree([remote], [commit(), inTree("push", "-q", "-u", "origin", "feat"), inRepo("update-ref", "-d", "refs/remotes/origin/feat")]), check: all(removed(), (run) => assert.deepEqual(subs(run).slice(-3), ["worktree remove", "update-ref", "config"])) },
  "without a config section": { request: withSha(verified()), setup: wt(commit()), check: removed() },
  "a sha that is a number": { request: ask({ verifiedMerged: 5, verifiedBranch: "feat" }), setup: wt(commit()), check: refused("bad_request", /must be a commit sha/) },
  "a sha with a newline": { request: withSha(verified({ verifiedMerged: "<sha>\n" })), setup: wt(commit()), check: refused("bad_request") },
  "a short sha": { request: ask({ verifiedMerged: "abc", verifiedBranch: "feat" }), setup: wt(commit()), check: refused("bad_request") },
  "an empty sha is none": { request: verified({ verifiedMerged: "" }), setup: wt(commit()), check: refused("not_merged") },
  "an empty list as sha is none": { request: verified({ verifiedMerged: [] }), setup: wt(), check: removed() },
  "no branch": { request: withSha(ask({ verifiedMerged: "<sha>" })), setup: wt(commit()), check: refused("bad_request", /needs verifiedBranch/) },
  "another branch": { request: withSha(verified({ verifiedBranch: "other" })), setup: wt(commit()), check: refused("branch_mismatch") },
  "a detached worktree": { request: withSha(verified()), setup: tree([], [commit()], "--detach"), check: refused("default_branch") },
  "the default branch": { request: withSha(verified({ verifiedBranch: "feat", config: { baseBranch: "feat" } })), setup: wt(commit()), check: refused("default_branch") },
  "the default branch of the remote": { request: withSha(verified()), setup: wt(commit(), inRepo("update-ref", "refs/remotes/origin/feat", "main"), inRepo("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/feat")), check: refused("default_branch") },
  "a moved head": { request: withSha(verified()), setup: wt(commit(), commit("g.txt")), check: refused("verified_merged_stale") },
  "a dirty tree": { request: withSha(verified()), setup: wt(commit(), file("n")), check: refused("worktree_dirty") },
  "keys in args do not count": { request: withSha({ op: "worktree_remove", cwd: ".", args: { path: "../wt", verifiedMerged: "<sha>", verifiedBranch: "feat", workflowArchive: "{cwd}/arch", containRefs: ["refs/heads/feat"] } }), setup: wt(commit()), check: refused("not_merged") },
});

/** The agent folder of each side: a trust entry of `trusted` paths and a registry that says who added it. */
const trust = (recorded: boolean, value: unknown = true): Step => (cwd, roots) => {
  const adir = roots.agentDir;
  const real = fs.realpathSync.native(wtOf(cwd));
  write(adir, "trust.json", JSON.stringify({ [real]: value, [path.dirname(real)]: true }));
  write(adir, "pi-foreman/state/sessions.json", JSON.stringify({ version: 1, sessions: [{ id: "a", ...(recorded ? { trusted: real } : {}) }, { id: "b" }] }));
};

cases("worktree_remove, trust", {
  "an entry pi-foreman added goes": { request: ask(), setup: wt(trust(true)), check: removed() },
  "an entry of the user stays": { request: ask(), setup: wt(trust(false)), check: removed() },
  "a recorded entry that is false stays": { request: ask(), setup: wt(trust(true, false)), check: removed() },
  "a broken store stops nothing": { request: ask(), setup: wt(trust(true), (_cwd, roots) => write(roots.agentDir, "trust.json", "{")), check: removed() },
  "a refused removal keeps the entry": { request: ask(), setup: wt(trust(true), file("n")), check: refused("worktree_dirty") },
});

/** The mode `bits` for `rel` of the worktree while the operation runs. */
const locked = (rel: string, bits: number): Patch => {
  let before = 0;
  return {
    python: `
closed = os.path.join(top, "wt", *${JSON.stringify(rel.split("/"))})
atexit.register(os.chmod, closed, stat.S_IMODE(os.lstat(closed).st_mode))
os.chmod(closed, ${bits})`,
    port: (_root, cwd) => {
      before = fs.lstatSync(path.join(wtOf(cwd), rel)).mode & 0o7777;
      fs.chmodSync(path.join(wtOf(cwd), rel), bits);
      return {};
    },
    portEnd: (cwd) => fs.chmodSync(path.join(wtOf(cwd), rel), before),
  };
};

const arch = (more: Record<string, unknown> = {}, dest = "{cwd}/../arch/w"): Record<string, unknown> => ask({ workflowArchive: dest, ...more });
const archived = (files: number, ...names: string[]): Check => all(removed(), there(...names.map((n) => `arch/w/${n}`)), (run) => assert.equal(run.answer.workflowArchive.files, files), goneFirst("wt/.workflow"));
const old = (rel: string): Step => (cwd) => fs.utimesSync(path.join(wtOf(cwd), rel), 1_000_000_000, 1_000_000_000.25);
const ignoreNotes: Step = (cwd) => { write(cwd, ".gitignore", `${IGNORE}.workflow/\n`); git(cwd, "commit", "-q", "-a", "-m", "notes"); };

cases("worktree_remove with an archive", {
  "untracked notes": { request: arch(), setup: wt(file(".workflow/LEDGER.md", "l"), file(".workflow/scratch/ü.md", "u"), dir(".workflow/none"), old(".workflow/LEDGER.md")), check: archived(2, "LEDGER.md", "scratch/ü.md") },
  "ignored notes": { request: arch(), setup: tree([ignoreNotes], [file(".workflow/LEDGER.md", "l")]), check: archived(1, "LEDGER.md") },
  "an empty notes folder": { request: arch(), setup: wt(dir(".workflow")), check: archived(0) },
  "no notes folder": { request: arch(), setup: wt(), check: all(removed({ workflowArchive: undefined }), gone("arch")) },
  "a notes folder with disposable names only": { request: arch(), setup: tree([ignoreNotes], [file(".workflow/node_modules/a")]), check: archived(1, "node_modules/a") },
  "notes without an archive": { request: ask(), setup: wt(file(".workflow/a")), check: refused("worktree_dirty") },
  "ignored notes without an archive": { request: ask(), setup: tree([ignoreNotes], [file(".workflow/a")]), check: refused("ignored_files", /\.workflow\/a/) },
  "tracked notes": { request: arch(), setup: tree([(cwd) => { write(cwd, ".workflow/t", "t"); git(cwd, "add", "."); git(cwd, "commit", "-q", "-m", "t"); }], []), check: all(removed({ workflowArchive: undefined }), gone("arch")) },
  "tracked notes and an untracked one": { request: arch(), setup: tree([(cwd) => { write(cwd, ".workflow/t", "t"); git(cwd, "add", "."); git(cwd, "commit", "-q", "-m", "t"); }], [file(".workflow/u")]), check: refused("worktree_dirty") },
  "notes with other letter case": { request: arch(), setup: wt(file(".Workflow/a")), check: refused("worktree_dirty") },
  "a notes file": { request: arch(), setup: wt(file(".workflow")), check: refused("worktree_dirty") },
  "a notes link": { request: arch(), setup: wt(link(".workflow", "../deps"), beside("deps/keep")), needs: "posix", check: refused("worktree_dirty") },
  "an ignored notes link": { request: arch(), setup: tree([(cwd) => { write(cwd, ".gitignore", ".workflow\n"); git(cwd, "commit", "-q", "-a", "-m", "n"); }], [link(".workflow", "../deps"), beside("deps/keep")]), needs: "posix", check: (run) => { assert.equal(run.answer.ok, false); there("deps/keep", "wt/.workflow")(run); } },
  "a repository in the notes": { request: arch(), setup: wt((cwd) => { fs.mkdirSync(path.join(wtOf(cwd), ".workflow/r"), { recursive: true }); initRepo(path.join(wtOf(cwd), ".workflow/r")); }, file(".workflow/a")), check: refused("worktree_dirty", /nested repository: \.workflow\//) },
  "folders that are left out": { request: arch(), setup: wt(file(".workflow/a"), file(".workflow/closed/b"), file(".workflow/archive/c")), check: all(refused("worktree_dirty", /left out: .*closed\/ \(other rounds\).*; nothing was removed/), there("arch/w/a")) },
  "a link in the notes": { request: arch(), setup: wt(file(".workflow/a"), link(".workflow/l", "a")), needs: "posix", check: refused("worktree_dirty", /left out: 1 links/) },
  "a pipe in the notes": { request: arch(), setup: wt(file(".workflow/a"), fifo(".workflow/p")), needs: "posix", check: archived(1, "a") },
  "a file over the limit": { request: arch(), setup: wt(file(".workflow/big"), file(".workflow/a"), (cwd) => fs.truncateSync(path.join(wtOf(cwd), ".workflow/big"), 64 * 1024 * 1024 + 1)), check: refused("worktree_dirty", /1 files over the 64 MiB cap: big/) },
  "a regular disposable file above its sub-cap is named in the archive result": {
    request: arch(config("cache/")), setup: wt(file(".workflow/note"), file(".workflow/cache/large"), (cwd) => fs.truncateSync(path.join(wtOf(cwd), ".workflow/cache/large"), 16 * 1024 * 1024 + 1)),
    check: (run) => { archived(1, "note")(run); gone("arch/w/cache")(run); assert.deepEqual(run.answer.workflowArchive.leftOutDisposable, [".workflow/cache/large"]); assert.equal(run.answer.workflowArchive.leftOutDisposableMore, 0); },
  },
  "custom disposable archive omissions are sorted and bounded": {
    request: arch(config("cache/")), setup: wt(file(".workflow/note"), beside("deps/keep"), dir(".workflow/cache"), (cwd) => {
      for (const n of ["z", "d", "a\u202e", "b", "c"]) directoryLink("../../../deps", path.join(wtOf(cwd), ".workflow/cache", n));
    }),
    check: (run) => { archived(1, "note")(run); there("deps/keep")(run); assert.deepEqual(run.answer.workflowArchive.leftOutDisposable, [".workflow/cache/a?", ".workflow/cache/b", ".workflow/cache/c"]); assert.equal(run.answer.workflowArchive.leftOutDisposableMore, 2); },
  },
  "a link named for a disposable folder is not exempt in the archive": {
    request: arch(config("cache/")), setup: wt(file(".workflow/note"), beside("deps/keep"), (cwd) => directoryLink("../../deps", path.join(wtOf(cwd), ".workflow/cache"))),
    check: all(refused("worktree_dirty", /left out: 1 links/), there("deps/keep", "wt/.workflow/cache")),
  },
  "a disposable file blocked by a destination link still stops removal": {
    request: arch(config("cache/")),
    setup: wt(file(".workflow/cache/a"), beside("deps/keep"), beside("arch/w/plain"), (cwd) => directoryLink("../../deps", path.join(path.dirname(cwd), "arch/w/cache"))),
    check: all(refused("worktree_dirty", /archive path holds a link/), there("wt/.workflow/cache/a", "deps/keep")),
  },
  "a file nobody may read": { request: arch(), setup: wt(file(".workflow/a")), needs: "rights", patch: locked(".workflow/a", 0o200), check: (run) => assert.match(run.answer.message, /the \.workflow\/ archive failed: Permission denied/) },
  "a relative archive": { request: arch({}, "arch"), setup: wt(file(".workflow/a")), check: refused("bad_request", /absolute path outside/) },
  "an archive in the worktree": { request: arch({}, "{cwd}/../wt/arch"), setup: wt(file(".workflow/a")), check: refused("bad_request", /absolute path outside/) },
  ...Object.fromEntries(["", "/", "/.workflow/.."].map((suffix) => [`the worktree itself as archive (${suffix || "plain"})`, {
    request: arch({}, `{cwd}/../wt${suffix}`), setup: wt(file(".workflow/notes.log")),
    check: all(refused("bad_request", /workflowArchive must be an absolute path outside the worktree/), gone("wt/notes.log")),
  } satisfies Named])),
  "a note that is the same file as its copy": { request: arch(), setup: wt(file(".workflow/a"), (cwd) => { write(cwd, "../arch/w/b", ""); fs.linkSync(path.join(wtOf(cwd), ".workflow/a"), path.join(cwd, "../arch/w/a")); }), check: all(refused("worktree_dirty", /archive failed: SameFileError/), there("arch/w/a")) },
  "an archive in the notes": { request: arch({}, "{cwd}/../wt/.workflow/arch"), setup: wt(file(".workflow/a")), check: refused("bad_request") },
  "an archive that is a link": { request: arch({}, "{cwd}/../l"), setup: wt(file(".workflow/a"), beside("real/x"), (cwd) => fs.symlinkSync("real", path.join(path.dirname(cwd), "l"))), needs: "posix", check: refused("bad_request", /is a link/) },
  "an archive below a link": { request: arch({}, "{cwd}/../l/w"), setup: wt(file(".workflow/a"), beside("real/x"), (cwd) => fs.symlinkSync("real", path.join(path.dirname(cwd), "l"))), needs: "posix", check: refused("bad_request", /is a link/) },
  "an archive below a file": { request: arch({}, "{cwd}/../f/w"), setup: wt(file(".workflow/a"), beside("f")), check: refused("worktree_dirty", /archive failed: /) },
  "an archive that is a file": { request: arch({}, "{cwd}/../f"), setup: wt(file(".workflow/a"), beside("f")), check: refused("worktree_dirty", /archive failed: /) },
  "an archive that is there": { request: arch(), setup: wt(file(".workflow/a", "new"), beside("arch/w/a", "old and longer"), beside("arch/w/other")), check: archived(1, "a", "other") },
  "a link in the archive": { request: arch(), setup: wt(file(".workflow/a", "new"), beside("arch/w/x"), beside("deps/keep"), (cwd) => fs.symlinkSync("../../deps/keep", path.join(path.dirname(cwd), "arch/w/a"))), needs: "posix", check: refused("worktree_dirty", /archive path holds a link/) },
  "an archive that is empty text": { request: arch({}, ""), setup: wt(), check: refused("bad_request", /must be a folder path/) },
  "an archive that is a number": { request: ask({ workflowArchive: 1 }), setup: wt(), check: refused("bad_request") },
  "unmerged with notes: no archive is written": { request: arch(), setup: wt(commit(), file(".workflow/a")), check: all(refused("not_merged"), gone("arch")) },
  "a verified merge": { request: withSha(arch({ verifiedMerged: "<sha>", verifiedBranch: "feat" })), setup: wt(commit(), file(".workflow/a")), check: archived(1, "a") },
  "a stale verified merge: no archive is written": { request: withSha(arch({ verifiedMerged: "<sha>", verifiedBranch: "feat" })), setup: wt(commit(), commit("g"), file(".workflow/a")), check: all(refused("verified_merged_stale"), gone("arch")) },
  "detached": { request: arch(), setup: tree([], [file(".workflow/a")], "--detach"), check: all((run) => assert.equal(run.answer.branch, null), there("arch/w/a"), gone("wt")) },
});

/** Runs a change once, when git is asked for `sub` the `nth` time (both sides see the same tree). */
const atGit = (sub: string, nth: number, python: string, port: (top: string) => void): Pick<OpCase, "patch" | "atGit"> => ({
  patch: { python: `
inner = subprocess.run
seen = [0]
def patched(args, **kw):
    if args[7] == ${JSON.stringify(sub)}:
        seen[0] += 1
        if seen[0] == ${nth}:
            try:
                ${python}
            except Exception as e:
                note({"hookError": f"Python git {args[7]} hook #{seen[0]} failed: {type(e).__name__}: {e}"})
                raise
    return inner(args, **kw)
subprocess.run = patched`, port: () => ({}) },
  atGit: (args, top, state) => {
    if (args[6] === sub && ++state.n === nth) port(top);
  },
});
// Git for Windows hides a worktree's .git file, so a truncating open is denied.
const put = (rel: string, text = "late"): [string, (top: string) => void] => [
  `from pathlib import Path; p = Path(top, *${JSON.stringify(rel.split("/"))}); p.unlink(missing_ok=True); p.write_text(${JSON.stringify(text)}, encoding="utf-8")`,
  (top) => {
    const p = path.join(top, ...rel.split("/"));
    fs.rmSync(p, { force: true });
    fs.writeFileSync(p, text);
  },
];
/** Recreate what Git left behind after the real removal, with optional file calls patched during cleanup. */
const afterRemove = (python: string, port: (top: string) => void, patch?: Patch): Pick<OpCase, "patch" | "afterGit"> => ({
  patch: { python: `
${patch?.python ?? ""}
inner = subprocess.run
def patched(args, **kw):
    out = inner(args, **kw)
    if args[7:9] == ["worktree", "remove"] and out.returncode == 0:
        try:
            ${python}
        except Exception as e:
            note({"hookError": f"Python after worktree remove: {type(e).__name__}: {e}"})
            raise
    return out
subprocess.run = patched`, port: patch?.port ?? (() => ({})) },
  afterGit: (args, top) => { if (args[6] === "worktree" && args[7] === "remove") port(top); },
});

const piSettings = '{"packages":[".."]}';
const piOverride = '{"themes":[],"skills":[],"source":"npm:package","prompts":[],"extensions":[]}';
const settingsPath = ".pi/settings.json";
cases("worktree_remove, generated settings", {
  "the exact setup package": { request: ask(), setup: wt(file(settingsPath, piSettings)), check: all(removed(), (run) => assert.ok(run.calls.find((c) => c.argv[7] === "remove")!.tree.some(([p]) => p === `wt/${settingsPath}`))) },
  "setup with source override and 64 KiB": { request: ask(), setup: wt(file(settingsPath, `{"packages":["..",${piOverride}]}\r\n`.padEnd(64 * 1024, " "))), check: removed() },
  "setup with another ignored file": { request: ask(), setup: wt(file(settingsPath, piSettings), file(".pi/extra")), check: refused("ignored_files", /\.pi\/extra/) },
  "a nonempty override list is not the generated shape": { request: ask(), setup: wt(file(settingsPath, `{"packages":["..",${piOverride.replace('"themes":[]', '"themes":[true]')} ]}`)), check: refused("ignored_files", /\.pi\/settings\.json/) },
  "settings growing after lstat are kept": { request: ask(), setup: wt(file(settingsPath, piSettings)), patch: {
    python: `
import builtins
real_open = builtins.open
def growing(p, mode="r", *a, **kw):
    if mode == "rb" and str(p).endswith("settings.json") and sys._getframe(1).f_code.co_name == "_generated_pi_settings":
        with real_open(p, "ab") as f: f.write(b" " * (64 * 1024))
    return real_open(p, mode, *a, **kw)
builtins.open = growing`,
    port: (root, cwd) => ({ readPrefix: (p, limit) => {
      if (p === path.join(wtOf(cwd), settingsPath)) fs.appendFileSync(p, " ".repeat(64 * 1024));
      return root.readPrefix!(p, limit);
    } }),
  }, check: refused2("ignored_files", /\.pi\/settings\.json/) },
});

const remains = (detail: RegExp): Check => all(failed("worktree_remains", detail), (run) => {
  assert.ok(subs(run).includes("worktree remove"));
  assert.ok(!run.end.some(([p]) => p === "wt/.git"));
});
const leftoverFile = `os.makedirs(os.path.join(top, "wt", "nested")); open(os.path.join(top, "wt", "nested", "keep"), "wb").write(b"keep")`;
const putLeftoverFile = (top: string): void => write(top, "wt/nested/keep", "keep");
const leftoverDir = `os.makedirs(os.path.join(top, "wt", "child"))`;
const putLeftoverDir = (top: string): void => { fs.mkdirSync(path.join(top, "wt/child"), { recursive: true }); };
const branchSpawnError = afterRemove(leftoverFile, putLeftoverFile, {
  python: `
recorded = subprocess.run
def branch_error(args, **kw):
    if args[7:9] == ["branch", "-d"]: raise subprocess.TimeoutExpired(args, kw["timeout"])
    return recorded(args, **kw)
subprocess.run = branch_error`, port: () => ({}),
});
cases("worktree_remove, after Git succeeds", {
  "empty parents are removed before the branch": {
    request: ask(), setup: wt(), ...afterRemove(`os.makedirs(os.path.join(top, "wt", "outer", "inner")); os.mkdir(os.path.join(top, "wt", "empty"))`,
      (top) => { fs.mkdirSync(path.join(top, "wt/outer/inner"), { recursive: true }); fs.mkdirSync(path.join(top, "wt/empty")); }), check: removed(),
  },
  "four leftover names keep the folder, with only three reported": {
    request: ask(), setup: wt(beside("deps/keep")), ...afterRemove(`from pathlib import Path; root = Path(top, "wt"); (root / "a").mkdir(parents=True); [(root / rel).write_bytes(b"keep") for rel in ("z", "a/d", "a/c", "b")]; (root / "empty").mkdir()`,
      (top) => { for (const rel of ["z", "a/d", "a/c", "b"]) write(top, `wt/${rel}`, "keep"); fs.mkdirSync(path.join(top, "wt/empty")); }),
    check: all(remains(/remaining: a\/c, a\/d, b\); you can delete the folder by hand$/), there("wt/a/d", "wt/z", "deps/keep"), gone("wt/empty"), (run) => assert.equal(subs(run).at(-1), "branch")),
  },
  "a symlink and its target stay": {
    request: ask(), setup: wt(beside("deps/keep")), needs: "posix",
    ...afterRemove(`os.mkdir(os.path.join(top, "wt")); os.symlink("../deps", os.path.join(top, "wt", "link"))`,
      (top) => { fs.mkdirSync(path.join(top, "wt")); fs.symlinkSync("../deps", path.join(top, "wt/link")); }),
    check: all(remains(/remaining: link\)/), there("wt/link", "deps/keep")),
  },
  "a branch whose ref is locked is not deleted": {
    request: ask(), setup: wt(), ...afterRemove(`${leftoverFile}; open(os.path.join(here, ".git", "refs", "heads", "feat.lock"), "wb").close()`,
      (top) => { putLeftoverFile(top); write(top, "cwd/.git/refs/heads/feat.lock", ""); }),
    check: all(remains(/remaining: nested\/keep\); branch feat was not deleted; you can delete the folder by hand$/), there("wt/nested/keep")),
  },
  "a branch subprocess error means deletion cannot be confirmed": {
    request: ask(), setup: wt(), ...branchSpawnError,
    main: (argv, io) => safeOps(argv, { ...io, spawn: (cmd, args, opts) => args[6] === "branch" && args[7] === "-d" ? Promise.resolve({ code: null, stdout: "", stderr: "", timedOut: true }) : io.spawn(cmd, args, opts) }),
    check: all(remains(/remaining: nested\/keep\); branch feat deletion could not be confirmed; you can delete the folder by hand$/), there("wt/nested/keep")),
  },
  "unreadable paths and failed rmdir stay; unrelated empty folders go": {
    request: ask(), setup: wt(), ...afterRemove(`[(os.makedirs(os.path.join(top, "wt", name))) for name in ("denied", "no-look", "clear", "no-list")]`,
      (top) => { for (const n of ["denied", "no-look", "clear", "no-list"]) fs.mkdirSync(path.join(top, "wt", n), { recursive: true }); }, {
        python: `
real_lstat, real_rmdir, real_list = os.lstat, os.rmdir, os.scandir
def fail_at(real, name):
    def run(p, *a, **kw):
        if str(p).endswith(os.sep + name) and sys._getframe(1).f_code.co_name == "_clear_worktree_leftovers": raise PermissionError("denied")
        return real(p, *a, **kw)
    return run
os.lstat, os.rmdir, os.scandir = fail_at(real_lstat, "no-look"), fail_at(real_rmdir, "denied"), fail_at(real_list, "no-list")`,
        port: (root, cwd) => {
          const deny = (p: string, name: string): void => { if (p === path.join(wtOf(cwd), name)) throw Object.assign(new Error("denied"), { code: "EACCES" }); };
          return {
            lstat: (p) => { deny(p, "no-look"); return root.lstat!(p); },
            scanNames: (p) => { deny(p, "no-list"); return root.scanNames!(p); },
            rmdirEntry: (p, plain, ids) => { deny(p, "denied"); root.rmdirEntry!(p, plain, ids); },
          };
        },
      }), check: all(remains(/remaining: denied, no-list, no-look\)/), there("wt/denied", "wt/no-look", "wt/no-list"), gone("wt/clear")),
  },
  "a directory that vanished at rmdir is already gone": {
    request: ask(), setup: wt(), ...afterRemove(leftoverDir, putLeftoverDir, {
      python: `
real_rmdir = os.rmdir
def vanished(p, *a, **kw):
    if p == os.path.join(top, "wt", "child"): real_rmdir(p)
    return real_rmdir(p, *a, **kw)
os.rmdir = vanished`,
      port: (root, cwd) => ({ rmdirEntry(p, plain, ids) {
        if (p === path.join(wtOf(cwd), "child")) fs.rmdirSync(p);
        root.rmdirEntry!(p, plain, ids);
      } }),
    }), check: removed(),
  },
  "a file swapped in just before rmdir is not deleted": {
    request: ask(), setup: wt(), ...afterRemove(leftoverDir, putLeftoverDir, {
      python: `
real_rmdir = os.rmdir
def swapped(p, *a, **kw):
    if p == os.path.join(top, "wt", "child"):
        real_rmdir(p)
        open(p, "wb").write(b"keep")
    return real_rmdir(p, *a, **kw)
os.rmdir = swapped`,
      port: (root, cwd) => ({ rmdirEntry(p, plain, ids) {
        if (p === path.join(wtOf(cwd), "child")) { fs.rmdirSync(p); fs.writeFileSync(p, "keep"); }
        root.rmdirEntry!(p, plain, ids);
      } }),
    }), check: all(remains(/remaining: child\)/), there("wt/child")),
  },
  "a parent swapped after listing is never traversed for removal": {
    request: ask(), setup: wt(beside("deps/keep"), (cwd) => fs.mkdirSync(path.join(path.dirname(cwd), "deps/child"))),
    ...afterRemove(leftoverDir, putLeftoverDir, {
      python: `
import contextlib
real_scandir = os.scandir
def swapped(p):
    if p != os.path.join(top, "wt") or sys._getframe(1).f_code.co_name != "_clear_worktree_leftovers": return real_scandir(p)
    with real_scandir(p) as scan: entries = list(scan)
    os.rename(p, p + "-original")
    if os.name == "nt":
        import _winapi
        _winapi.CreateJunction(os.path.join(top, "deps"), p)
    else: os.symlink(os.path.join(top, "deps"), p)
    return contextlib.nullcontext(entries)
os.scandir = swapped`,
      port: (root, cwd) => ({ scanNames(p) {
        const entries = root.scanNames!(p);
        if (p === wtOf(cwd)) { fs.renameSync(p, `${p}-original`); fs.symlinkSync(path.join(path.dirname(cwd), "deps"), p, win ? "junction" : "dir"); }
        return entries;
      } }),
    }), check: all(remains(/remaining: child\)/), there("wt-original/child", "deps/child", "deps/keep")),
  },
});

cases("worktree_remove, coverage of post-Git errors", {
  "a listed parent that vanishes cannot be traversed": {
    request: ask(), setup: wt(), ...afterRemove(leftoverDir, putLeftoverDir, {
      python: `
import contextlib
real_scandir = os.scandir
def moved(p):
    if p != os.path.join(top, "wt") or sys._getframe(1).f_code.co_name != "_clear_worktree_leftovers": return real_scandir(p)
    with real_scandir(p) as scan: entries = list(scan)
    os.rename(p, p + "-moved")
    return contextlib.nullcontext(entries)
os.scandir = moved`,
      port: (root, cwd) => ({ scanNames(p) {
        const entries = root.scanNames!(p);
        if (p === wtOf(cwd)) fs.renameSync(p, `${p}-moved`);
        return entries;
      } }),
    }), check: all(remains(/remaining: child\)/), there("wt-moved/child"), gone("wt")),
  },
  "a final permission error leaves removal unconfirmed": {
    request: ask(), setup: wt(), ...afterRemove(leftoverDir, putLeftoverDir, {
      python: `
real_rmdir, real_lstat = os.rmdir, os.lstat
removed = False
def rmdir(p, *a, **kw):
    global removed
    real_rmdir(p, *a, **kw)
    if p == os.path.join(top, "wt"): removed = True
def lstat(p, *a, **kw):
    if removed and p == os.path.join(top, "wt") and sys._getframe(1).f_code.co_name == "_clear_worktree_leftovers": raise PermissionError("denied")
    return real_lstat(p, *a, **kw)
os.rmdir, os.lstat = rmdir, lstat`,
      port: (root, cwd) => {
        let removed = false;
        return {
          rmdirEntry(p, plain, ids) { root.rmdirEntry!(p, plain, ids); if (p === wtOf(cwd)) removed = true; },
          lstat(p) {
            if (removed && p === wtOf(cwd)) throw Object.assign(new Error("denied"), { code: "EACCES" });
            return root.lstat!(p);
          },
        };
      },
    }), check: all(remains(/folder remains: .*; you can delete the folder by hand$/), gone("wt")),
  },
  "a branch timeout is propagated when no folder remains": {
    request: ask({ containRefs: ["refs/remotes/absent"] }), setup: wt(), ...afterRemove("pass", () => {}, {
      python: `
recorded = subprocess.run
def branch_error(args, **kw):
    if args[7:9] == ["branch", "-d"]: raise subprocess.TimeoutExpired(args, kw["timeout"])
    return recorded(args, **kw)
subprocess.run = branch_error`, port: () => ({}),
    }),
    main: (argv, io) => safeOps(argv, { ...io, spawn: (cmd, args, opts) => args[6] === "branch" && args[7] === "-d" ? Promise.resolve({ code: null, stdout: "", stderr: "", timedOut: true }) : io.spawn(cmd, args, opts) }),
    check: all(failed("timeout"), gone("wt")),
  },
});

test("Windows leftover junction: both remove the link and keep its target", { skip: !win }, async (t) => {
  const run = await sameOp(t, {
    request: ask(), setup: wt(beside("deps/keep")), index: true,
    ...afterRemove(`import _winapi; os.makedirs(os.path.join(top, "wt", "outer")); _winapi.CreateJunction(os.path.join(top, "deps"), os.path.join(top, "wt", "outer", "junction"))`,
      (top) => { fs.mkdirSync(path.join(top, "wt/outer"), { recursive: true }); fs.symlinkSync(path.join(top, "deps"), path.join(top, "wt/outer/junction"), "junction"); }),
  });
  if (run) all(removed(), there("deps/keep"))(run);
});

/** An `os` function that fails for a path that ends in `rel`. */
const fails = (py: string, members: readonly string[], rel: string): Patch => ({
  python: `
real_fail = os.${py}
def failing(p, *a, **kw):
    if str(p).replace(os.sep, "/").endswith(${JSON.stringify(rel)}):
        raise PermissionError(13, "Access is denied" if os.name == "nt" else "Permission denied", p, 5)  # the last one is the WinError, elsewhere ignored
    return real_fail(p, *a, **kw)
os.${py} = failing`,
  port: (root) => Object.fromEntries(members.map((m) => [m, (p: string, ...a: unknown[]) => {
    if (p.replaceAll("\\", "/").endsWith(rel)) throw Object.assign(new Error("EACCES"), { code: "EACCES", syscall: m, path: p });
    return (root[m as keyof typeof root] as (...x: unknown[]) => unknown)(p, ...a);
  }])),
});

test("a failed git hook names the hook and both runtimes", async (t) => {
  if (!(await needPython(t))) return;
  const broken = atGit("worktree", 1, 'raise OSError("broken Python hook")', () => { throw Object.assign(new Error("broken port hook"), { code: "EPERM" }); });
  await assert.rejects(sameOp(t, { request: ask(), setup: tree([remote], []), index: true, ...broken }), {
    message: /Python git worktree hook #1 failed: OSError: broken Python hook\nTypeScript git worktree hook #1 failed: Error: broken port hook/,
  });
});

cases("worktree_remove, races and failures", {
  "git worktree list fails": { request: ask({ cwd: "../wt" }), setup: wt(), ...atGit("worktree", 1, ...put("wt/.git", "no gitdir")), check: refused2("not_a_git_repo", /git worktree list failed: ./) },
  "the list of the other clone fails, that of the own repository counts": { request: ask(), setup: tree([remote], []), ...atGit("worktree", 1, ...put("wt/.git", "no gitdir")), check: all(refused2("worktree_dirty", /git status failed/), (run) => assert.equal(subs(run).filter((c) => c === "worktree list").length, 2)) },
  "git status --ignored fails": { request: ask(), setup: wt(), ...atGit("status", 2, ...put("wt/.git", "no gitdir")), check: refused2("worktree_dirty", /git status --ignored failed/) },
  "the base branch is gone after the check: no branch is the default": {
    request: withSha(verified()), setup: wt(commit()), ...atGit("stash", 1, `os.unlink(os.path.join(here, ".git", "refs", "heads", "main"))`, (top) => fs.unlinkSync(path.join(top, "cwd/.git/refs/heads/main"))), check: removed(),
  },
  "a worktree that nobody may list": { request: arch(), setup: wt(file(".workflow/a")), needs: "rights", patch: locked(".", 0o300), check: all(there("wt"), gone("arch")) },
  "the time of the archive folder cannot be set": { request: arch(), setup: wt(file(".workflow/a")), patch: fails("utime", ["utime"], "arch/w"), check: archived(1, "a") },
  "a file appears after the check: git refuses": { request: ask(), setup: wt(file("dist/a")), ...atGit("worktree", 2, ...put("wt/new.txt")), check: all(failed("git_failed", /git worktree: .*modified or untracked/s), there("wt/new.txt", "wt/tracked.txt"), gone("wt/dist"), (run) => assert.equal(subs(run).at(-1), "worktree remove")) },
  "a tracked file changes after the check: git refuses": { request: ask(), setup: wt(), ...atGit("stash", 1, ...put("wt/tracked.txt")), check: all(failed("git_failed"), there("wt/tracked.txt")) },
  "a lock after the check: git refuses": { request: ask(), setup: wt(), ...atGit("stash", 1, ...put("cwd/.git/worktrees/wt/locked", "why")), check: all(failed("git_failed"), there("wt/tracked.txt")) },
  "litter becomes a repository after the check": { request: ask(), setup: wt(file("dist/a")), ...atGit("stash", 1, ...put("wt/dist/.git", "gitdir: x")), check: all(failed("untracked_nested_repo", /dist\/ holds a nested repository/), there("wt/dist/a", "wt/tracked.txt")) },
  "the folder of litter becomes a link after the check": {
    request: ask(), setup: wtSub(file("sub/dist/a"), beside("deps/dist/keep")), needs: "posix",
    ...atGit("stash", 1, `os.rename(os.path.join(top, "wt", "sub"), os.path.join(top, "moved")); os.symlink("../deps", os.path.join(top, "wt", "sub"))`, (top) => { fs.renameSync(path.join(top, "wt/sub"), path.join(top, "moved")); fs.symlinkSync("../deps", path.join(top, "wt/sub")); }),
    check: all(failed("untracked_outside", /sub\/dist\/ resolves outside the worktree/), there("deps/dist/keep", "wt/tracked.txt")),
  },
  "litter becomes a link after the check": {
    request: ask(), setup: wt(file("dist/a"), beside("deps/keep")), needs: "posix",
    ...atGit("stash", 1, `os.rename(os.path.join(top, "wt", "dist"), os.path.join(top, "moved")); os.symlink("../deps", os.path.join(top, "wt", "dist"))`, (top) => { fs.renameSync(path.join(top, "wt/dist"), path.join(top, "moved")); fs.symlinkSync("../deps", path.join(top, "wt/dist")); }),
    check: all(removed(), there("deps/keep", "moved/a")),
  },
  ...Object.fromEntries(["sub", "sub/dist"].map((swapped) => [`a checked ${swapped} swapped to an outside link before the delete`, {
    request: ask(), setup: wtSub(file("sub/dist/a"), beside("deps/dist/keep"), beside("deps/keep")),
    patch: {
      python: `
source = os.path.join(top, "wt", *${JSON.stringify(swapped.split("/"))})
other = os.path.join(top, "deps"${swapped === "sub/dist" ? ', "dist"' : ""})
real_lexists = os.path.lexists
def lexists(p):
    result = real_lexists(p)
    if p == os.path.join(top, "wt", "sub", "dist", ".git") and sys._getframe(1).f_code.co_name == "delete_untracked":
        os.rename(source, os.path.join(top, "hold"))
        if os.name == "nt":
            import _winapi
            _winapi.CreateJunction(other, source)
        else: os.symlink(other, source, target_is_directory=True)
    return result
os.path.lexists = lexists`,
      port: (root, cwd) => ({ lexists(p) {
        const result = root.lexists!(p);
        if (p === path.join(wtOf(cwd), "sub/dist/.git") && new Error().stack?.includes("deleteUntracked")) {
          const source = path.join(wtOf(cwd), swapped);
          const other = path.join(cwd, "../deps", swapped === "sub/dist" ? "dist" : "");
          fs.renameSync(source, path.join(cwd, "../hold"));
          directoryLink(other, source);
        }
        return result;
      } }),
    },
    check: all(failed("untracked_outside", /sub\/dist\/ changed during the removal/), there("wt/.git", "deps/dist/keep", "deps/keep", swapped === "sub" ? "hold/dist/a" : "hold/a"), calls(...CHECKED)),
  } satisfies Named])),
  "litter under a parent link inside the worktree can still go": {
    request: ask(), setup: wtSub(file("sub/dist/a")),
    ...atGit("stash", 1, `exec(${JSON.stringify(`
source = os.path.join(top, "wt", "sub")
inside = os.path.join(top, "wt", "junk")
os.rename(source, inside)
if os.name == "nt":
    import _winapi
    _winapi.CreateJunction(inside, source)
else: os.symlink(inside, source, target_is_directory=True)`)})`, (top) => {
      const wt = path.join(top, "wt"), sub = path.join(wt, "sub"), inside = path.join(wt, "junk");
      fs.renameSync(sub, inside);
      directoryLink(inside, sub);
    }),
    // Git follows the Windows junction and sees unchanged sub/t; on POSIX it sees a symlink replacing sub.
    check: win
      ? all(removed(), calls(...CHECKED, "worktree remove", "branch"), goneFirst("wt/junk/dist"))
      : all(failed("git_failed"), there("wt/sub", "wt/junk/t"), gone("wt/junk/dist"), calls(...CHECKED, "worktree remove")),
  },
  "litter is gone after the check": { request: ask(), setup: wt(file("dist/a"), file(".DS_Store")), ...atGit("stash", 1, `os.unlink(os.path.join(top, "wt", "dist", "a")); os.rmdir(os.path.join(top, "wt", "dist"))`, (top) => fs.rmSync(path.join(top, "wt/dist"), { recursive: true })), check: removed() },
  "the branch gets a commit after the check: it stays": {
    request: withSha(verified()), setup: wt(commit()), ...atGit("update-ref", 1, `open(os.path.join(here, ".git", "refs", "heads", "feat"), "wb").write(open(os.path.join(here, ".git", "refs", "heads", "main"), "rb").read())`, (top) => fs.copyFileSync(path.join(top, "cwd/.git/refs/heads/main"), path.join(top, "cwd/.git/refs/heads/feat"))),
    check: (run) => assert.deepEqual([run.answer.ok, run.answer.branchDeleted, typeof run.answer.branchMessage, subs(run).at(-1)], [true, false, "string", "update-ref"]),
  },
  "litter that cannot be deleted: the rest stays": { request: ask(), setup: wt(file("build/x"), file("dist/a"), file("target/z")), needs: "rights", patch: locked("dist", 0o555), check: all(failed("os_error", /Permission denied/), there("wt/dist/a", "wt/target/z", "wt/tracked.txt"), gone("wt/build")) },
  "a litter file that cannot be deleted": { request: ask(), setup: wt(file(".DS_Store")), patch: fails("unlink", ["unlink"], "wt/.DS_Store"), check: all(failed("os_error"), there("wt/.DS_Store")) },
  "the notes change while they are copied": { request: arch(), setup: wt(file(".workflow/a"), file(".workflow/b")), patch: {
    python: `
import safe_ops
real_copy = safe_ops._copy_note
def copy_note(a, b, ident):
    out = real_copy(a, b, ident)
    open(a, "a").write("more")
    return out
safe_ops._copy_note = copy_note
runpy.run_path = lambda *a, **kw: sys.exit(safe_ops.main())`,
    port: (root, cwd) => ({ writeFile: (p: string, data: Parameters<typeof root.writeFile>[1]) => { root.writeFile(p, data); const note = path.join(wtOf(cwd), ".workflow", path.basename(p)); if (fs.existsSync(note)) fs.appendFileSync(note, "more"); } }),
  }, check: refused2("worktree_dirty", /changed while it was archived; nothing was removed/) },
  "a note appears after the copy": { request: arch(), setup: wt(file(".workflow/a")), ...atGit("ls-files", 3, ...put("wt/.workflow/new")), check: removed() },
  "the notes become tracked after the check": { request: arch(), setup: wt(file(".workflow/a")), ...atGit("ls-files", 2, `real(["git", "-c", "core.autocrlf=false", "add", ".workflow/a"], cwd=os.path.join(top, "wt"))`, (top) => void git(path.join(top, "wt"), "add", ".workflow/a")), check: refused2("worktree_dirty", /changed after the check; nothing was removed/) },
  "the notes become tracked after the copy": { request: arch(), setup: wt(file(".workflow/a")), ...atGit("ls-files", 3, `real(["git", "-c", "core.autocrlf=false", "add", ".workflow/a"], cwd=os.path.join(top, "wt"))`, (top) => void git(path.join(top, "wt"), "add", ".workflow/a")), check: refused2("worktree_dirty", /changed while it was archived/) },
  "the notes are gone after the check": { request: arch(), setup: wt(file(".workflow/a")), ...atGit("stash", 1, `os.unlink(os.path.join(top, "wt", ".workflow", "a")); os.rmdir(os.path.join(top, "wt", ".workflow"))`, (top) => fs.rmSync(path.join(top, "wt/.workflow"), { recursive: true })), check: removed({ workflowArchive: undefined }) },
  "the notes become a file after the check": { request: arch(), setup: wt(file(".workflow/a")), ...atGit("stash", 1, `os.unlink(os.path.join(top, "wt", ".workflow", "a")); os.rmdir(os.path.join(top, "wt", ".workflow")); open(os.path.join(top, "wt", ".workflow"), "w").close()`, (top) => { fs.rmSync(path.join(top, "wt/.workflow"), { recursive: true }); fs.writeFileSync(path.join(top, "wt/.workflow"), ""); }), check: refused2("worktree_dirty", /needs a plain folder/) },
  "an entry with a repository name in the notes after the copy": { request: arch(), setup: wt(file(".workflow/a")), ...atGit("ls-files", 3, ...put("wt/.workflow/.git", "gitdir: x")), check: all(failed("untracked_nested_repo"), there("wt/.workflow/a", "arch/w/a")) },
});

/** Refused before a delete, in a tree the race changed itself. */
function refused2(name: string, detail: RegExp): Check {
  return (run) => {
    assert.deepEqual([run.answer.ok, run.answer.precondition], [false, name], JSON.stringify(run.answer));
    assert.match(run.answer.message, detail);
    assert.ok(!subs(run).includes("worktree remove"));
    there("wt/tracked.txt")(run);
    if (run.calls[0]!.tree.some(([p]) => p === "wt/.workflow")) there("wt/.workflow")(run);
  };
}

/** Submodules: the rig has the superproject at `super` and its worktree at `super.worktrees/round`, below the folder that holds the working folder. */
const rig = (more: Step = () => {}): Step => (cwd, roots) => {
  const dates = ["GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"] as const; // one date for both sides, so that the commits have the same names
  const old = dates.map((k) => process.env[k]);
  for (const k of dates) process.env[k] = "2020-01-01T00:00:00Z";
  try {
    buildSubmoduleRig(path.dirname(cwd));
  } finally {
    dates.forEach((k, i) => {
      if (old[i] === undefined) delete process.env[k];
      else process.env[k] = old[i];
    });
  }
  more(cwd, roots);
};
/** The rig leaves an untracked folder in the worktree of the submodule. */
const clear: Step = (cwd) => fs.rmSync(path.join(path.dirname(cwd), "super.worktrees/round/libs/a/vendor"), { recursive: true });
const ROUND = "{cwd}/../super.worktrees/round";
cases("worktree_remove, submodules", {
  "a worktree of a submodule": { request: ask({ cwd: `${ROUND}/libs/a` }, `${ROUND}/libs/a`), setup: rig(clear), check: all(removed({ branch: "round" }), gone("super.worktrees/round/libs/a"), there("super/libs/a/f")) },
  "a worktree of a submodule with an untracked folder": { request: ask({ cwd: `${ROUND}/libs/a` }, `${ROUND}/libs/a`), setup: rig(), check: refused("worktree_dirty") },
  "a worktree of a submodule, asked from the superproject": { request: ask({ cwd: "{cwd}/../super" }, `${ROUND}/libs/a`), setup: rig(clear), check: refused("not_linked_worktree") },
  "a worktree that holds submodules": { request: ask({ cwd: "{cwd}/../super" }, ROUND), setup: rig(), check: refused("worktree_dirty") },
  "a submodule checkout is a main worktree": { request: ask({ cwd: "{cwd}/../super" }, "{cwd}/../super/b"), setup: rig(), check: refused("not_linked_worktree") },
});
