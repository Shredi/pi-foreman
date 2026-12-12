// own-restore part 1 and 2: the `isLinkedWorktree` git fact (ownworktree.ts) and `ownRestore` (effects.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { sessionGitFacts } from "../ownworktree.ts";
import { effectCtx, ownRestore, testRestore } from "../effects.ts";
import { gitFacts } from "../gate.ts";
import { mkTestTmp } from "./_tmpbase.ts";

const base = fs.realpathSync(mkTestTmp("pf-ownrestore-"));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const main = path.join(base, "main");
const wt = path.join(base, "wt");
const sh = (cwd: string, ...a: string[]): void => { execFileSync("git", a, { cwd, stdio: "ignore" }); };
fs.mkdirSync(path.join(main, "src"), { recursive: true });
fs.writeFileSync(path.join(main, "src", "a.ts"), "a\n");
sh(main, "init", "-q", "-b", "main");
sh(main, "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A");
sh(main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");
sh(main, "worktree", "add", "-q", "-b", "side", wt);

test("isLinkedWorktree: true only at the top of a linked worktree", () => {
  const f = sessionGitFacts(gitFacts, () => true);
  assert.equal(f.isLinkedWorktree?.(wt), true);
  assert.equal(f.isLinkedWorktree?.(path.join(wt, "src")), false);
  assert.equal(f.isLinkedWorktree?.(main), false);
  assert.equal(f.isLinkedWorktree?.(base), false);
  assert.equal(f.isLinkedWorktree?.(path.join(base, "missing")), false);
});

test("ownRestore: file paths inside the root; folders, links, the root, options and globs are refused; a missing path is allowed", () => {
  fs.symlinkSync(path.join(wt, "src", "a.ts"), path.join(wt, "link.ts"));
  const c = effectCtx(wt, []);
  c.root = wt;
  const ok = (cwd: string, ...w: string[]): boolean => ownRestore(c, cwd, ["git", ...w]);
  assert.ok(ok(wt, "restore", "src/a.ts"));
  assert.ok(ok(wt, "restore", "--", "src/a.ts"));
  assert.ok(ok(wt, "restore", "-W", "--worktree", "src/a.ts", "src/gone.ts"));
  assert.ok(ok(path.join(wt, "src"), "checkout", "--", "a.ts"));
  for (const w of [["restore", "."], ["restore", "./"], ["restore", "src"], ["restore", "src/.."], ["checkout", "--", "."], ["restore", "link.ts"], ["restore", "../x"], ["restore", "'*.ts'".slice(1, -1)], ["restore", ":/a"], ["restore", "--source=HEAD", "src/a.ts"], ["restore", "-s", "HEAD", "src/a.ts"], ["checkout", "src/a.ts"], ["checkout", "HEAD", "--", "src/a.ts"], ["restore", path.join(wt, "src", "a.ts")], ["restore"], ["status"]]) assert.ok(!ok(wt, ...w), w.join(" "));
  assert.ok(!ok(path.join(wt, "src"), "restore", ".."));
  assert.ok(!ownRestore({ ...c, root: null }, wt, ["git", "restore", "src/a.ts"]));
});

test("testRestore still takes only test files", () => {
  const c = effectCtx(wt, []);
  c.root = wt;
  assert.ok(testRestore(c, wt, ["git", "restore", "src/a.test.ts"]));
  assert.ok(!testRestore(c, wt, ["git", "restore", "src/a.ts"]));
});
