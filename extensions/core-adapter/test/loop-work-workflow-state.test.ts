// The independent tree fingerprint can omit `.workflow/`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { worktreeTree } from "../commentonly.ts";
import { lightSpawner } from "./_light-spawner.ts";
import { sharedWorld } from "./_r46world.ts";

function repo(dir: string): void {
  fs.rmSync(path.join(dir, ".git"), { recursive: true, force: true });
  const git = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.autocrlf=false", ...a], { encoding: "utf8" });
  git("init", "-q");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "base");
}

const shared = sharedWorld({ ceremony: { default: "standard" }, spawner: lightSpawner({ memoConfig: true, noFindings: true }) }, async (w) => repo(w.project));

test("worktreeTree(skipWorkflow): .workflow changes do not move the tree, other changes do", async () => {
  const w = await shared();
  const ledger = path.join(w.project, ".workflow", "LEDGER-x.md");
  const before = await worktreeTree(w.project, true);
  assert.ok(before);
  fs.writeFileSync(ledger, "- [ ] 1. note\n");
  assert.equal(await worktreeTree(w.project, true), before);
  assert.notEqual(await worktreeTree(w.project), before, "the plain snapshot sees the ledger");
  fs.writeFileSync(path.join(w.project, "a.txt"), "changed\n");
  assert.notEqual(await worktreeTree(w.project, true), before);
});
