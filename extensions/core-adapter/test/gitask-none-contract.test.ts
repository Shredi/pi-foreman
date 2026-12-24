import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as ask from "../gitask.ts";
import { answerForTest, useGit } from "./_gitask.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const MS = 5_000;

const questions = {
  topLevel: (cwd) => ask.topLevel(cwd, MS),
  gitDirs: (cwd) => ask.gitDirs(cwd, MS),
  branch: (cwd) => ask.branch(cwd, MS),
  commit: (cwd) => ask.commit(cwd, MS, "HEAD"),
  tree: (cwd) => ask.tree(cwd, MS, "HEAD"),
  upstreamName: (cwd) => ask.upstreamName(cwd, MS, "main"),
  remoteUrls: (cwd) => ask.remoteUrls(cwd, MS),
  originUrl: (cwd) => ask.originUrl(cwd, MS),
  branchMerge: (cwd) => ask.branchMerge(cwd, MS, "main"),
  topLevelSync: (cwd) => ask.topLevelSync(cwd, MS),
  commonDir: (cwd) => ask.commonDir(cwd, MS),
  superproject: (cwd) => ask.superproject(cwd, MS),
  branchSync: (cwd) => ask.branchSync(cwd, MS),
  remoteHead: (cwd) => ask.remoteHead(cwd, MS),
  head: (cwd) => ask.head(cwd, MS),
  mergeHead: (cwd) => ask.mergeHead(cwd, MS),
  shortHead: (cwd) => ask.shortHead(cwd, MS),
  upstreamNameSync: (cwd) => ask.upstreamNameSync(cwd, MS),
  remoteNames: (cwd) => ask.remoteNames(cwd, MS),
  worktrees: (cwd) => ask.worktrees(cwd, MS),
  tracked: (cwd) => ask.tracked(cwd, MS, "file.txt"),
  ignored: (cwd) => ask.ignored(cwd, MS, "file.txt"),
  pushConfig: (cwd) => ask.pushConfig(cwd, MS),
} satisfies Record<Exclude<keyof typeof ask, "setGitAnswerForTest">, (cwd: string) => ask.GitAnswer | Promise<ask.GitAnswer>>;

function clearGitEnv(): void {
  for (const key of Object.keys(process.env)) if (key.toUpperCase().startsWith("GIT_")) delete process.env[key];
}

test('every "none" answer matches real git outside a repository, including in a missing cwd', async (t) => {
  const root = fs.realpathSync.native(mkTestTmp("pf-gitask-none-"));
  const saved = Object.entries(process.env).filter(([key]) => key.toUpperCase().startsWith("GIT_"));
  t.after(() => {
    clearGitEnv();
    for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
    rmTestTmp(root);
  });
  clearGitEnv();
  const empty = path.join(root, "empty");
  const missing = path.join(empty, "missing");
  fs.mkdirSync(empty);
  process.env.GIT_CEILING_DIRECTORIES = root;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_GLOBAL = path.join(root, "git-config");
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, "");

  const real = [];
  for (const [name, get] of Object.entries(questions)) real.push({ name, get, empty: await get(empty), missing: await get(missing) });
  const end = useGit(t, empty, "none");
  try {
    assert.notEqual(answerForTest("topLevel", empty), null, "none must not fall through to real git");
    for (const q of real) {
      assert.deepEqual(await q.get(empty), q.empty, `${q.name} in an empty folder`);
      assert.deepEqual(await q.get(missing), q.missing, `${q.name} in a missing folder`);
    }
  } finally {
    end();
  }
  console.log(JSON.stringify({
    os: process.platform,
    outside: Object.fromEntries(real.map(({ name, empty }) => [name, empty.ok ? 0 : empty.status])),
    missing: Object.fromEntries(real.map(({ name, missing }) => [name, missing.ok ? 0 : missing.status])),
  }));
});
