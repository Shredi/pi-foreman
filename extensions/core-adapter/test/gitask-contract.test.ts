import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as ask from "../gitask.ts";
import { checkoutKey, resolveCheckout } from "../dirtybase.ts";

const MS = 5_000;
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
  git(repo, "-c", "user.name=Git Contract", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial", "--allow-empty");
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
