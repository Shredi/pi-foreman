// Ledger finish-stale-checkouts: an untracked file counts as a change whatever the user's status.showUntrackedFiles says.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { isSettled } from "../settled.ts";
import { cleanTreeStatus } from "../trivial.ts";

test("untracked file is a change with status.showUntrackedFiles=no", async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-untracked-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "pipe" });
  const origin = path.join(root, "origin.git");
  const main = path.join(root, "main");
  const scratch = path.join(root, "scratch");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  fs.mkdirSync(main);
  g(main, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(main, "a.txt"), "1\n");
  g(main, "add", "-A");
  g(main, "commit", "-q", "-m", "seed");
  g(main, "remote", "add", "origin", origin);
  g(main, "push", "-q", "origin", "main");
  g(main, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  g(main, "config", "status.showUntrackedFiles", "no");
  assert.equal(await cleanTreeStatus(main, scratch), "");
  assert.equal(await isSettled(main, scratch), true);
  fs.writeFileSync(path.join(main, "new.txt"), "x\n");
  assert.match(String(await cleanTreeStatus(main, scratch)), /new\.txt/);
  assert.equal(await isSettled(main, scratch), false);
});
