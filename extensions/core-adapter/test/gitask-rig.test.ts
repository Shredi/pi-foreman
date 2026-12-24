import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { branch, topLevel, topLevelSync } from "../gitask.ts";
import { answerForTest, useGit } from "./_gitask.ts";
import { isolateGitEnvForFile } from "./_gitask-env.ts";
import { r11Rig } from "./_r11rig.ts";
import { rmTestTmp } from "./_tmpbase.ts";

const MS = 5_000;
const fixtures = isolateGitEnvForFile();

function temp(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(fixtures, "case-"));
  t.after(() => rmTestTmp(dir));
  return dir;
}

function init(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "--initial-branch=rig", "--template="], { cwd: dir, timeout: MS, windowsHide: true });
}

test("end reports every caught violation, including a parent HEAD and a .git file", async (t) => {
  const root = temp(t);
  const end = useGit(t, root, "none");
  const child = path.join(root, "child");
  const linked = path.join(root, "linked");
  fs.mkdirSync(child);
  fs.mkdirSync(linked);
  fs.mkdirSync(path.join(root, ".git"));
  fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/test\n");
  fs.writeFileSync(path.join(linked, ".git"), "gitdir: ../elsewhere\n");
  try {
    assert.throws(() => topLevelSync(child, MS), /topLevel.*child.*git: "real"/);
    // Remove the parent marker so this violation can only come from the .git file.
    fs.unlinkSync(path.join(root, ".git", "HEAD"));
    await assert.rejects(branch(linked, MS), /branch.*linked.*git: "real"/);
  } finally {
    assert.throws(end, /topLevel.*child.*git: "real"[\s\S]*branch.*linked.*git: "real"/);
  }
  assert.equal(answerForTest("topLevel", child), null, "end unregistered the root before it threw");
});

test("the last-only r11Rig callback shuts down, waits, removes its folders and restores the environment before reporting", async () => {
  let teardown: (() => void | Promise<void>) | undefined;
  let callbacks = 0;
  let shutdownSawRoot = false;
  let tearingDown = false;
  let root = "";
  const saved = process.env.PI_CODING_AGENT_DIR;
  const sessionManager = {
    getSessionId: () => {
      if (tearingDown && fs.existsSync(root)) shutdownSawRoot = true;
      return process.env.PI_INTERCOM_SESSION_ID!;
    },
    getEntries: () => [], getBranch: () => [], getSessionFile: () => undefined,
  };
  const rig = await r11Rig({ after: (fn) => { callbacks++; teardown = fn; } }, {}, { ctx: { sessionManager } });
  root = path.dirname(rig.project);
  fs.writeFileSync(path.join(rig.project, ".git"), "gitdir: ../elsewhere\n");
  try {
    assert.throws(() => topLevelSync(rig.project, MS), /git: "real"/);
  } finally {
    const finish = teardown;
    assert.ok(finish);
    const started = performance.now();
    tearingDown = true;
    await assert.rejects(async () => finish(), /topLevel.*project.*git: "real"/);
    assert.ok(performance.now() - started >= 180, "waitQuiet had time to poll twice");
  }
  assert.equal(callbacks, 1);
  assert.ok(shutdownSawRoot, "shutdown ran before fixture removal");
  assert.equal(fs.existsSync(root), false);
  assert.equal(process.env.PI_CODING_AGENT_DIR, saved);
});

test("the r11Rig callback unregisters the root and cleans up after partial startup", async () => {
  let teardown: (() => void | Promise<void>) | undefined;
  let root = "";
  let startupAnswer: unknown;
  const saved = process.env.PI_CODING_AGENT_DIR;
  const sessionManager = {
    getSessionId: () => process.env.PI_INTERCOM_SESSION_ID!,
    getEntries: () => [], getBranch: () => [],
    getSessionFile: () => {
      root = path.dirname(process.env.PI_CODING_AGENT_DIR!);
      startupAnswer = answerForTest("topLevel", path.join(root, "project"));
      throw new Error("partial startup fixture");
    },
  };
  try {
    await assert.rejects(r11Rig({ after: (fn) => { teardown = fn; } }, {}, { ctx: { sessionManager } }), /partial startup fixture/);
  } finally {
    await teardown?.();
  }
  assert.deepEqual(startupAnswer, { ok: false, status: 128 }, "the seam was installed before startup failed");
  assert.equal(process.env.PI_CODING_AGENT_DIR, saved);
  assert.equal(fs.existsSync(root), false);
  assert.equal(answerForTest("topLevel", root), null, "the partial startup did not leave a registration");
});

