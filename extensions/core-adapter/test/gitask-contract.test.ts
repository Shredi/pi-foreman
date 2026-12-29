import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as ask from "../gitask.ts";
import { checkoutKey, resolveCheckout } from "../dirtybase.ts";
import { PermStore } from "../permconfig.ts";
import { CHILD_LIMIT_MS } from "./_childrun.ts";

const MS = CHILD_LIMIT_MS;
const URL = "https://example.invalid/team/project.git";
const real = fs.realpathSync.native;
const root = real(fs.mkdtempSync(path.join(os.tmpdir(), "pf-gitask-")));
const outside = path.join(root, "outside");
const missing = path.join(root, "missing");
const checkouts = path.join(root, "checkouts");
const repo = path.join(checkouts, "main ä");
const linked = path.join(checkouts, "linked ö");
const priorEnv = new Map<string, string | undefined>();
let sha: string;
let treeSha: string;

function env(key: string, value: string | undefined): void {
  if (!priorEnv.has(key)) priorEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", timeout: MS, windowsHide: true });
}

before(() => {
  for (const key of Object.keys(process.env)) if (key.toUpperCase().startsWith("GIT_")) env(key, undefined);
  const config = path.join(root, "git-config");
  env("GIT_CONFIG_GLOBAL", config);
  env("GIT_CONFIG_NOSYSTEM", "1");
  env("GIT_CEILING_DIRECTORIES", root);
  env("LC_ALL", "C");
  // Clearing GIT_CONFIG_* drops the hermetic preload's housekeeping settings.
  fs.writeFileSync(config, "[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n");
  fs.mkdirSync(outside);
  fs.mkdirSync(checkouts);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "--initial-branch=main", "--template=");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "");
  git(repo, "add", "--", "tracked.txt");
  git(repo, "-c", "user.name=Git Contract", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  sha = git(repo, "rev-parse", "HEAD").trim();
  treeSha = git(repo, "rev-parse", "HEAD^{tree}").trim();
  git(repo, "remote", "add", "origin", URL);
  git(repo, "update-ref", "refs/remotes/origin/main", sha);
  git(repo, "branch", "--set-upstream-to=origin/main", "main");
  git(repo, "worktree", "add", "-q", "--track", "-b", "linked", linked, "origin/main");
});

