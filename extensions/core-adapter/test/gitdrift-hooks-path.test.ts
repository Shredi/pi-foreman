// Ledger item 6: the hooks dir is hashed through one normalising function (realpath.native), so a symlink or a Windows
// short/long spelling of the same dir is no drift, while a real core.hooksPath change still is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { diffGitSnapshots, normalHooksDir, sha, takeGitSnapshot } from "../gitdrift.ts";
import { diffReadonlyState, spawnGit, takeReadonlyState } from "../readonlystate.ts";

const home = fs.realpathSync.native(os.tmpdir());
const MSG = "hooks directory changed (core.hooksPath)";

function mk(t: { after(fn: () => void): void }): { repo: string; hooks: string; link: string; other: string } {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-hookpath-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, "repo");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  const hooks = path.join(base, "hooks-real");
  const other = path.join(base, "hooks-other");
  fs.mkdirSync(hooks);
  fs.mkdirSync(other);
  const link = path.join(base, "hooks-link");
  fs.symlinkSync(hooks, link, process.platform === "win32" ? "junction" : "dir");
  return { repo, hooks, link, other };
}

const setHooks = (repo: string, v: string): void => void execFileSync("git", ["-C", repo, "config", "core.hooksPath", v]);

test("a symlinked spelling of the hooks dir has the same id as its realpath", (t) => {
  const { hooks, link } = mk(t);
  assert.equal(normalHooksDir(link), normalHooksDir(hooks));
  assert.equal(sha(normalHooksDir(link)), sha(normalHooksDir(hooks)));
});

test("a missing dir falls back to the resolved path", () => {
  const p = path.join(os.tmpdir(), "pf-hookpath-missing", "..", "pf-hookpath-missing2");
  assert.equal(normalHooksDir(p), path.resolve(p));
});

test("gitdrift: moving core.hooksPath to a symlink spelling of the same dir is no drift", (t) => {
  const { repo, hooks, link } = mk(t);
  setHooks(repo, hooks);
  const before = takeGitSnapshot(repo, home);
  setHooks(repo, link);
  const after = takeGitSnapshot(repo, home);
  assert.equal(before?.hooksDirId, after?.hooksDirId);
  assert.ok(!diffGitSnapshots(before, after).includes(MSG));
});

test("gitdrift: a real core.hooksPath change to another dir still drifts", (t) => {
  const { repo, hooks, other } = mk(t);
  setHooks(repo, hooks);
  const before = takeGitSnapshot(repo, home);
  setHooks(repo, other);
  const after = takeGitSnapshot(repo, home);
  assert.notEqual(before?.hooksDirId, after?.hooksDirId);
  assert.ok(diffGitSnapshots(before, after).includes(MSG));
});

test("gitdrift: an id saved with the path as written (before the fix) is no drift for the same dir", (t) => {
  const { repo, link } = mk(t);
  setHooks(repo, link);
  const now = takeGitSnapshot(repo, home);
  assert.ok(now);
  const saved = { ...now, hooksDirId: sha(path.resolve(link)), legacyHooksDirId: undefined };
  assert.ok(!diffGitSnapshots(saved, now).includes(MSG));
  // a stored id of a different dir is still a change
  assert.ok(diffGitSnapshots({ ...saved, hooksDirId: sha("/elsewhere") }, now).includes(MSG));
});

test("readonlystate agrees with gitdrift: symlink spelling no drift, another dir drifts", async (t) => {
  const { repo, hooks, link, other } = mk(t);
  setHooks(repo, hooks);
  const start = await takeReadonlyState(repo, home, spawnGit);
  setHooks(repo, link);
  const same = diffReadonlyState(start, await takeReadonlyState(repo, home, spawnGit, start));
  assert.ok(!same.some((l) => l.includes(MSG)), same.join("\n"));
  setHooks(repo, other);
  const diff = diffReadonlyState(start, await takeReadonlyState(repo, home, spawnGit, start));
  assert.ok(diff.some((l) => l.includes(MSG)), diff.join("\n"));
});

test("win32: the 8.3 short name of a dir normalises to the long name", { skip: process.platform !== "win32" }, (t) => {
  const { hooks } = mk(t);
  // No quotes in the argument (Node would escape them for cmd): run in the dir itself and expand "." to its short path.
  const short = execFileSync("cmd", ["/c", "for %I in (.) do @echo %~sI"], { encoding: "utf8", cwd: hooks }).trim();
  if (short.toLowerCase() === hooks.toLowerCase()) {
    t.skip("8.3 short names are disabled on this volume (short form equals long form)");
    return;
  }
  assert.equal(normalHooksDir(short), fs.realpathSync.native(hooks));
});
