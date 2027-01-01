// D225: a reviewer launch's `diffBase` names the diff base; it must be an ancestor of HEAD.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveDiffBase } from "../diffscan.ts";
import { takeLaunchFlags } from "../sizing.ts";

const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();

function repo(): { dir: string; first: string; side: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diffbase-"));
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a"), "1\n");
  git(dir, "add", "a");
  git(dir, "commit", "-q", "-m", "one");
  const first = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "-b", "side");
  fs.writeFileSync(path.join(dir, "b"), "s\n");
  git(dir, "add", "b");
  git(dir, "commit", "-q", "-m", "side");
  const side = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "main");
  fs.writeFileSync(path.join(dir, "a"), "2\n");
  git(dir, "commit", "-q", "-am", "two");
  return { dir, first, side };
}

test("an ancestor of HEAD resolves to its full sha", async () => {
  const r = repo();
  try {
    assert.deepEqual(await resolveDiffBase(r.dir, r.first.slice(0, 8)), { sha: r.first });
    assert.deepEqual(await resolveDiffBase(r.dir, "HEAD"), { sha: git(r.dir, "rev-parse", "HEAD") });
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test("a commit that is not an ancestor of HEAD, an unknown ref and a flag are refused with the reason", async () => {
  const r = repo();
  try {
    const side = await resolveDiffBase(r.dir, r.side);
    assert.ok("error" in side && /not an ancestor of HEAD/.test(side.error));
    const none = await resolveDiffBase(r.dir, "no-such-ref");
    assert.ok("error" in none && /not a commit/.test(none.error));
    assert.ok("error" in (await resolveDiffBase(r.dir, "--all")));
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

// a commit on top of HEAD whose sha starts with 4+ digits; fixed dates make the search repeat the same shas
function digitsCommit(dir: string): { sha: string; digits: number } {
  const env = { ...process.env, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
  const tree = git(dir, "rev-parse", "HEAD^{tree}");
  for (let i = 0; i < 200; i++) {
    const sha = execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit-tree", tree, "-p", "HEAD", "-m", `n${i}`], { cwd: dir, env, encoding: "utf8" }).trim();
    const run = /^[1-9]\d{3,14}/.exec(sha)?.[0];
    if (run) return { sha, digits: Number(run) };
  }
  throw new Error("no digits-only prefix found");
}

test("a digits-only short sha that arrives as a number resolves like its text", async () => {
  const r = repo();
  try {
    const c = digitsCommit(r.dir);
    git(r.dir, "reset", "-q", "--soft", c.sha);
    assert.deepEqual(await resolveDiffBase(r.dir, String(c.digits)), { sha: c.sha });
    assert.deepEqual(await resolveDiffBase(r.dir, c.digits), { sha: c.sha });
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test("unresolved numeric diffBase explains digits-plus-e and asks for the full sha", async () => {
  const r = repo();
  try {
    for (const n of [63532e85, Number("1e400"), 12345e10, 0, -1234, 12.5, 2 ** 53, Number.NaN]) {
      assert.deepEqual(await resolveDiffBase(r.dir, n), {
        error: "diffBase arrived as a number; a short sha of digits with one e reads as a number. Give the full 40-character sha.",
      });
    }
    for (const bad of [true, {}, [1234]]) {
      assert.deepEqual(await resolveDiffBase(r.dir, bad), { error: "diffBase is a commit (sha, branch or tag), one line" });
    }
    assert.deepEqual(await resolveDiffBase(r.dir, "63532e85"), { error: 'diffBase "63532e85" is not a commit in this checkout' });
    git(r.dir, "tag", "12345", r.side);
    assert.deepEqual(await resolveDiffBase(r.dir, 12345), { error: 'diffBase "12345" is not an ancestor of HEAD' });
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test("takeLaunchFlags hands the diffBase of a reviewer entry over and removes the field from the call", () => {
  const input: Record<string, unknown> = { agent: "reviewer", task: "t", diffBase: "abc1234" };
  const f = takeLaunchFlags(input);
  assert.equal(f.diffBases.get(input), "abc1234");
  assert.equal("diffBase" in input, false);
});
