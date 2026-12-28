import assert from "node:assert/strict";
import { test } from "node:test";
import { answerForTest } from "./_gitask.ts";
import { commitIn, git, setup } from "./_hsrig.ts";

async function datedSetup(t: Parameters<typeof setup>[0], date: string, opts: Parameters<typeof setup>[1]) {
  const saved = [process.env.GIT_AUTHOR_DATE, process.env.GIT_COMMITTER_DATE];
  process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = date;
  try { return await setup(t, opts); } finally {
    for (const [i, key] of ["GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"].entries()) {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i];
    }
  }
}

test("hsrig copies one clean seed, creates feature only off main and keeps copies independent", async (t) => {
  const seen: string[] = [];
  const before = (dir: string) => {
    assert.equal(git(dir, "status", "--porcelain"), "", "before sees a clean checkout");
    seen.push(git(dir, "branch", "--list", "--format=%(refname:short)"));
  };
  const first = await datedSetup(t, "2001-01-01T00:00:00Z", { before });
  commitIn(first.w.project, "first-only.txt");
  const second = await datedSetup(t, "2002-01-01T00:00:00Z", { onMain: true, remote: true, before, world: { subdir: "sub" } });
  assert.equal(first.seed, second.seed, "different setup dates must not create another seed commit");
  assert.deepEqual(seen, ["feature\nmain", "main"]);
  assert.equal(git(second.w.project, "rev-parse", "HEAD"), second.seed);
  assert.equal(git(second.w.project, "rev-parse", "refs/remotes/origin/main"), second.seed);
  assert.notEqual(git(first.w.project, "rev-parse", "HEAD"), first.seed);
});

test("hsrig defaults to files and realGit bypasses the reader", async (t) => {
  const files = await setup(t);
  assert.deepEqual(answerForTest("branch", files.w.project), { ok: true, out: "feature\n" });
  const real = await setup(t, { realGit: true });
  assert.equal(answerForTest("branch", real.w.project), null);
  const none = await setup(t, { noRepo: true, realGit: true });
  assert.deepEqual(answerForTest("branch", none.w.project), { ok: false, status: 128 });
  assert.equal(none.seed, "");
});