after(() => {
  // Delete fixture-only names before restoring inherited names that can differ only in case on Windows.
  for (const [key, value] of priorEnv) if (value === undefined) delete process.env[key];
  for (const [key, value] of priorEnv) if (value !== undefined) process.env[key] = value;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function stdout(answer: ask.GitAnswer): string {
  assert.ok(answer.ok, JSON.stringify(answer));
  return answer.out;
}

function spelling(raw: string, native: string, segments: number, windows = process.platform === "win32") {
  // Git can spell the temp root differently. Keep the known trailing components
  // and the separators between them; a POSIX backslash is not a separator.
  const separators = windows ? /([/\\]+)/ : /(\/+)/;
  const suffix = (value: string) => value.split(separators).slice(1 - 2 * segments).join("");
  const measured = suffix(raw);
  return {
    nativeSpelling: measured === suffix(native),
    forwardSlashes: measured.includes("/"),
    backSlashes: measured.includes("\\"),
    nfc: measured === measured.normalize("NFC"),
  };
}

test("path spelling ignores the temp root on POSIX", () => {
  assert.deepEqual(spelling("/tmp/with\\backslash-a\u0308/checkouts/main ä", "/tmp/with\\backslash-ä/checkouts/main ä", 2, false), {
    nativeSpelling: true, forwardSlashes: true, backSlashes: false, nfc: true,
  });
});

test("path spelling ignores the temp root on Windows", () => {
  const native = "C:\\Long Temp Name\\rig\\checkouts\\main ä";
  assert.deepEqual(spelling("c:/TEMP~1/rig/checkouts/main ä", native, 2, true), {
    nativeSpelling: false, forwardSlashes: true, backSlashes: false, nfc: true,
  });
  assert.deepEqual(spelling("c:/TEMP~1/rig\\checkouts\\main ä", native, 2, true), {
    nativeSpelling: true, forwardSlashes: false, backSlashes: true, nfc: true,
  });
});

test("all git questions against a primary checkout and linked worktree, outside git, and in a missing folder", async () => {
  const facts = { os: process.platform, outside: {} as Record<string, number | null>, missing: {} as Record<string, number | null>, paths: {} as Record<string, unknown> };
  for (const [cwd, branchName] of [[repo, "main"], [linked, "linked"]]) {
    const top = stdout(await ask.topLevel(cwd, MS));
    const dirs = stdout(await ask.gitDirs(cwd, MS));
    assert.ok(top.endsWith("\n") && dirs.endsWith("\n"), "path stdout keeps its final newline");
    const [gitDir, commonDir, end] = dirs.split(/\r?\n/);
    assert.equal(end, "");
    const topPath = top.replace(/\r?\n$/, "");
    assert.equal(real(topPath), real(cwd));
    assert.equal(real(commonDir), real(path.join(repo, ".git")));
    assert.equal(real(cwd === repo ? gitDir : path.dirname(gitDir)), real(path.join(repo, ".git", ...(cwd === repo ? [] : ["worktrees"]))));
    // Paths below the temp root start with checkouts/<checkout> and may add
    // .git or .git/worktrees/<id>.
    facts.paths[branchName] = {
      top: spelling(topPath, real(cwd), 2),
      gitDir: spelling(gitDir, real(gitDir), cwd === repo ? 3 : 5),
      commonDir: spelling(commonDir, real(commonDir), 3),
      crlf: top.endsWith("\r\n"),
    };
    assert.equal(stdout(await ask.branch(cwd, MS)), `${branchName}\n`);
    assert.equal(stdout(await ask.commit(cwd, MS, "HEAD")), `${sha}\n`);
    assert.equal(stdout(await ask.tree(cwd, MS, sha)), `${treeSha}\n`);
    assert.equal(stdout(await ask.upstreamName(cwd, MS, branchName)), "origin/main\n");
    assert.equal(stdout(await ask.upstreamName(cwd, MS)), "origin/main\n");
    assert.equal(stdout(await ask.remoteUrls(cwd, MS)), `origin\t${URL} (fetch)\norigin\t${URL} (push)\n`);
    assert.equal(stdout(await ask.originUrl(cwd, MS)), `${URL}\n`);
    assert.equal(stdout(await ask.branchMerge(cwd, MS, branchName)), "refs/heads/main\n");
  }

  const questions = {
    topLevel: (cwd: string) => ask.topLevel(cwd, MS),
    gitDirs: (cwd: string) => ask.gitDirs(cwd, MS),
    branch: (cwd: string) => ask.branch(cwd, MS),
    commit: (cwd: string) => ask.commit(cwd, MS, "HEAD"),
    tree: (cwd: string) => ask.tree(cwd, MS, sha),
    upstreamName: (cwd: string) => ask.upstreamName(cwd, MS, "main"),
    remoteUrls: (cwd: string) => ask.remoteUrls(cwd, MS),
    originUrl: (cwd: string) => ask.originUrl(cwd, MS),
    branchMerge: (cwd: string) => ask.branchMerge(cwd, MS, "main"),
  };
  for (const [question, get] of Object.entries(questions)) {
    const away = await get(outside);
    assert.deepEqual(away, { ok: false, status: question === "branchMerge" ? 1 : 128 }, question);
    const absent = await get(missing);
    assert.deepEqual(absent, { ok: false, status: null }, question);
    facts.outside[question] = away.status;
    facts.missing[question] = absent.status;
  }
  git(linked, "switch", "-q", "--detach", sha);
  const detached = await ask.branch(linked, MS);
  assert.deepEqual(detached, { ok: false, status: 1 });
  const measured = { ...facts, detachedBranch: detached.status };
  console.log(JSON.stringify(measured));
  const expected = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "gitask-os.json"), "utf8")) as Partial<Record<NodeJS.Platform, unknown>>;
  const pinned = expected[process.platform];
  // On an unrecorded platform, skip only the fixture comparison; the direct assertions and facts log still run.
  if (pinned !== undefined) assert.deepEqual(measured, pinned, `Git facts for ${process.platform}`);
});

