import { test } from "node:test";
import assert from "node:assert/strict";
import { gitFacts } from "../gate.ts";
import { setGitAnswerForTest } from "../gitask.ts";

test("pushConfigured fails closed: only exit 1 means no key", (t) => {
  const cwd = ".\0"; // A real start would throw and fail closed regardless of the supplied status.
  t.after(() => setGitAnswerForTest(null));
  const calls: unknown[][] = [];
  for (const [status, configured] of [[128, true], [null, true], [1, false], [0, true]] as const) {
    setGitAnswerForTest((question, dir) => {
      calls.push([question, dir]);
      return { ok: false, status };
    });
    assert.equal(gitFacts.pushConfigured(cwd), configured, `git status ${status}`);
  }
  assert.deepEqual(calls, Array.from({ length: 4 }, () => ["pushConfig", cwd]));
  setGitAnswerForTest(() => { throw new Error("immediate start error"); });
  assert.equal(gitFacts.pushConfigured(cwd), true);
});
