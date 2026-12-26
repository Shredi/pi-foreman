// Self-finish of a round that worked in a second worktree: the session's cwd is the main checkout, the PR head branch lives in another worktree.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, type SpawnOptions } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SafeOpOutcome } from "../safeops.ts";
import { isInside, parseWorktrees, samePath, selfFinish, selfFinishForClose, spawnDetached } from "../selffinish.ts";
import type { SelfFinishDeps } from "../selffinish.ts";
import { GIT_HOUSEKEEPING_OFF } from "./_git-housekeeping.mjs";

const SCRIPT = path.resolve(import.meta.dirname, "..", "..", "..", "scripts", "foreman_close.py");
const PY = process.env.PI_FOREMAN_PYTHON || (process.platform === "win32" ? "python" : "python3");

// the harness env injects git config (GIT_CONFIG_*) that makes every push fail; the temp repos push to a local bare repo
const cleanEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_CONFIG_")));
// os.devNull is \\.\nul on Windows, which git cannot open as a config file
const EMPTY_GITCONFIG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pf-gitcfg-")), "gitconfig");
fs.writeFileSync(EMPTY_GITCONFIG, "");
const run = (cmd: string, args: string[], cwd: string): string => execFileSync(cmd, args, { cwd, encoding: "utf8", env: { ...cleanEnv(), GIT_CONFIG_GLOBAL: EMPTY_GITCONFIG, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
const git = (cwd: string, ...args: string[]): string => run("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], cwd);
const py = (args: string[], script = [SCRIPT]): Promise<{ code: number; out: string }> => new Promise((resolve) => execFile(PY, ["-E", "-s", ...script, ...args], { encoding: "utf8", env: { ...cleanEnv(), GIT_CONFIG_GLOBAL: EMPTY_GITCONFIG } }, (err, stdout) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: String(stdout) })));
const ran = (result: Record<string, unknown>): SafeOpOutcome => ({ kind: "ran", result });
const fwd = (s: string): string => s.replace(/\\/g, "/").toLowerCase();

// The git part of every world is the same: it is built once per test process (the template) and copied into each world. The template's
// git calls run with housekeeping off (cleanEnv drops the preload's settings; a detached `git maintenance run --auto` would race the copy),
// and its bare origin does not auto-gc on receive.
const HOUSEKEEPING = GIT_HOUSEKEEPING_OFF.flatMap(([k, v]) => ["-c", `${k}=${v}`]);
let template: { root: string; tip: string } | undefined;
after(() => {
  if (template) fs.rmSync(template.root, { recursive: true, force: true });
});

/** The template: a bare origin, a clone `repo` on `main`, and a second worktree `feat` whose branch was squash-merged into main and pushed. */
function buildTemplate(): { root: string; tip: string } {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-selffinish-tpl-")));
  const origin = path.join(root, "origin.git");
  run("git", [...HOUSEKEEPING, "init", "-q", "--bare", "-b", "main", origin], root);
  run("git", [...HOUSEKEEPING, "--git-dir", origin, "config", "receive.autogc", "false"], root);
  const repo = path.join(root, "repo");
  run("git", [...HOUSEKEEPING, "clone", "-q", origin, repo], root);
  const g = (cwd: string, ...args: string[]): string => git(cwd, ...HOUSEKEEPING, ...args);
  g(repo, "checkout", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README"), "x\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".workflow/\n");
  g(repo, "add", ".");
  g(repo, "commit", "-q", "-m", "init");
  g(repo, "push", "-q", "-u", "origin", "main");
  const wt = path.join(root, "repo.worktrees", "feat");
  g(repo, "worktree", "add", "-q", "-b", "feat", wt);
  fs.writeFileSync(path.join(wt, "f.txt"), "feature\n");
  g(wt, "add", "f.txt");
  g(wt, "commit", "-q", "-m", "feature");
  const tip = g(wt, "rev-parse", "HEAD");
  g(repo, "merge", "--squash", "feat");
  g(repo, "commit", "-q", "-m", "feature (squash)");
  g(repo, "push", "-q", "origin", "main");
  return { root, tip };
}

/** Rewrites the template root to the copy's root in a git file that names an absolute path, in its native and its forward-slash spelling. */
function relink(file: string, from: string, to: string): void {
  const slash = (p: string): string => p.replace(/\\/g, "/");
  let text = fs.readFileSync(file, "utf8");
  for (const [a, b] of [[from, to], [slash(from), slash(to)]]) text = text.split(a).join(b);
  // Rewrite in place: on Windows git hides the worktree's `.git`, and writeFileSync's CREATE_ALWAYS open then fails with EPERM.
  const fd = fs.openSync(file, "r+");
  try {
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, text, 0, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** main checkout `repo` on `main`, a second worktree `feat` whose branch was squash-merged into main: a copy of the template at its own paths. */
function world() {
  const t = (template ??= buildTemplate());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-selffinish-wt-")));
  fs.cpSync(t.root, root, { recursive: true, preserveTimestamps: true });
  const state = path.join(root, "agent", "pi-foreman", "state");
  fs.mkdirSync(state, { recursive: true });
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  const wt = path.join(root, "repo.worktrees", "feat");
  relink(path.join(repo, ".git", "worktrees", "feat", "gitdir"), t.root, root);
  relink(path.join(wt, ".git"), t.root, root);
  git(repo, "remote", "set-url", "origin", origin);
  const tip = t.tip;
  fs.mkdirSync(path.join(wt, ".workflow"), { recursive: true });
  fs.writeFileSync(path.join(wt, ".workflow", "LEDGER-x.md"), "# ledger\n");
  const handoff = path.join(root, "handoffs", "20261102-120000-demo");
  fs.mkdirSync(handoff, { recursive: true });
  const spawned: string[][] = [];
  let scriptCalls = 0;
  const deps = (over: Partial<SelfFinishDeps> = {}): SelfFinishDeps => ({
    cwd: repo, handoff, sessionId: "child-1", stateDir: state, pid: 99999999, trusted: false, sinceMs: Date.now() - 60_000,
    status: async () => ran({ state: "merged", headRefName: "feat", baseRef: "main", headSha: tip }),
    git: async (a, dir) => git(dir ?? repo, ...a),
    closeScript: async (a) => (scriptCalls++, (await py(a)).out),
    spawnCleanup: (a) => void spawned.push(a),
    ...over,
  });
  return { root, state, repo, wt, tip, handoff, spawned, deps, calls: () => scriptCalls, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("a round in a second worktree is verified and cleaned; the main checkout stays intact", async () => {
  const w = world();
  try {
    const r = await selfFinish(w.deps(), 7);
    assert.ok(r.spawn, r.lines.join("\n"));
    assert.ok(r.lines.some((l) => l.startsWith("workflow archive: ")), r.lines.join("\n"));
    assert.ok(r.lines.some((l) => l.startsWith("cleanup: worktree ") && fwd(l).includes(fwd(w.wt)) && l.includes("branch feat")), r.lines.join("\n"));
    assert.ok(!r.lines.some((l) => l.startsWith("merged fact: not verified")));
    r.spawn();
    const res = await py(w.spawned[0]);
    assert.equal(res.code, 0);
    assert.ok(!fs.existsSync(w.wt), "worktree gone");
    assert.equal(git(w.repo, "branch", "--list", "feat"), "", "local branch gone");
    assert.equal(git(w.repo, "branch", "--show-current"), "main");
    assert.equal(fs.readFileSync(path.join(w.repo, "README"), "utf8"), "x\n");
    assert.ok(fs.existsSync(path.join(w.handoff, "workflow", "LEDGER-x.md")), "the archive survives");
  } finally {
    w.cleanup();
  }
});

function secondWorktree(w: ReturnType<typeof world>) {
  const wt = path.join(w.root, "repo.worktrees", "second space");
  git(w.repo, "worktree", "add", "-q", "-b", "second", wt);
  fs.writeFileSync(path.join(wt, "second.txt"), "feature two\n");
  git(wt, "add", "second.txt");
  git(wt, "commit", "-qm", "second feature");
  const tip = git(wt, "rev-parse", "HEAD");
  git(w.repo, "merge", "--squash", "second");
  git(w.repo, "commit", "-qm", "second feature (squash)");
  git(w.repo, "push", "-q", "origin", "main");
  const result = path.join(wt, ".workflow", "second-result.md");
  fs.mkdirSync(path.dirname(result));
  fs.writeFileSync(result, "second result\n");
  const status = async (n: number) => ran({ state: "merged", baseRef: "main", headRefName: n === 7 ? "feat" : "second", headSha: n === 7 ? w.tip : tip });
  return { wt, tip, result, status };
}

for (const late of ["none", "dirty first", "stale second"]) {
  test(`batch: one detached process waits, then rechecks each linked worktree (${late})`, async () => {
    const w = world();
    const pi = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
    const ended = new Promise((resolve) => pi.once("exit", resolve));
    try {
      const other = secondWorktree(w);
      fs.mkdirSync(path.join(w.repo, ".workflow"));
      fs.writeFileSync(path.join(w.repo, ".workflow", "cwd-note.md"), "session cwd\n");
      let launches = 0;
      const cleanup = path.join(w.handoff, "cleanup.json");
      const cleanup2 = path.join(w.handoff, "cleanup-2.json");
      const args: string[][] = [];
      const r = await selfFinish(w.deps({
        pid: pi.pid, status: other.status,
        closeScript: async (a) => (args.push(a), (await py(a)).out),
        spawnCleanup: (a) => {
          launches++;
          const spawnInFixture = (cmd: string, argv: readonly string[], opts: SpawnOptions) => spawn(cmd, argv, { ...opts, env: { ...cleanEnv(), GIT_CONFIG_GLOBAL: EMPTY_GITCONFIG } });
          spawnDetached(PY, ["-E", "-s", SCRIPT, ...a], w.handoff, spawnInFixture as typeof spawn);
        },
      }), [7, 8]);
      assert.ok(r.spawn, r.lines.join("\n"));
      assert.deepEqual(args.map((a) => a.includes("--session-cwd")), [true, false]);
      assert.ok(fs.existsSync(path.join(w.handoff, "workflow", "LEDGER-x.md")));
      assert.ok(fs.existsSync(path.join(w.handoff, "workflow-2", "second-result.md")));
      assert.deepEqual(fs.readdirSync(path.join(w.handoff, "workflow-cwd")), ["cwd-note.md"]);
      fs.appendFileSync(other.result, "## Merge cleanup\n");
      r.refreshArchive?.(other.result);
      assert.match(fs.readFileSync(path.join(w.handoff, "workflow-2", "second-result.md"), "utf8"), /## Merge cleanup/);
      const kept = r.keepResult?.(other.result);
      assert.equal(kept, path.join(w.handoff, "second-result.md"));
      assert.match(fs.readFileSync(kept!, "utf8"), /## Merge cleanup/);
      r.spawn();
      assert.equal(launches, 1);
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.ok(fs.existsSync(w.wt) && fs.existsSync(other.wt) && !fs.existsSync(cleanup));
      if (late === "dirty first") fs.writeFileSync(path.join(w.wt, "late.txt"), "late");
      if (late === "stale second") git(other.wt, "commit", "--allow-empty", "-qm", "tip moved");
      pi.stdin!.end();
      await ended;
      for (let i = 0; i < 150 && !fs.existsSync(cleanup2); i++) await new Promise((resolve) => setTimeout(resolve, 100));
      const first = JSON.parse(fs.readFileSync(cleanup, "utf8"));
      const second = JSON.parse(fs.readFileSync(cleanup2, "utf8"));
      assert.deepEqual([first.status, second.status], [late === "dirty first" ? "failed" : "removed", late === "stale second" ? "failed" : "removed"]);
      assert.deepEqual([first.reason, second.reason], [late === "dirty first" ? "worktree_dirty" : undefined, late === "stale second" ? "verified_merged_stale" : undefined]);
      assert.deepEqual([fs.existsSync(w.wt), fs.existsSync(other.wt)], [late === "dirty first", late === "stale second"]);
      assert.equal(git(w.repo, "branch", "--show-current"), "main");
    } finally {
      pi.stdin!.end();
      await ended;
      w.cleanup();
    }
  });
}

test("created cleanup requires a fresh merge fact even when only one PR matches the repository", async () => {
  const w = world();
  try {
    git(w.repo, "merge", "--no-ff", "-m", "merge feat", "feat");
    const deps = w.deps({ status: async () => ran({ state: "merged", baseRef: "main", headRefName: "feat", headSha: git(w.repo, "rev-parse", "HEAD") }) });
    const repo = { host: "git.example.invalid", repo: "example/own" };
    const fin = await selfFinishForClose(deps, 7, [{ ...repo, n: 7 }, { ...repo, repo: "example/other", n: 7 }], async () => repo);
    assert.equal(fin.spawn, undefined);
    assert.match(fin.lines.join("\n"), /no verified merge for this worktree/);
    assert.ok((await selfFinishForClose(deps, 7, [], async () => assert.fail("fallback needs no repository"))).spawn);
  } finally {
    w.cleanup();
  }
});

test("batch: an unusable first check answer does not stop the next worktree", async () => {
  const w = world();
  try {
    const other = secondWorktree(w);
    const r = await selfFinish(w.deps({ status: other.status, closeScript: async (a) => a[a.indexOf("--branch") + 1] === "feat" ? "null" : (await py(a)).out }), [7, 8]);
    assert.ok(r.spawn);
    assert.equal(r.kept, true);
    assert.match(r.lines.join("\n"), /the check did not answer.*and branch feat stay/);
    r.spawn();
    assert.equal(w.spawned.length, 1);
    assert.equal(w.spawned[0][w.spawned[0].indexOf("--branch") + 1], "second");
    assert.ok(!w.spawned[0].includes("--also"));
  } finally {
    w.cleanup();
  }
});

test("batch: refresh follows the result in a snapshotted main checkout that stays", async () => {
  const w = world();
  try {
    const result = path.join(w.repo, ".workflow", "result.md");
    fs.mkdirSync(path.dirname(result));
    fs.writeFileSync(result, "before\n");
    const fin = await selfFinish(w.deps({ status: async (n) => ran(n === 8
      ? { state: "merged", baseRef: "main", headRefName: "main" }
      : { state: "merged", baseRef: "main", headRefName: "feat", headSha: w.tip }) }), [8, 7]);
    assert.ok(fin.spawn);
    fs.appendFileSync(result, "after\n");
    fin.refreshArchive?.(result);
    assert.equal(fs.readFileSync(path.join(w.handoff, "workflow", "result.md"), "utf8"), "before\nafter\n");
    assert.equal(fin.keepResult?.(result), result);
  } finally {
    w.cleanup();
  }
});

test("batch: duplicate and missing worktrees get one line each, without extra snapshots", async () => {
  const w = world();
  try {
    const r = await selfFinish(w.deps({ status: async (n) => ran({ state: "merged", headRefName: n === 9 ? "absent" : "feat", baseRef: "main", headSha: w.tip }) }), [9, 8, 7]);
    assert.ok(r.spawn, r.lines.join("\n"));
    assert.equal(w.calls(), 1);
    assert.equal(r.lines.filter((l) => l.includes("#9")).length, 1);
    assert.match(r.lines.find((l) => l.includes("#9"))!, /absent.*not checked out/);
    assert.match(r.lines.find((l) => l.includes("#7"))!, /already checked/);
    r.spawn();
    assert.ok(!w.spawned[0].includes("--also"));
    assert.ok(fs.existsSync(path.join(w.handoff, "workflow", "LEDGER-x.md")));
  } finally {
    w.cleanup();
  }
});

test("merge cleanup paths are cleaned for display but passed to the check and removal unchanged", async () => {
  const root = path.resolve("fixtures");
  const main = path.join(root, "main");
  const target = path.join(root, "round-\u202e\u2028");
  const handoff = path.join(root, "handoff-\n\x1b" + "x".repeat(125));
  const branch = "feat-\u202e";
  const tip = "a".repeat(40);
  const checks: string[][] = [];
  const spawned: string[][] = [];
  const r = await selfFinish({
    cwd: main, handoff, sessionId: "child-1", stateDir: root, pid: 1, trusted: false,
    status: async () => ran({ state: "merged", headRefName: branch, baseRef: "main", headSha: tip }),
    git: async ([cmd]) => cmd === "worktree" ? `worktree ${main}\nbranch refs/heads/main\n\nworktree ${target}\nbranch refs/heads/${branch}\n` : cmd === "symbolic-ref" ? "main" : tip,
    closeScript: async (args) => { checks.push(args); return JSON.stringify({ ok: true, archived: 1, archivedCwd: 2, remoteBranch: `origin/${branch}` }); },
    spawnCleanup: (args) => void spawned.push(args),
  }, [7, 8]);
  r.spawn?.();
  const out = path.join(handoff, "cleanup.json");
  assert.ok(checks[0].includes(target) && checks[0].includes(path.join(handoff, "workflow")));
  assert.ok(spawned[0].includes(target) && spawned[0].includes(out));
  const shownTarget = path.join(root, "round-??");
  const shownHandoff = path.join(root, "handoff-??" + "x".repeat(125));
  assert.ok(r.lines.includes(`workflow archive: ${path.join(shownHandoff, "workflow")} (1 files)`));
  assert.ok(r.lines.includes(`workflow archive (session cwd): ${path.join(shownHandoff, "workflow-cwd")} (2 files)`));
  assert.ok(r.lines.includes(`cleanup: worktree ${shownTarget} and branch feat-? are removed after this session exits (result: ${path.join(shownHandoff, "cleanup.json")})`));
  assert.ok(r.lines.includes("kept: remote branch feat-? (enable delete head branch on merge)"));
  assert.ok(r.lines.includes(`PR #8: worktree ${shownTarget} was already checked for another merged PR`));
  for (const line of r.lines) assert.doesNotMatch(line, /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u);
});

test("a dirty second worktree is left and the message names its path and branch", async () => {
  const w = world();
  try {
    fs.writeFileSync(path.join(w.wt, "dirty.txt"), "d\n");
    const r = await selfFinish(w.deps(), 7);
    assert.equal(r.spawn, undefined);
    const line = r.lines.find((l) => l.startsWith("cleanup: not started"))!;
    assert.ok(line.includes("worktree_dirty") && fwd(line).includes(fwd(w.wt)) && line.includes("branch feat"), line);
    assert.ok(fs.existsSync(w.wt));
  } finally {
    w.cleanup();
  }
});

test("an older file in the linked worktree's .workflow belongs to its round: kept, and the worktree is still removed", async () => {
  const w = world();
  try {
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(path.join(w.wt, ".workflow", "LEDGER-x.md"), old, old);
    const r = await selfFinish(w.deps(), 7);
    assert.ok(r.spawn, r.lines.join("\n"));
    assert.ok(!r.lines.some((l) => l.startsWith("workflow archive left out: ")), r.lines.join("\n"));
    assert.ok(fs.existsSync(path.join(w.handoff, "workflow", "LEDGER-x.md")));
  } finally {
    w.cleanup();
  }
});

test("Closed/ and ARCHIVE/ stay out of the snapshot whatever their case", async () => {
  const w = world();
  try {
    fs.mkdirSync(path.join(w.wt, ".workflow", "Closed", "r1"), { recursive: true });
    fs.writeFileSync(path.join(w.wt, ".workflow", "Closed", "r1", "old.md"), "old\n");
    fs.mkdirSync(path.join(w.wt, ".workflow", "ARCHIVE"), { recursive: true });
    fs.writeFileSync(path.join(w.wt, ".workflow", "ARCHIVE", "old.md"), "old\n");
    const r = await selfFinish(w.deps(), 7);
    assert.ok(fs.existsSync(path.join(w.handoff, "workflow", "LEDGER-x.md")));
    assert.ok(!fs.existsSync(path.join(w.handoff, "workflow", "Closed")) && !fs.existsSync(path.join(w.handoff, "workflow", "ARCHIVE")));
    assert.ok(r.lines.some((l) => l.startsWith("workflow archive left out: ") && l.includes("closed/") && l.includes("archive/")), r.lines.join("\n"));
  } finally {
    w.cleanup();
  }
});

test("something left out of the linked worktree's .workflow keeps it: the message names its path and branch", async () => {
  const w = world();
  try {
    fs.writeFileSync(path.join(w.wt, ".workflow", "big.bin"), Buffer.alloc(32));
    const capped = ["-c", [
      "import os, sys",
      "sys.path.insert(0, os.path.dirname(sys.argv[1]))",
      "import foreman_close",
      "foreman_close.SNAPSHOT_CAP = 16",
      "raise SystemExit(foreman_close.main(sys.argv[2:]))",
    ].join("\n"), SCRIPT];
    const r = await selfFinish(w.deps({ closeScript: async (a) => (await py(a, capped)).out }), 7);
    assert.equal(r.spawn, undefined);
    assert.ok(r.lines.some((l) => l.startsWith("workflow archive left out: ") && l.includes("big.bin")), r.lines.join("\n"));
    const line = r.lines.find((l) => l.startsWith("cleanup: not started"))!;
    assert.ok(line.includes("ignored_files") && fwd(line).includes(fwd(w.wt)) && line.includes("branch feat"), line);
    assert.ok(fs.existsSync(w.wt));
  } finally {
    w.cleanup();
  }
});

test("the main checkout is never removed: head ref equal to the default branch is refused in TS and by the Python check", async () => {
  const w = world();
  try {
    const r = await selfFinish(w.deps({ status: async () => ran({ state: "merged", headRefName: "main", baseRef: "main", headSha: git(w.repo, "rev-parse", "HEAD") }) }), 7);
    assert.equal(r.spawn, undefined);
    assert.equal(w.calls(), 1, "only the cwd snapshot runs for the main checkout");
    const line = r.lines.find((l) => l.startsWith("cleanup: not started"))!;
    assert.ok(line.includes("main checkout") && fwd(line).includes(fwd(w.repo)) && line.includes("branch main"), line);
    const head = git(w.repo, "rev-parse", "HEAD");
    const base = ["selfclean", "--ws", w.repo, "--branch", "main", "--state", w.state, "--session", "child-1", "--verified-merged", head];
    const py1 = await py(base);
    assert.equal(py1.code, 3);
    assert.ok(["main_worktree", "default_branch"].includes(JSON.parse(py1.out).reason), py1.out);
    assert.ok(fs.existsSync(path.join(w.repo, "README")));
  } finally {
    w.cleanup();
  }
});

test("a refusal before the check still snapshots the session cwd's .workflow, with the archive and left-out lines", async () => {
  const w = world();
  try {
    const wf = path.join(w.repo, ".workflow");
    fs.mkdirSync(path.join(wf, "closed", "r1"), { recursive: true });
    fs.writeFileSync(path.join(wf, "closed", "r1", "big.md"), "x\n");
    fs.writeFileSync(path.join(wf, "notes.md"), "n\n");
    const r = await selfFinish(w.deps({ status: async () => ran({ state: "merged", headRefName: "main", baseRef: "main", headSha: git(w.repo, "rev-parse", "HEAD") }) }), 7);
    assert.equal(r.spawn, undefined);
    assert.ok(r.lines.some((l) => l.startsWith("workflow archive: ") && l.includes("(1 files)")), r.lines.join("\n"));
    assert.ok(r.lines.some((l) => l.startsWith("workflow archive left out: ") && l.includes("closed/")), r.lines.join("\n"));
    assert.ok(r.lines.some((l) => l.startsWith("cleanup: not started")));
    assert.ok(fs.existsSync(path.join(w.handoff, "workflow", "notes.md")));
    assert.ok(fs.existsSync(w.wt) && fs.existsSync(path.join(w.repo, "README")));
  } finally {
    w.cleanup();
  }
});

test("the PR base branch is never a target even in a second worktree", async () => {
  const w = world();
  try {
    const r = await selfFinish(w.deps({ status: async () => ran({ state: "merged", headRefName: "feat", baseRef: "feat", headSha: w.tip }) }), 7);
    assert.equal(r.spawn, undefined);
    assert.equal(w.calls(), 1);
    assert.ok(r.lines.some((l) => l.includes("base branch") && l.includes("branch feat")), r.lines.join("\n"));
  } finally {
    w.cleanup();
  }
});

test("a PR head branch in no worktree, session in the main checkout: the message names the main checkout and the branch, nothing for the owner to do", async () => {
  const w = world();
  try {
    const r = await selfFinish(w.deps({ status: async () => ran({ state: "merged", headRefName: "ghost", baseRef: "main", headSha: w.tip }) }), 7);
    assert.equal(r.spawn, undefined);
    const text = r.lines.join("\n");
    assert.match(text, /merged fact: not verified \(PR #7 head branch ghost is not checked out in a worktree of this repository\)/);
    assert.match(text, /cleanup: not started; nothing is removed: worktree .* is the main checkout and is never removed; branch ghost is checked out in no worktree and nothing is done with it; there is nothing for the user to do with them/);
    assert.ok(!text.includes("git branch -D") && !text.includes("git worktree remove"), text);
    assert.ok(fs.existsSync(w.wt));
  } finally {
    w.cleanup();
  }
});

test("a PR head branch in no worktree, session in a detached linked worktree: the line names that worktree, the branch and the owner's action", async () => {
  const w = world();
  try {
    git(w.wt, "checkout", "-q", "--detach");
    const r = await selfFinish(w.deps({ cwd: w.wt, status: async () => ran({ state: "merged", headRefName: "ghost", baseRef: "main", headSha: w.tip }), git: gitIn(w.wt) }), 7);
    assert.equal(r.spawn, undefined);
    const line = r.lines.find((l) => l.startsWith("cleanup: not started"))!;
    assert.ok(fwd(line).includes(fwd(`worktree ${w.wt} stays; branch ghost is checked out in no worktree and nothing is done with it; the user reads the cleanup preconditions in docs/close.md before removing anything`)) && !line.includes("worktree sweep") && !line.includes("checks out branch"), line);
    assert.ok(!line.includes("git worktree remove") && !line.includes("git branch -D"), line);
    assert.ok(fs.existsSync(w.wt));
  } finally {
    w.cleanup();
  }
});

test("a PR head branch main in no worktree, session in a detached linked worktree: the line names the worktree, the owner, no check-out and no remove command", async () => {
  for (const baseRef of ["develop", undefined, "main"]) {
    const w = world();
    try {
      git(w.wt, "checkout", "-q", "--detach");
      git(w.repo, "checkout", "-q", "--detach");
      const r = await selfFinish(w.deps({ cwd: w.wt, status: async () => ran({ state: "merged", headRefName: "main", ...(baseRef ? { baseRef } : {}), headSha: w.tip }), git: gitIn(w.wt) }), 7);
      assert.equal(r.spawn, undefined);
      const line = r.lines.find((l) => l.startsWith("cleanup: not started"))!;
      assert.ok(fwd(line).includes(fwd(`worktree ${w.wt} stays; branch main is checked out in no worktree and nothing is done with it`)) && line.includes("the user"), line);
      assert.ok(!line.includes("checks out branch") && !line.includes("git branch -D") && !line.includes("git worktree remove"), line);
    } finally {
      w.cleanup();
    }
  }
});

test("a PR head branch in no worktree, session in a linked worktree with main checked out, check unclassified: names the worktree, the owner, no sweep", async () => {
  const answers: Array<() => Promise<string>> = [async () => "", async () => { throw new Error("boom"); }];
  for (const closeScript of answers) {
    const w = world();
    try {
      git(w.repo, "checkout", "-q", "-b", "other");
      git(w.wt, "checkout", "-q", "main");
      const r = await selfFinish(w.deps({ cwd: w.wt, closeScript, status: async () => ran({ state: "merged", headRefName: "ghost", baseRef: "develop", headSha: w.tip }), git: gitIn(w.wt) }), 7);
      assert.equal(r.spawn, undefined);
      for (const l of r.lines) assert.ok(!l.includes("worktree sweep") && !l.includes("git worktree remove") && !l.includes("git branch -D"), l);
      const line = r.lines.find((l) => l.startsWith("cleanup: not started"))!;
      assert.ok(fwd(line).includes(fwd(`worktree ${w.wt} stays; branch ghost is checked out in no worktree`)) && line.includes("the user"), line);
    } finally {
      w.cleanup();
    }
  }
});

test("a PR head branch in no worktree, session in a linked worktree on main: never removed, the owner has nothing to do, no sweep pointer", async () => {
  for (const detachMain of [false, true]) {
    for (const baseRef of ["develop", undefined, "main"]) {
      const w = world();
      try {
        if (detachMain) git(w.repo, "checkout", "-q", "--detach");
        else git(w.repo, "checkout", "-q", "-b", "other");
        git(w.wt, "checkout", "-q", "main");
        const r = await selfFinish(w.deps({ cwd: w.wt, status: async () => ran({ state: "merged", headRefName: "ghost", ...(baseRef ? { baseRef } : {}), headSha: w.tip }), git: gitIn(w.wt) }), 7);
        assert.equal(r.spawn, undefined);
        const line = r.lines.find((l) => l.startsWith("cleanup: not started"))!;
        assert.ok(fwd(line).includes(fwd(`worktree ${w.wt} and branch main are never removed; branch ghost is checked out in no worktree and nothing is done with it; there is nothing for the user to do with them`)), line);
        assert.ok(line.includes("the user") && !line.includes("worktree sweep"), line);
        assert.equal(git(w.wt, "branch", "--show-current"), "main");
      } finally {
        w.cleanup();
      }
    }
  }
});

test("the main checkout on a round branch: the line says the main checkout is never removed and the branch stays while checked out there", async () => {
  const w = world();
  try {
    git(w.repo, "checkout", "-q", "-b", "round");
    const head = git(w.repo, "rev-parse", "HEAD");
    const r = await selfFinish(w.deps({ status: async () => ran({ state: "merged", headRefName: "round", baseRef: "main", headSha: head }), git: gitIn(w.repo) }), 7);
    assert.equal(r.spawn, undefined);
    const line = r.lines.find((l) => l.startsWith("cleanup: not started"))!;
    assert.ok(fwd(line).includes(fwd(`worktree ${w.repo} is the main checkout and is never removed; branch round stays while it is checked out there`)) && line.includes("nothing for the user to do"), line);
  } finally {
    w.cleanup();
  }
});

test("a detached second worktree: the not-started line names its path and says what the owner does", async () => {
  const w = world();
  try {
    git(w.wt, "checkout", "-q", "--detach");
    // git exits non-zero for symbolic-ref on a detached HEAD; the adapter's git wrapper turns that into null
    const r = await selfFinish(w.deps({ cwd: w.wt, status: async () => ran({ state: "open", headRefName: null, baseRef: "main", headSha: null }), git: async (a, dir) => { try { return git(dir ?? w.wt, ...a); } catch { return null; } } }), 7);
    assert.equal(r.spawn, undefined);
    assert.equal(w.calls(), 0, "no check runs without a branch");
    const line = r.lines.find((l) => l.startsWith("cleanup: not started"))!;
    assert.ok(fwd(line).includes(fwd(`the worktree ${w.wt} has no branch checked out`)) && line.includes("the user checks out the round's branch in it, then reads the cleanup preconditions in docs/close.md before removing anything") && !line.includes("worktree sweep") && !line.includes("git worktree remove"), line);
    assert.ok(fs.existsSync(w.wt));
  } finally {
    w.cleanup();
  }
});

test("a main checkout on a detached HEAD is named as the main checkout, never offered for removal, with or without a PR head ref", async () => {
  for (const status of [async (): Promise<SafeOpOutcome> => ({ kind: "error", message: "pr_status failed" }), async () => ran({ state: "open", headRefName: null, baseRef: "main", headSha: null })]) {
    const w = world();
    try {
      git(w.repo, "checkout", "-q", "--detach");
      const r = await selfFinish(w.deps({ status, git: async (a, dir) => { try { return git(dir ?? w.repo, ...a); } catch { return null; } } }), 7);
      const text = r.lines.join("\n");
      assert.equal(r.spawn, undefined);
      assert.equal(w.spawned.length, 0);
      assert.ok(!text.includes("git worktree remove"), text);
      assert.ok(!text.includes("null"), text);
      const line = r.lines.find((l) => l.startsWith("cleanup: not started"))!;
      assert.ok(fwd(line).includes(fwd(`worktree ${w.repo} is the main checkout`)) && line.includes("nothing is removed"), line);
      assert.ok(fs.existsSync(w.repo) && fs.existsSync(w.wt));
    } finally {
      w.cleanup();
    }
  }
});

test("an unborn second worktree: the not-started line names its path and branch and what the owner does", async () => {
  const w = world();
  try {
    const orphan = path.join(w.root, "repo.worktrees", "orphan");
    git(w.repo, "worktree", "add", "-q", "--orphan", "-b", "newb", orphan);
    const r = await selfFinish(w.deps({ cwd: orphan, status: async () => ran({ state: "open", headRefName: null, baseRef: "main", headSha: null }), git: async (a, dir) => { try { return git(dir ?? orphan, ...a); } catch { return null; } } }), 7);
    assert.equal(r.spawn, undefined);
    const line = r.lines.find((l) => l.startsWith("cleanup: not started"))!;
    assert.ok(fwd(line).includes(fwd(`the worktree ${orphan} has no commit checked out`)) && fwd(line).includes(fwd(`worktree ${orphan} and branch newb stay`)), line);
    assert.ok(line.includes("the user") && !line.includes("worktree sweep") && !line.includes("git worktree remove"), line);
    assert.ok(fs.existsSync(orphan));
  } finally {
    w.cleanup();
  }
});

test("no parsable check answer or an unknown reason: the line names worktree and branch, the owner, and no sweep pointer", async () => {
  const answers: Array<() => Promise<string>> = [async () => "", async () => { throw new Error("boom"); }, async () => JSON.stringify({ ok: false, reason: "mystery_reason" })];
  for (const closeScript of answers) {
    const w = world();
    try {
      const r = await selfFinish(w.deps({ closeScript, status: async () => ran({ state: "merged", headRefName: "feat", headSha: w.tip }) }), 7);
      const line = r.lines.find((l) => l.startsWith("cleanup: not started"))!;
      assert.ok(fwd(line).includes(fwd(`worktree ${w.wt} and branch feat stay`)) && line.includes("the user") && !line.includes("worktree sweep"), line);
    } finally {
      w.cleanup();
    }
  }
});

const gitIn = (fallback: string) => async (a: string[], dir?: string): Promise<string | null> => { try { return git(dir ?? fallback, ...a); } catch { return null; } };
const noRemoveOf = (text: string, ...dirs: string[]): void => {
  for (const dir of dirs) assert.ok(!fwd(text).includes(`git worktree remove ${fwd(dir)}`), text);
};

test("cwd in a subfolder of the main checkout on a detached HEAD, pr_status failing: the main checkout is named, no remove command", async () => {
  const w = world();
  try {
    git(w.repo, "checkout", "-q", "--detach");
    const sub = path.join(w.repo, "sub");
    fs.mkdirSync(sub);
    const r = await selfFinish(w.deps({ cwd: sub, status: async () => ({ kind: "error", message: "pr_status failed" }), git: gitIn(sub) }), 7);
    const text = r.lines.join("\n");
    assert.equal(r.spawn, undefined);
    assert.equal(w.spawned.length, 0);
    assert.ok(!text.includes("git worktree remove") && !text.includes("git branch -D"), text);
    const line = r.lines.find((l) => l.startsWith("cleanup: not started"))!;
    assert.ok(fwd(line).includes(fwd(`worktree ${w.repo} is the main checkout`)) && !fwd(line).includes(fwd(sub)), line);
    assert.ok(fs.existsSync(w.repo) && fs.existsSync(w.wt));
  } finally {
    w.cleanup();
  }
});

test("cwd in a subfolder of the main checkout on the round branch: refused as the main checkout, no remove command", async () => {
  const w = world();
  try {
    git(w.repo, "checkout", "-q", "-b", "round");
    const sub = path.join(w.repo, "sub");
    fs.mkdirSync(sub);
    const head = git(w.repo, "rev-parse", "HEAD");
    const r = await selfFinish(w.deps({ cwd: sub, status: async () => ran({ state: "merged", headRefName: "round", baseRef: "main", headSha: head }), git: gitIn(sub) }), 7);
    const text = r.lines.join("\n");
    assert.equal(r.spawn, undefined);
    assert.equal(w.calls(), 1, "only the snapshot runs");
    assert.ok(!text.includes("git worktree remove") && !text.includes("git branch -D"), text);
    const line = r.lines.find((l) => l.startsWith("cleanup: not started"))!;
    assert.ok(fwd(line).includes(fwd(`worktree ${w.repo} is the main checkout`)) && !fwd(line).includes(fwd(sub)), line);
    noRemoveOf(text, w.repo, sub);
    assert.ok(fs.existsSync(w.repo));
  } finally {
    w.cleanup();
  }
});

test("cwd in a subfolder of a linked round worktree: the worktree root is verified, cleaned and named", async () => {
  const w = world();
  try {
    const sub = path.join(w.wt, ".workflow", "sub");
    fs.mkdirSync(sub, { recursive: true });
    const r = await selfFinish(w.deps({ cwd: sub, git: gitIn(sub) }), 7);
    assert.ok(r.spawn, r.lines.join("\n"));
    const line = r.lines.find((l) => l.startsWith("cleanup: worktree "))!;
    assert.ok(fwd(line).includes(fwd(w.wt)) && !fwd(line).includes(fwd(sub)) && line.includes("branch feat"), line);
    r.spawn();
    assert.ok(w.spawned[0].includes(w.wt) || w.spawned[0].some((a) => samePath(a, w.wt)));
    assert.ok(!w.spawned[0].some((a) => samePath(a, sub) || fwd(a) === fwd(sub)));
    noRemoveOf(r.lines.join("\n"), w.repo);
    const res = await py(w.spawned[0]);
    assert.equal(res.code, 0);
    assert.ok(!fs.existsSync(w.wt) && fs.existsSync(w.repo));
  } finally {
    w.cleanup();
  }
});

test("head ref equal to the base ref in no worktree: no branch delete advice", async () => {
  const w = world();
  try {
    git(w.repo, "checkout", "-q", "--detach");
    const r = await selfFinish(w.deps({ status: async () => ran({ state: "merged", headRefName: "main", baseRef: "main", headSha: w.tip }), git: gitIn(w.repo) }), 7);
    const text = r.lines.join("\n");
    assert.equal(r.spawn, undefined);
    assert.match(text, /not checked out in a worktree/);
    assert.ok(!text.includes("git branch -D") && !text.includes("git worktree remove"), text);
  } finally {
    w.cleanup();
  }
});

test("head ref main with no base ref and a detached main checkout: no branch delete advice", async () => {
  const w = world();
  try {
    git(w.repo, "checkout", "-q", "--detach");
    const r = await selfFinish(w.deps({ status: async () => ran({ state: "merged", headRefName: "main", headSha: w.tip }), git: gitIn(w.repo) }), 7);
    const text = r.lines.join("\n");
    assert.equal(r.spawn, undefined);
    assert.match(text, /branch main is checked out in no worktree and nothing is done with it/);
    assert.ok(!text.includes("git branch -D"), text);
  } finally {
    w.cleanup();
  }
});

test("a refused linked worktree with no base ref known: the branch is kept, no branch delete advice", async () => {
  const w = world();
  try {
    fs.writeFileSync(path.join(w.wt, "dirty.txt"), "d\n");
    const r = await selfFinish(w.deps({ status: async () => ran({ state: "merged", headRefName: "feat", headSha: w.tip }) }), 7);
    const text = r.lines.join("\n");
    assert.equal(r.spawn, undefined);
    assert.ok(text.includes("worktree_dirty") && fwd(text).includes(fwd(w.wt)) && !text.includes("worktree sweep") && text.includes("docs/close.md"), text);
    assert.match(text, /branch feat stay/);
    assert.ok(!text.includes("git branch -D"), text);
  } finally {
    w.cleanup();
  }
});

test("a refused linked worktree with a differing base ref points to the cleanup preconditions, no sweep, no branch delete command", async () => {
  const w = world();
  try {
    fs.writeFileSync(path.join(w.wt, "dirty.txt"), "d\n");
    const r = await selfFinish(w.deps(), 7);
    const text = r.lines.join("\n");
    assert.equal(r.spawn, undefined);
    assert.ok(text.includes("worktree_dirty") && text.includes("then reads the cleanup preconditions in docs/close.md before removing anything") && !text.includes("worktree sweep") && !text.includes("git branch -D"), text);
  } finally {
    w.cleanup();
  }
});

test("a cwd in no listed worktree: cleanup refused naming the cwd, no remove command", async () => {
  const w = world();
  try {
    const stray = path.join(w.root, "stray");
    fs.mkdirSync(stray);
    const r = await selfFinish(w.deps({ cwd: stray, git: async (a) => (a[0] === "worktree" ? git(w.repo, ...a) : null) }), 7);
    const text = r.lines.join("\n");
    assert.equal(r.spawn, undefined);
    assert.match(text, /the session cwd .*stray is in no worktree of this repository\); nothing is removed/);
    assert.ok(!text.includes("git worktree remove") && !text.includes("git branch -D"), text);
  } finally {
    w.cleanup();
  }
});

test("parseWorktrees reads the porcelain list (main first) and samePath ignores separators and (Windows) case", () => {
  const list = "worktree /r/repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /r/repo.worktrees/feat\nHEAD def\nbranch refs/heads/feat\n\nworktree /r/det\nHEAD 123\ndetached\n";
  assert.deepEqual(parseWorktrees(list), [{ path: "/r/repo", branch: "main" }, { path: "/r/repo.worktrees/feat", branch: "feat" }, { path: "/r/det", branch: null }]);
  assert.deepEqual(parseWorktrees(null), []);
  const here = fs.realpathSync.native(os.tmpdir());
  assert.ok(samePath(here, here + path.sep));
  if (process.platform === "win32") assert.ok(samePath(here.replace(/\\/g, "/").toUpperCase(), here.toLowerCase()));
});

test("isInside counts only separators valid on the platform: on POSIX a backslash is a name character", () => {
  assert.ok(isInside("/r/repo", "/r/repo") && isInside("/r/repo/sub", "/r/repo"));
  assert.ok(!isInside("/r/repo2", "/r/repo") && !isInside("/r/repo-x", "/r/repo"));
  assert.equal(isInside("/r/repo\\x", "/r/repo"), process.platform === "win32");
});

test("no returned line advises git worktree remove or git branch -D; each not-started line names the worktree or branch it speaks about and says what the owner does", async () => {
  const mustName = (r: { lines: string[] }, ...names: string[]): void => {
    const line = r.lines.find((l) => l.startsWith("cleanup: not started"))!;
    assert.ok(line, r.lines.join("\n"));
    assert.ok(line.includes("the user"), line);
    for (const l of r.lines) assert.ok(!l.includes("worktree sweep") && !l.includes("git worktree remove") && !l.includes("git branch -D") && !l.includes("checks out branch"), l);
    for (const n of names) assert.ok(fwd(line).includes(fwd(n)), `${n} in ${line}`);
  };
  const noStatus = async (): Promise<SafeOpOutcome> => ({ kind: "error", message: "pr_status failed" });
  let w = world();
  try {
    fs.writeFileSync(path.join(w.wt, "dirty.txt"), "d\n");
    const r = await selfFinish(w.deps(), 7);
    mustName(r, w.wt, "branch feat", "docs/close.md");
  } finally {
    w.cleanup();
  }
  w = world();
  try {
    git(w.repo, "checkout", "-q", "-b", "other");
    const wm = path.join(w.root, "repo.worktrees", "onmain");
    git(w.repo, "worktree", "add", "-q", wm, "main");
    const r = await selfFinish(w.deps({ cwd: wm, status: async () => ran({ state: "merged", headRefName: "main", headSha: w.tip }), git: gitIn(wm) }), 7);
    assert.equal(r.spawn, undefined);
    mustName(r, wm, "branch main", "default_branch", "never removed");
  } finally {
    w.cleanup();
  }
  w = world();
  try {
    git(w.repo, "checkout", "-q", "--detach");
    const r = await selfFinish(w.deps({ status: async () => ran({ state: "merged", headRefName: "main", baseRef: "develop", headSha: w.tip }), git: gitIn(w.repo) }), 7);
    mustName(r, "branch main");
  } finally {
    w.cleanup();
  }
  w = world();
  try {
    const r = await selfFinish(w.deps({ status: async () => ran({ state: "merged", headRefName: "main", baseRef: "main", headSha: w.tip }), git: gitIn(w.repo) }), 7);
    mustName(r, w.repo, "never removed");
  } finally {
    w.cleanup();
  }
  w = world();
  try {
    const stray = path.join(w.root, "stray");
    fs.mkdirSync(stray);
    const r = await selfFinish(w.deps({ cwd: stray, git: async (a) => (a[0] === "worktree" ? git(w.repo, ...a) : null) }), 7);
    mustName(r, stray);
  } finally {
    w.cleanup();
  }
  w = world();
  try {
    git(w.wt, "checkout", "-q", "--detach");
    const r = await selfFinish(w.deps({ cwd: w.wt, status: noStatus, git: gitIn(w.wt) }), 7);
    mustName(r, w.wt);
    const orphan = path.join(w.root, "repo.worktrees", "orphan");
    git(w.repo, "worktree", "add", "-q", "--orphan", "-b", "newb", orphan);
    const r2 = await selfFinish(w.deps({ cwd: orphan, status: noStatus, git: gitIn(orphan) }), 7);
    mustName(r2, orphan, "branch newb");
  } finally {
    w.cleanup();
  }
});

test("a copied world works like a freshly built one: its worktree list, feat head, origin and status are the copy's", () => {
  const w = world();
  try {
    const listed = git(w.repo, "worktree", "list", "--porcelain").split(/\r?\n/).filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length));
    assert.ok(listed.some((p) => samePath(p, w.wt) && fwd(p) === fwd(w.wt)), listed.join("\n"));
    assert.equal(git(w.wt, "rev-parse", "HEAD"), w.tip);
    assert.equal(fwd(git(w.repo, "remote", "get-url", "origin")), fwd(path.join(w.root, "origin.git")));
    assert.equal(git(w.wt, "status", "--porcelain"), "");
    assert.equal(git(w.repo, "status", "--porcelain"), "");
  } finally {
    w.cleanup();
  }
});
