import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { branch, topLevelSync } from "../gitask.ts";
import { liveDir } from "../livestate.ts";
import { answerForTest } from "./_gitask.ts";
import { isolateGitEnvForFile } from "./_gitask-env.ts";
import { lightSpawner } from "./_light-spawner.ts";
import { world } from "./_r46world.ts";

isolateGitEnvForFile();
const MS = 5_000;

function lastOnly() {
  const callbacks: (() => void | Promise<void>)[] = [];
  return {
    after: (fn: () => void | Promise<void>) => { callbacks.push(fn); },
    count: () => callbacks.length,
    finish: async () => { await callbacks.at(-1)?.(); },
  };
}

function interceptRemove(t: TestContext, beforeRemove: (dir: unknown) => void) {
  const rm = fs.rmSync;
  const mocked = t.mock.method(fs, "rmSync", (...args: Parameters<typeof rm>) => {
    beforeRemove(args[0]);
    return rm(...args);
  });
  syncBuiltinESMExports();
  return () => { mocked.mock.restore(); syncBuiltinESMExports(); };
}

test("r46world's last-only callback removes the snapshot and world before reporting a caught Git violation", async (t) => {
  const hook = lastOnly();
  const saved = process.env.PI_CODING_AGENT_DIR;
  const w = world(hook, { spawner: lightSpawner() });
  const root = path.dirname(w.project);
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const snap = await w.snapshot();
  t.after(() => fs.rmSync(snap.dir, { force: true, recursive: true }));
  // The rig's placeholder .git directory is not a repository, until it has a HEAD marker.
  const empty = answerForTest("topLevel", w.project);
  fs.writeFileSync(path.join(w.project, ".git", "HEAD"), "ref: refs/heads/test\n");
  try {
    assert.throws(() => topLevelSync(w.project, MS), /git: "real"/);
  } finally {
    await assert.rejects(hook.finish, /topLevel.*project.*git: "real"/);
  }
  assert.deepEqual(empty, { ok: false, status: 128 });
  assert.equal(hook.count(), 1);
  assert.equal(fs.existsSync(snap.dir), false);
  assert.equal(fs.existsSync(root), false);
  assert.equal(process.env.PI_CODING_AGENT_DIR, saved);
  assert.equal(answerForTest("topLevel", w.project), null);
});

test("r46world's real option lets named questions see its repository", async () => {
  const defaultHook = lastOnly();
  const hook = lastOnly();
  const noRepo = world(defaultHook);
  const w = world(hook, { git: "real" });
  try {
    execFileSync("git", ["init", "-q", "--initial-branch=rig", "--template="], { cwd: w.project, timeout: MS, windowsHide: true });
    assert.deepEqual(await branch(w.project, MS), { ok: true, out: "rig\n" });
    assert.deepEqual(answerForTest("topLevel", noRepo.project), { ok: false, status: 128 });
  } finally {
    try { await hook.finish(); } finally { await defaultHook.finish(); }
  }
});

test("r46world ends the Git registration and removes the world even if snapshot removal throws", async (t) => {
  const hook = lastOnly();
  const saved = process.env.PI_CODING_AGENT_DIR;
  const w = world(hook);
  const root = path.dirname(w.project);
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const { dir } = await w.snapshot();
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const restore = interceptRemove(t, (target) => {
    if (target === dir) throw Object.assign(new Error("snapshot removal fixture"), { code: "EIO" });
  });
  try {
    await assert.rejects(hook.finish, /could not remove .*?-snap: EIO/);
    assert.equal(fs.existsSync(root), false);
    assert.equal(process.env.PI_CODING_AGENT_DIR, saved);
    assert.equal(answerForTest("topLevel", w.project), null);
  } finally {
    restore();
  }
});

