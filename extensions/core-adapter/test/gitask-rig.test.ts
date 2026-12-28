import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { branch, shortHead, topLevel, topLevelSync } from "../gitask.ts";
import { answerForTest, useGit } from "./_gitask.ts";
import { isolateGitEnvForFile } from "./_gitask-env.ts";
import { answerFromFiles } from "./_gitfiles.ts";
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

function seed(dir: string): void {
  init(dir);
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "seed", "--allow-empty"], { cwd: dir, timeout: MS, windowsHide: true });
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

for (const marker of [".git", ".git/HEAD"]) {
  test(`a root ${marker} is reported after a missing component and a parent segment`, (t) => {
    const root = temp(t);
    fs.mkdirSync(path.join(root, "child"));
    const file = path.join(root, marker);
    if (marker === ".git/HEAD") fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, marker === ".git" ? "gitdir: ../elsewhere\n" : "ref: refs/heads/test\n");
    const cwd = [root, "missing", "..", "child"].join(path.sep);
    const end = useGit(t, root, "none");
    const errors = [() => topLevelSync(cwd, MS), end].map((run) => {
      try { run(); } catch (error) { return error; }
      return undefined;
    });
    const violation = new Error(`gitask topLevel in ${cwd}: found a repository at ${root}; use git: "real"`);
    assert.deepEqual(errors, [violation, violation], "the call throws and end reports the caught violation");
  });
}

for (const { name, spelling, checked, ignored = [], guardRoot = "root" } of [
  { name: "missing folder without a parent segment", spelling: "root/inside/missing", checked: ["root/inside", "root"] },
  { name: "several parents after a missing folder", spelling: "root/inside/missing/../../inside/leaf", checked: ["root/inside/leaf", "root/inside", "root"] },
  { name: "back into an existing folder", spelling: "root/missing/../inside/leaf", checked: ["root/inside/leaf", "root/inside", "root"], ignored: ["."] },
  { name: "through a link inside the root", spelling: "root/missing/../link", checked: ["root/inside/leaf", "root/inside", "root"] },
  { name: "out of the root", spelling: "root/missing/../../outside", checked: [], ignored: ["root", "outside"] },
  { name: "through a link out of the root", spelling: "root/missing/../exit", checked: [], ignored: ["root", "outside"] },
  { name: "from outside into the root", spelling: "outside/missing/../../root/inside/leaf", checked: ["root/inside/leaf", "root/inside", "root"], ignored: ["outside"] },
  { name: "into a nested real root", spelling: "root/missing/../real/leaf", checked: [], ignored: ["root/real/leaf", "root/real", "root"] },
  { name: "into a none root inside a real root", spelling: "root/real/missing/../none/leaf", checked: ["root/real/none/leaf", "root/real/none"], ignored: ["root/real", "root"], guardRoot: "root/real/none" },
]) {
  test(`the repository walk checks the right ancestors: ${name}`, { timeout: MS * 3 }, (t) => {
    const base = temp(t);
    const at = (relative: string) => path.join(base, relative);
    for (const dir of ["root/inside/leaf", "root/real/leaf", "root/real/none/leaf", "outside"]) {
      fs.mkdirSync(at(dir), { recursive: true });
    }
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(at("root/inside/leaf"), at("root/link"), linkType);
    fs.symlinkSync(at("outside"), at("root/exit"), linkType);
    fs.symlinkSync(at("root/real"), at("root/real-link"), linkType);
    const cwd = [base, ...spelling.split("/")].join(path.sep); // Keep the spelling for Git.
    const real = topLevelSync(cwd, MS);
    assert.equal(real.ok, false);
    const substitute = checked.length ? real : null;
    const caught: string[] = [];
    const realRoot = [at("root"), "missing", "..", "real-link"].join(path.sep);
    for (const [dir, mode] of [[at("root"), "none"], [realRoot, "real"], [at("root/real/none"), "none"]] as const) {
      const end = useGit(t, dir, mode);
      t.after(() => {
        if (dir === at(guardRoot) && caught.length) assert.throws(end, { message: caught.join("\n") });
        else end();
      });
    }
    assert.deepEqual(answerForTest("topLevel", cwd), substitute, "selected mode without a repository");
    assert.deepEqual(topLevelSync(cwd, MS), real, "status without a repository");
    for (const dir of [...checked, ...ignored]) {
      // Install one marker at a time so another ancestor cannot mask a skipped check.
      const file = path.join(at(dir), ".git");
      fs.writeFileSync(file, "gitdir: ../elsewhere\n");
      try {
        if (checked.includes(dir)) {
          const message = `gitask topLevel in ${cwd}: found a repository at ${at(dir)}; use git: "real"`;
          assert.throws(() => answerForTest("topLevel", cwd), { message });
          caught.push(message);
        } else {
          assert.deepEqual(answerForTest("topLevel", cwd), substitute, `must not check ${dir}`);
        }
      } finally {
        fs.unlinkSync(file);
      }
    }
  });
}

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

// The files seam opts out in the presence of the discovery/config overrides used by this file's other cases.
function withoutFixtureGitEnv(): () => void {
  const saved = ["GIT_CEILING_DIRECTORIES", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"].map((key) => [key, process.env[key]] as const);
  for (const [key] of saved) delete process.env[key];
  return () => { for (const [key, value] of saved) if (value !== undefined) process.env[key] = value; };
}

test("the nearest files root answers, falls through to real git, and gives the outer root back on teardown", async (t) => {
  const root = temp(t);
  const repo = path.join(root, "repo");
  seed(repo);
  const restore = withoutFixtureGitEnv();
  const none = useGit(t, root, "none");
  try {
    const files = useGit(t, repo, "files");
    try {
      assert.deepEqual(answerForTest("branch", repo), { ok: true, out: "rig\n" });
      assert.equal(answerForTest("shortHead", repo), null);
      assert.deepEqual(await branch(repo, MS), { ok: true, out: "rig\n" });
      const real = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repo, encoding: "utf8", timeout: MS, windowsHide: true });
      assert.deepEqual(shortHead(repo, MS), { ok: true, out: real });
    } finally {
      files();
    }
    fs.rmSync(path.join(repo, ".git"), { recursive: true });
    assert.deepEqual(answerForTest("topLevel", repo), { ok: false, status: 128 });
  } finally {
    restore();
    none();
  }
});

test("files reads HEAD again after the branch ref and defers if it changed", (t) => {
  const cwd = fs.realpathSync.native(temp(t));
  seed(cwd);
  const head = path.join(cwd, ".git", "HEAD");
  const ref = path.join(cwd, ".git", "refs", "heads", "rig");
  const reads: string[] = [];
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (args[0] === head) {
      reads.push("HEAD");
      if (reads.length > 1) return "ref: refs/heads/changed\n";
    } else if (args[0] === ref) reads.push("ref");
    return read(...args);
  });
  const restore = withoutFixtureGitEnv();
  try {
    assert.equal(answerFromFiles("head", cwd), null);
    assert.deepEqual(reads, ["HEAD", "ref", "HEAD"]);
  } finally {
    mock.mock.restore();
    restore();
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