test("sync git questions against both checkouts, outside git, and in a missing folder", () => {
  git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git(repo, "config", "remote.origin.push", "refs/heads/main:refs/heads/main");
  const tracked = "tracked.txt";
  const ignored = "ignored.txt";
  fs.mkdirSync(path.join(repo, ".git", "info"), { recursive: true });
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), `\n${ignored}\n`);
  git(linked, "switch", "-q", "linked");
  for (const [cwd, branchName] of [[repo, "main"], [linked, "linked"]]) {
    assert.equal(real(stdout(ask.topLevelSync(cwd, MS)).trimEnd()), real(cwd));
    const common = stdout(ask.commonDir(cwd, MS));
    assert.equal(common, git(cwd, "rev-parse", "--git-common-dir"));
    assert.ok(common.endsWith("\n"));
    assert.equal(real(path.resolve(cwd, common.trimEnd())), real(path.join(repo, ".git")));
    assert.deepEqual(ask.superproject(cwd, MS), { ok: true, out: "" });
    assert.equal(stdout(ask.branchSync(cwd, MS)), `${branchName}\n`);
    assert.equal(stdout(ask.remoteHead(cwd, MS)), "origin/main\n");
    assert.equal(stdout(ask.head(cwd, MS)), `${sha}\n`);
    assert.deepEqual(ask.mergeHead(cwd, MS), { ok: false, status: 1 });
    const merge = path.resolve(cwd, git(cwd, "rev-parse", "--git-path", "MERGE_HEAD").trim());
    fs.writeFileSync(merge, `${sha}\n`);
    assert.equal(stdout(ask.mergeHead(cwd, MS)), `${sha}\n`);
    fs.unlinkSync(merge);
    const short = stdout(ask.shortHead(cwd, MS));
    assert.equal(short, git(cwd, "rev-parse", "--short", "HEAD"));
    assert.ok(short.trimEnd().length < sha.length, "short HEAD must be shorter than the full object ID");
    assert.equal(stdout(ask.upstreamNameSync(cwd, MS)), "origin/main\n");
    assert.equal(stdout(ask.remoteNames(cwd, MS)), "origin\n");
    const listing = stdout(ask.worktrees(cwd, MS));
    assert.ok(listing.endsWith("\n\n"));
    assert.deepEqual([...listing.matchAll(/^worktree (.*)$/gm)].map((m) => real(m[1])), [real(repo), real(linked)]);
    assert.deepEqual([...listing.matchAll(/^branch refs\/heads\/(.*)$/gm)].map((m) => m[1]), ["main", "linked"]);
    assert.equal(stdout(ask.tracked(cwd, MS, tracked)), `${tracked}\n`);
    assert.deepEqual(ask.tracked(cwd, MS, ignored), { ok: false, status: 1 });
    assert.deepEqual(ask.ignored(cwd, MS, ignored), { ok: true, out: "" });
    assert.deepEqual(ask.ignored(cwd, MS, tracked), { ok: false, status: 1 });
    assert.equal(stdout(ask.pushConfig(cwd, MS)), "remote.origin.push refs/heads/main:refs/heads/main\n");
  }
  const questions = {
    topLevel: (cwd: string) => ask.topLevelSync(cwd, MS),
    commonDir: (cwd: string) => ask.commonDir(cwd, MS),
    superproject: (cwd: string) => ask.superproject(cwd, MS),
    branch: (cwd: string) => ask.branchSync(cwd, MS),
    remoteHead: (cwd: string) => ask.remoteHead(cwd, MS),
    head: (cwd: string) => ask.head(cwd, MS),
    mergeHead: (cwd: string) => ask.mergeHead(cwd, MS),
    shortHead: (cwd: string) => ask.shortHead(cwd, MS),
    upstreamName: (cwd: string) => ask.upstreamNameSync(cwd, MS),
    remoteNames: (cwd: string) => ask.remoteNames(cwd, MS),
    worktrees: (cwd: string) => ask.worktrees(cwd, MS),
    tracked: (cwd: string) => ask.tracked(cwd, MS, tracked),
    ignored: (cwd: string) => ask.ignored(cwd, MS, ignored),
    pushConfig: (cwd: string) => ask.pushConfig(cwd, MS),
  };
  // New facts are direct assertions rather than additions to the measured OS fixture.
  for (const [question, get] of Object.entries(questions)) {
    assert.deepEqual(get(outside), { ok: false, status: question === "pushConfig" ? 1 : 128 }, question);
    assert.deepEqual(get(missing), { ok: false, status: null }, question);
  }
  git(linked, "switch", "-q", "--detach", sha);
  assert.deepEqual(ask.branchSync(linked, MS), { ok: false, status: 1 });
});