test("r46world shuts a partial adapter startup down before removing the world and ending the registration", async (t) => {
  const hook = lastOnly();
  const saved = process.env.PI_CODING_AGENT_DIR;
  const w = world(hook, { spawner: lightSpawner() });
  const root = path.dirname(w.project);
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const live = path.join(liveDir(process.env.PI_CODING_AGENT_DIR!), `${process.env.PI_INTERCOM_SESSION_ID}.json`);
  let startupAnswer: unknown;
  let stateAtRemoval: unknown;
  let answerAtRemoval: unknown;
  // Fail when session_start reads its saved entries after it has started live state.
  Object.defineProperty(w.entries, "0", { configurable: true, get() {
    if (!fs.existsSync(live)) return undefined;
    startupAnswer = answerForTest("topLevel", w.project);
    throw new Error("partial adapter startup fixture");
  } });
  try {
    await assert.rejects(w.adapter(), /partial adapter startup fixture/);
  } finally {
    w.entries.length = 0;
    const restore = interceptRemove(t, (target) => {
      if (target === root && fs.existsSync(live)) {
        stateAtRemoval = (JSON.parse(fs.readFileSync(live, "utf8")) as { state: string }).state;
        answerAtRemoval = answerForTest("topLevel", w.project);
      }
    });
    try { await hook.finish(); } finally { restore(); }
  }
  assert.equal(stateAtRemoval, "done", "the partially started adapter was shut down");
  assert.deepEqual(startupAnswer, { ok: false, status: 128 });
  assert.deepEqual(answerAtRemoval, startupAnswer, "Git stayed registered throughout removal");
  assert.equal(fs.existsSync(root), false);
  assert.equal(process.env.PI_CODING_AGENT_DIR, saved);
  assert.equal(answerForTest("topLevel", w.project), null);
});

test("sharedWorld continues past a throwing teardown without unregistering another shared world", () => {
  // Run real node:test hooks in isolation: the first shared world's teardown is meant to fail its suite.
  const worlds = new URL("./_r46world.ts", import.meta.url).href;
  const gitask = new URL("./_gitask.ts", import.meta.url).href;
  const script = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import path from "node:path";
    import { test } from "node:test";
    import { sharedWorld } from ${JSON.stringify(worlds)};
    import { answerForTest } from ${JSON.stringify(gitask)};
    let failed, retried, other;
    const get = sharedWorld({}, async (w) => {
      if (failed) { retried = w.project; return; }
      failed = path.dirname(w.project);
      throw new Error("retry the shared build");
    });
    const rm = fs.rmSync;
    const getOther = sharedWorld({}, async (w) => { other = w.project; });
    process.on("exit", () => {
      rm(failed, { force: true, recursive: true });
      const retriedRemoved = !fs.existsSync(path.dirname(retried));
      const otherRemoved = !fs.existsSync(path.dirname(other));
      for (const project of [retried, other]) {
        const root = path.dirname(project);
        rm(root, { force: true, recursive: true });
        rm(root + "-snap", { force: true, recursive: true });
      }
      assert.ok(retriedRemoved, "the shared world's later teardown ran");
      assert.ok(otherRemoved, "the other shared world cleaned up");
      assert.deepEqual([failed, retried, other].map((dir) => answerForTest("topLevel", dir)), [null, null, null]);
      console.log("all shared worlds unregistered");
    });
    test("build the shared worlds", async () => {
      await assert.rejects(get, /retry the shared build/);
      await get();
      await getOther();
      fs.rmSync = (dir, ...args) => {
        if (dir === failed) throw Object.assign(new Error("shared removal fixture"), { code: "EIO" });
        if (dir === path.dirname(retried) && answerForTest("topLevel", failed) === null &&
            answerForTest("topLevel", other)?.status === 128) console.log("other world still registered");
        return rm(dir, ...args);
      };
      syncBuiltinESMExports();
    });
  `;
  const node = process.versions.bun ? "node" : process.execPath;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(node, ["--input-type=module", "--eval", script], { env, encoding: "utf8", timeout: 15_000, windowsHide: true });
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  assert.match(output, /could not remove .*: EIO/, output);
  assert.match(output, /other world still registered/, output);
  assert.match(output, /all shared worlds unregistered/, output);
});
