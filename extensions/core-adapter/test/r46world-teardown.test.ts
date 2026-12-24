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
import { r11Rig } from "./_r11rig.ts";
import { mkTestTmp } from "./_tmpbase.ts";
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

function sharedHooksProbe(buildOrder: readonly string[], violations: readonly string[] = []) {
  const script = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import path from "node:path";
    import { after, test } from "node:test";
    import { KEYS, sharedWorld } from ${JSON.stringify(new URL("./_r46world.ts", import.meta.url).href)};
    import { answerForTest } from ${JSON.stringify(new URL("./_gitask.ts", import.meta.url).href)};
    const order = ${JSON.stringify(buildOrder)};
    const violations = ${JSON.stringify(violations)};
    // Check both restoring set values and deleting ones introduced by the rig.
    process.env.PI_CODING_AGENT_DIR = "original agent dir";
    delete process.env.PI_INTERCOM_SESSION_ID;
    process.env.PI_FOREMAN_HANDOFF_DIR = "original handoff dir";
    const env = () => KEYS.map((key) => process.env[key]);
    const saved = env();
    const projects = { a: [], b: [] };
    const count = (name) => order.filter((step) => step[0] === name).length;
    const observe = () => Object.values(projects).map((dirs) => dirs.map((dir) => [
      fs.existsSync(path.dirname(dir)), answerForTest("topLevel", dir),
    ]));
    const gone = (name) => Array.from({ length: count(name) }, () => [false, null]);
    const alive = (name) => Array.from({ length: count(name) }, () => [true, { ok: false, status: 128 }]);
    const getA = sharedWorld({ handoff: true }, async (w) => {
      projects.a.push(w.project);
      if (order[0] === "a fails" && projects.a.length === 1) throw new Error("retry the observer build");
    });
    let between, afterB;
    after(() => { between = observe(); });
    const getB = sharedWorld({}, async (w) => { projects.b.push(w.project); });
    after(() => { afterB = observe(); });
    if (violations.length > 1) sharedWorld({}, async () => { assert.fail("unused shared world built"); });
    process.on("exit", () => {
      const final = observe();
      for (const dir of Object.values(projects).flat()) {
        const root = path.dirname(dir);
        fs.rmSync(root, { force: true, recursive: true });
        fs.rmSync(root + "-snap", { force: true, recursive: true });
      }
      assert.deepEqual(between, [gone("a"), alive("b")], "observer between shared hooks");
      const cleaned = [gone("a"), gone("b")];
      // For the single error B is the final hook; reporting there skips the observer after it.
      assert.deepEqual(afterB, violations.length === 1 ? undefined : cleaned, "observer after B's hook");
      assert.deepEqual(final, cleaned);
      assert.deepEqual(env(), saved, "restore the environment before the first build");
      console.log("shared hook observers passed");
    });
    test("build the shared worlds", async () => {
      for (const step of order) {
        if (step === "a fails") await assert.rejects(getA, /retry the observer build/);
        else await (step === "a" ? getA : getB)();
      }
      for (const name of violations) {
        assert.throws(() => answerForTest("sharedFailure" + name, projects[name][0]), /git: "real"/);
      }
    });
  `;
  const node = process.versions.bun ? "node" : process.execPath;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const dir = mkTestTmp("pf-shared-hooks-");
  try {
    const child = path.join(dir, "hooks.test.mjs");
    fs.writeFileSync(child, script);
    const result = spawnSync(node, ["--test", "--test-reporter=tap", child], { env, encoding: "utf8", timeout: 15_000, windowsHide: true });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  } finally {
    fs.rmSync(dir, { force: true, recursive: true });
  }
}

for (const [label, order] of [
  ["are built in registration order", ["a", "b"]],
  ["are built in reverse order", ["b", "a"]],
  ["skip the first build", ["b"]],
  ["skip the last build", ["a"]],
  ["retry a failed build", ["a fails", "b", "a"]],
] as const) {
  test(`shared hooks keep their registration order when worlds ${label}`, () => {
    const { status, output } = sharedHooksProbe(order);
    assert.equal(status, 0, output);
    assert.match(output, /shared hook observers passed/, output);
  });
}

for (const [label, violations] of [["one error unchanged", ["a"]], ["several errors together", ["a", "b"]]] as const) {
  test(`shared hooks report ${label} once at an unbuilt last hook`, () => {
    const { status, output } = sharedHooksProbe(violations, violations);
    assert.equal(status, 1, output);
    assert.match(output, /shared hook observers passed/, output);
    assert.equal(output.match(/failureType: 'hookFailed'/g)?.length, 1, output);
    if (violations.length === 1) {
      assert.match(output, /error: 'gitask sharedFailurea/, output);
      assert.doesNotMatch(output, /AggregateError/, output);
    } else {
      assert.match(output, /name: 'AggregateError'/, output);
      assert.match(output, /gitask sharedFailurea[\s\S]*gitask sharedFailureb/, output);
    }
  });
}

for (const [label, first, second] of [
  ["two r46 worlds", "world", "world"],
  ["two r11 rigs", "r11Rig", "r11Rig"],
  ["an r11 rig and an r46 world", "r11Rig", "world"],
] as const) {
  test(`${label} on one Node test context all clean up before reporting Git violations`, () => {
    // Let Node run the actual hooks and report the intentional teardown failure.
    const script = `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import path from "node:path";
      import { test } from "node:test";
      import { r11Rig } from ${JSON.stringify(new URL("./_r11rig.ts", import.meta.url).href)};
      import { world } from ${JSON.stringify(new URL("./_r46world.ts", import.meta.url).href)};
      import { answerForTest } from ${JSON.stringify(new URL("./_gitask.ts", import.meta.url).href)};
      const saved = process.env.PI_CODING_AGENT_DIR;
      const projects = [];
      let between;
      const observe = () => ({
        folders: projects.map((project) => fs.existsSync(path.dirname(project))),
        registrations: projects.map((project) => answerForTest("topLevel", project)),
        agent: process.env.PI_CODING_AGENT_DIR,
      });
      process.on("exit", () => {
        for (const project of projects) fs.rmSync(path.dirname(project), { force: true, recursive: true });
      });
      test("record Git violations", async (t) => {
        projects.push((await ${first}(t)).project);
        t.after(() => { between = observe(); });
        projects.push((await ${second}(t)).project);
        assert.throws(() => answerForTest("firstFixtureQuestion", projects[0]), /git: "real"/);
        ${first === "r11Rig" ? 'assert.throws(() => answerForTest("secondFixtureQuestion", projects[1]), /git: "real"/);' : ""}
      });
      test("observe complete teardown", () => {
        assert.deepEqual(observe(), { folders: [false, false], registrations: [null, null], agent: saved });
        assert.deepEqual(between, { folders: [false, true], registrations: [null, { ok: false, status: 128 }], agent: saved });
      });
    `;
    const node = process.versions.bun ? "node" : process.execPath;
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(node, ["--test-reporter=tap", "--input-type=module", "--eval", script], { env, encoding: "utf8", timeout: 15_000, windowsHide: true });
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.equal(result.status, 1, output);
    assert.match(output, /^not ok 1 - record Git violations/m, output);
    assert.match(output, /^ok 2 - observe complete teardown/m, output);
    assert.match(output, /gitask firstFixtureQuestion/, output);
    if (first === "r11Rig") assert.match(output, /gitask secondFixtureQuestion/, output);
  });
}

for (const [name, make] of [["r46world", world], ["r11Rig", r11Rig]] as const) {
  test(`${name} reports a failed removal together with a caught Git violation`, async (t) => {
    const hook = lastOnly();
    const saved = process.env.PI_CODING_AGENT_DIR;
    const rig = await make(hook);
    const root = path.dirname(rig.project);
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    const target = "snapshot" in rig ? (await rig.snapshot()).dir : root;
    t.after(() => fs.rmSync(target, { force: true, recursive: true }));
    assert.throws(() => answerForTest("fixtureQuestion", rig.project), /git: "real"/);
    const restore = interceptRemove(t, (dir) => {
      if (dir === target) throw Object.assign(new Error("removal fixture"), { code: "EIO" });
    });
    try {
      await assert.rejects(hook.finish, (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, 2);
        assert.match(String(error.errors[0]), /could not remove .*: EIO/);
        assert.match(String(error.errors[1]), /gitask fixtureQuestion/);
        assert.match(error.message, /could not remove .*: EIO[\s\S]*gitask fixtureQuestion/);
        return true;
      });
    } finally {
      restore();
    }
    if (target !== root) assert.equal(fs.existsSync(root), false);
    assert.equal(process.env.PI_CODING_AGENT_DIR, saved);
    assert.equal(answerForTest("topLevel", rig.project), null);
  });
}

test("manually run rig callbacks restore the original environment after the last rig", async () => {
  const callbacks: (() => void | Promise<void>)[] = [];
  const hook = { after: (fn: () => void | Promise<void>) => void callbacks.push(fn) };
  const saved = process.env.PI_CODING_AGENT_DIR;
  const first = world(hook, { handoff: true });
  const second = await r11Rig(hook);
  assert.equal(callbacks.length, 2);
  try {
    await callbacks[0]();
    assert.equal(process.env.PI_CODING_AGENT_DIR, saved, "the first hook restores its own snapshot");
    assert.equal(answerForTest("topLevel", first.project), null);
    assert.deepEqual(answerForTest("topLevel", second.project), { ok: false, status: 128 });
  } finally {
    await callbacks[1]();
  }
  assert.equal(answerForTest("topLevel", second.project), null);
  assert.equal(process.env.PI_CODING_AGENT_DIR, saved);
});