test("superproject returns a nonempty path from a submodule", () => {
  const parent = fs.mkdtempSync(path.join(root, "superproject-"));
  git(parent, "init", "-q", "--template=");
  git(parent, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "--", repo, "module");
  const cwd = path.join(parent, "module");
  const top = stdout(ask.superproject(cwd, MS));
  assert.equal(top, git(cwd, "rev-parse", "--show-superproject-working-tree"));
  assert.equal(real(top.trimEnd()), real(parent));
});

test("ref questions verify refs and peel an annotated tag other than HEAD", async () => {
  const cwd = fs.mkdtempSync(path.join(root, "verify-refs-"));
  git(cwd, "init", "-q", "--template=");
  const invalid = { ok: false, status: 1 };
  assert.deepEqual(ask.head(cwd, MS), invalid);
  assert.deepEqual(await ask.commit(cwd, MS, "missing-ref"), invalid);
  assert.deepEqual(await ask.tree(cwd, MS, "missing-ref"), invalid);

  const author = ["-c", "user.name=Git Contract", "-c", "user.email=test@example.invalid"];
  git(cwd, ...author, "commit", "-qm", "empty", "--allow-empty");
  const first = git(cwd, "rev-parse", "HEAD");
  const firstTree = git(cwd, "rev-parse", "HEAD^{tree}");
  git(cwd, ...author, "tag", "-am", "first release", "release");
  fs.writeFileSync(path.join(cwd, "file.txt"), "contents");
  git(cwd, "add", "--", "file.txt");
  git(cwd, ...author, "commit", "-qm", "nonempty");
  assert.equal(stdout(await ask.commit(cwd, MS, "release")), first);
  assert.equal(stdout(await ask.tree(cwd, MS, first.trimEnd())), firstTree);
  git(cwd, "update-ref", "refs/remotes/origin/HEAD", first.trimEnd());
  assert.deepEqual(ask.remoteHead(cwd, MS), invalid);
});

test("an explicit branch selects its own upstream and merge ref", async () => {
  git(repo, "update-ref", "refs/remotes/origin/other", sha);
  git(repo, "branch", "--track", "other", "origin/other");
  assert.equal(stdout(await ask.upstreamName(repo, MS, "other")), "origin/other\n");
  assert.equal(stdout(await ask.branchMerge(repo, MS, "other")), "refs/heads/other\n");
});

test("tracked and ignored treat a leading dash as part of the path", () => {
  const cwd = fs.mkdtempSync(path.join(root, "dash-paths-"));
  git(cwd, "init", "-q", "--template=");
  fs.writeFileSync(path.join(cwd, "-tracked.txt"), "");
  git(cwd, "add", "--", "-tracked.txt");
  fs.writeFileSync(path.join(cwd, ".gitignore"), "-ignored.txt\n");
  assert.equal(stdout(ask.tracked(cwd, MS, "-tracked.txt")), "-tracked.txt\n");
  assert.deepEqual(ask.ignored(cwd, MS, "-ignored.txt"), { ok: true, out: "" });
});

test("push config includes a branch push remote and excludes similarly named keys", () => {
  const cwd = fs.mkdtempSync(path.join(root, "push-config-"));
  git(cwd, "init", "-q", "--template=");
  git(cwd, "config", "branch.main.pushRemote", "origin");
  git(cwd, "config", "prefix.remote.origin.push", "not-a-remote");
  git(cwd, "config", "remote.origin.pushurl", URL);
  assert.equal(stdout(ask.pushConfig(cwd, MS)), "branch.main.pushremote origin\n");
});

test("immediate sync start errors in an argument and cwd throw", () => {
  assert.throws(() => ask.tracked(repo, MS, "tracked.txt\0"), { code: "ERR_INVALID_ARG_VALUE" });
  assert.throws(() => ask.topLevelSync(`${repo}\0`, MS), { code: "ERR_INVALID_ARG_VALUE" });
});

