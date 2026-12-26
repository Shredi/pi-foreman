import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as ask from "../gitask.ts";
import { answerForTest, useGit } from "./_gitask.ts";
import { isolateGitEnv } from "./_gitask-env.ts";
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
} satisfies Record<Exclude<keyof typeof ask, "setGitAnswerForTest" | "setGitMinTimeoutForTest">, (cwd: string) => ask.GitAnswer | Promise<ask.GitAnswer>>;

test('every "none" answer matches real git outside a repository, including in a missing cwd', async (t) => {
  const root = fs.realpathSync.native(mkTestTmp("pf-gitask-none-"));
  t.after(() => rmTestTmp(root));
  t.after(isolateGitEnv(root));
  const empty = path.join(root, "empty");
  const missing = path.join(empty, "missing");
  fs.mkdirSync(empty);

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
  const measured = {
    os: process.platform,
    outside: Object.fromEntries(real.map(({ name, empty }) => [name, empty.ok ? 0 : empty.status])),
    missing: Object.fromEntries(real.map(({ name, missing }) => [name, missing.ok ? 0 : missing.status])),
  };
  console.log(JSON.stringify(measured));
  const expected = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "gitask-none-os.json"), "utf8")) as Partial<Record<NodeJS.Platform, unknown>>;
  const pinned = expected[process.platform];
  // On an unrecorded platform, skip only the fixture comparison; the direct assertions and facts log still run.
  if (pinned !== undefined) assert.deepEqual(measured, pinned, `Git facts for ${process.platform}`);
});