test("a folder outside every registered root reaches real git", async (t) => {
  const main = temp(t);
  const root = path.join(main, "root");
  fs.mkdirSync(root);
  // A sibling with the same prefix is not under the registered root.
  const repo = `${root}-sibling`;
  init(repo);
  const end = useGit(t, root, "none");
  try {
    assert.deepEqual(await branch(repo, MS), { ok: true, out: "rig\n" });
  } finally {
    end();
  }
});

test("simultaneous roots can use different modes without registering teardown callbacks", async (t) => {
  const root = temp(t);
  const repo = path.join(root, "repo");
  init(repo);
  const lastOnly = { after: () => assert.fail("useGit must leave teardown to the rig") };
  const none = useGit(lastOnly, root, "none");
  const real = useGit(lastOnly, repo, "real");
  try {
    assert.deepEqual(topLevelSync(root, MS), { ok: false, status: 128 });
    assert.deepEqual(await branch(repo, MS), { ok: true, out: "rig\n" });
    assert.deepEqual(answerForTest("topLevel", root), { ok: false, status: 128 }, "the none root still answers in-process");
  } finally {
    real();
    none();
  }
});

test("an unknown question fails loudly even for a missing folder", (t) => {
  const root = temp(t);
  const end = useGit(t, root, "none");
  try {
    assert.throws(() => answerForTest("futureQuestion", path.join(root, "absent")), /futureQuestion.*absent.*git: "real"/);
  } finally {
    assert.throws(end, /futureQuestion.*absent.*git: "real"/);
  }
});

test("a parent segment after a link follows real Git for the cwd and the registered root", (t) => {
  const base = temp(t);
  const root = path.join(base, "root");
  const outside = path.join(base, "outside");
  const sub = path.join(outside, "sub");
  const link = path.join(root, "link");
  fs.mkdirSync(root);
  init(outside);
  fs.mkdirSync(sub);
  fs.symlinkSync(sub, link, process.platform === "win32" ? "junction" : "dir");
  const viaLink = `${link}${path.sep}..`; // Do not collapse the parent before Git sees it.
  const real = topLevelSync(viaLink, MS);
  const end = useGit(t, root, "none");
  try {
    assert.deepEqual(topLevelSync(viaLink, MS), real, "cwd through the link and its parent");
  } finally {
    end();
  }
  // On Windows Git can see the lexical parent instead of the junction target's parent.
  const actual = real.ok ? outside : root;
  const parent = useGit(t, base, "none");
  const nested = useGit(t, viaLink, "real");
  try {
    assert.equal(answerForTest("topLevel", actual), null, "the registered spelling covers the folder Git saw");
  } finally {
    nested();
    parent();
  }
});

test("the native path matches through an alias before and after a folder is removed", async (t) => {
  const base = temp(t);
  const parent = path.join(base, "long parent");
  const root = path.join(parent, "rig");
  const alias = path.join(base, "alias");
  fs.mkdirSync(root, { recursive: true });
  fs.symlinkSync(parent, alias, process.platform === "win32" ? "junction" : "dir");
  // Register the alias spelling, ask about both spellings, and remove the root itself.
  const end = useGit(t, path.join(alias, "rig"), "none");
  try {
    assert.deepEqual(answerForTest("topLevel", root), { ok: false, status: 128 });
    assert.deepEqual(answerForTest("topLevel", path.join(alias, "rig", "not", "created")), { ok: false, status: null });
    fs.rmdirSync(root);
    assert.deepEqual(answerForTest("topLevel", path.join(alias, "rig", "child")), { ok: false, status: null });
    assert.deepEqual(await topLevel(root, MS), { ok: false, status: null });
  } finally {
    end();
  }
});