test("immediate start errors in a ref and cwd reject", async () => {
  await assert.rejects(ask.commit(repo, MS, "HEAD\0"), { code: "ERR_INVALID_ARG_VALUE" });
  await assert.rejects(ask.topLevel(`${repo}\0`, MS), { code: "ERR_INVALID_ARG_VALUE" });
});

test("a timeout from execFile has no git exit status", async () => {
  const cwd = fs.mkdtempSync(path.join(root, "timeout-"));
  git(cwd, "init", "-q", "--template=");
  // Give real git more than 1 ms of config parsing, without relying on shell
  // sleeps, a fake git or remote I/O. The requested key is after the padding.
  fs.appendFileSync(path.join(cwd, ".git", "config"), `[padding]\n${"key = abcdefghijklmnop\n".repeat(200_000)}[branch "main"]\nmerge = refs/heads/main\n`);
  assert.deepEqual(await ask.branchMerge(cwd, 1, "main"), { ok: false, status: null });
});

test("a sync timeout has no git exit status", () => {
  const cwd = fs.mkdtempSync(path.join(root, "sync-timeout-"));
  git(cwd, "init", "-q", "--template=");
  fs.appendFileSync(path.join(cwd, ".git", "config"), `[padding]\n${"key = abcdefghijklmnop\n".repeat(200_000)}[remote "origin"]\npush = main\n`);
  assert.deepEqual(ask.pushConfig(cwd, 1), { ok: false, status: null });
});

test("a test minimum raises a shorter limit, lowers none, and null restores the caller's own limit", async (t) => {
  const cwd = fs.mkdtempSync(path.join(root, "min-timeout-"));
  git(cwd, "init", "-q", "--template=");
  fs.appendFileSync(path.join(cwd, ".git", "config"), `[padding]\n${"key = abcdefghijklmnop\n".repeat(200_000)}[branch "main"]\nmerge = refs/heads/main\npushRemote = origin\n`);
  t.after(() => ask.setGitMinTimeoutForTest(null));
  const both = async (ms: number) => [await ask.branchMerge(cwd, ms, "main"), ask.pushConfig(cwd, ms)];
  const answers = [{ ok: true, out: "refs/heads/main\n" }, { ok: true, out: "branch.main.pushremote origin\n" }];
  const timeouts = [{ ok: false, status: null }, { ok: false, status: null }];
  assert.deepEqual(await both(1), timeouts, "the default is the caller's own limit");
  ask.setGitMinTimeoutForTest(MS);
  assert.deepEqual(await both(1), answers);
  ask.setGitMinTimeoutForTest(1);
  assert.deepEqual(await both(MS), answers, "a longer limit of the caller stays");
  ask.setGitMinTimeoutForTest(null);
  assert.deepEqual(await both(1), timeouts);
});

test("a sync buffer error is a failure even if git exits zero", () => {
  const cwd = fs.mkdtempSync(path.join(root, "sync-buffer-"));
  git(cwd, "init", "-q", "--template=");
  fs.appendFileSync(path.join(cwd, ".git", "config"), `[remote "origin"]\n${`push = ${"x".repeat(1024)}\n`.repeat(1100)}`);
  const answer = ask.pushConfig(cwd, MS);
  assert.equal(answer.ok, false);
  assert.ok(!("out" in answer), "buffer errors must not expose partial stdout");
});

test("a worktree list over 1 MiB still checks project permissions in the primary checkout", () => {
  const base = fs.mkdtempSync(path.join(root, "perm-buffer-"));
  const main = path.join(base, "main");
  const round = path.join(base, "linked");
  fs.mkdirSync(main);
  git(main, "init", "-q", "--initial-branch=main", "--template=");
  git(main, "-c", "user.name=Git Contract", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial", "--allow-empty");
  git(main, "worktree", "add", "-qb", "linked", round);
  // Porcelain lists stale worktree metadata as well as live checkouts.
  // Long recorded paths put the output over 1 MiB without thousands of folders.
  for (let i = 0; i < 8; i++) {
    const id = `stale-${i}`;
    const admin = path.join(main, ".git", "worktrees", id);
    fs.mkdirSync(admin);
    fs.writeFileSync(path.join(admin, "HEAD"), `ref: refs/heads/${id}\n`);
    fs.writeFileSync(path.join(admin, "commondir"), "../..\n");
    fs.writeFileSync(path.join(admin, "gitdir"), `${path.join(base, "x".repeat(160 * 1024), id, ".git")}\n`);
  }
  const listing = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: round, maxBuffer: 2 * 1024 * 1024, timeout: MS, windowsHide: true });
  assert.ok(listing.length > 1024 * 1024, `fixture emitted only ${listing.length} bytes`);
  for (const dir of [main, round]) {
    fs.mkdirSync(path.join(dir, ".workflow"));
    fs.writeFileSync(path.join(dir, ".workflow", "permissions.json"), JSON.stringify({ classifier: { allow: ["A benign fixture sentence"] } }));
  }
  fs.writeFileSync(path.join(round, ".gitignore"), ".workflow/\n");
  const store = new PermStore({ cwd: round, home: base, agentDir: path.join(base, "agent") });
  assert.equal(real(store.main()), real(main));
  const perms = store.resolve();
  assert.equal(perms.projectTrusted, false);
  assert.deepEqual(perms.allow, []);
});

test("the sync seam answers before starting git, can fall through, and resets", () => {
  const calls: unknown[][] = [];
  const cwd = `${repo}\0`;
  const rel = "tracked.txt\0";
  ask.setGitAnswerForTest((...args) => {
    calls.push(args);
    return args[0] === "tracked" ? { ok: true, out: "replacement\n" } : null;
  });
  try {
    assert.deepEqual(ask.tracked(cwd, MS, rel), { ok: true, out: "replacement\n" });
    assert.deepEqual(ask.branchSync(repo, MS), { ok: true, out: "main\n" });
    assert.deepEqual(calls, [["tracked", cwd, rel], ["branch", repo, undefined]]);
  } finally {
    ask.setGitAnswerForTest(null);
  }
  assert.equal(stdout(ask.branchSync(repo, MS)), "main\n");
});

test("resolveCheckout still answers when Git writes more than 1 MiB to stderr", async (t) => {
  const cwd = fs.mkdtempSync(path.join(root, "trace-"));
  git(cwd, "init", "-q", "--template=");
  // Trace2 logs each matching config entry. One file write keeps the fixture cheap.
  const remote = "r".repeat(512);
  const config = Array.from({ length: 2048 }, (_, i) => `[branch "trace-${i}"]\nremote = ${remote}\n`).join("");
  fs.appendFileSync(path.join(cwd, ".git", "config"), config);
  for (const [key, value] of Object.entries({ GIT_TRACE2_EVENT: "1", GIT_TRACE2_CONFIG_PARAMS: "branch.*" })) {
    const prior = process.env[key];
    t.after(() => {
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    });
    process.env[key] = value;
  }
  const trace = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, maxBuffer: 8 * 1024 * 1024, timeout: MS, windowsHide: true });
  assert.ifError(trace.error);
  assert.equal(trace.status, 0);
  assert.ok(trace.stderr.length > 1024 * 1024, `fixture emitted only ${trace.stderr.length} bytes on stderr`);
  assert.deepEqual(await resolveCheckout(cwd), { top: real(cwd), key: checkoutKey(cwd) });
});

test("the seam answers before starting git, can fall through, and resets", async () => {
  const calls: unknown[][] = [];
  const cwd = `${repo}\0`;
  const ref = "HEAD\0";
  ask.setGitAnswerForTest((...args) => {
    calls.push(args);
    return args[0] === "commit" ? { ok: true, out: "replacement\n" } : null;
  });
  try {
    assert.deepEqual(await ask.commit(cwd, MS, ref), { ok: true, out: "replacement\n" });
    assert.deepEqual(await ask.branch(repo, MS), { ok: true, out: "main\n" });
    assert.deepEqual(calls, [["commit", cwd, ref], ["branch", repo, undefined]]);
  } finally {
    ask.setGitAnswerForTest(null);
  }
  assert.equal(stdout(await ask.commit(repo, MS, "HEAD")), `${sha}\n`);
});
