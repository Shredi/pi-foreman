// No option or refspec of a push is read by a floor any more: every push shape returns no floor here; the judge decides (danger-git-push, gate-push-judge.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { lineFloors, type FloorEnv } from "../floors.ts";
import { parseShell } from "../shellast.ts";

const env: FloorEnv = { cwd: "/w/repo", home: "/h/me", platform: "linux", agentDir: "/h/me/.pi/agent", writeRoots: ["/w/repo", "/tmp"], scratch: [], protectedBranches: ["release/*"], currentBranch: () => "feature/x", remoteHead: () => "main" };
const floor = (line: string): string | null => lineFloors(line, parseShell(line, { cwd: env.cwd, platform: "linux" }), env)?.rule ?? null;

test("push refspecs: src:dst to an own branch passes", () => {
  assert.equal(floor("git push origin HEAD:round/x"), null);
  assert.equal(floor("git push origin a:feature/b"), null);
  assert.equal(floor("git push -u origin round/x-y:round/x-y"), null);
  assert.equal(floor("git push origin HEAD:refs/heads/round/x"), null);
});

test("push refspecs: +src, :dst, force flags and a protected or default destination are no floor (the judge decides them, danger-git-push)", () => {
  assert.equal(floor("git push origin +round/x"), null);
  assert.equal(floor("git push origin +a:round/x"), null);
  assert.equal(floor("git push origin :round/x"), null);
  assert.equal(floor("git push --force origin round/x"), null);
  assert.equal(floor("git push -f origin round/x"), null);
  assert.equal(floor("git push origin HEAD:main"), null);
  assert.equal(floor("git push origin HEAD:refs/heads/main"), null);
  assert.equal(floor("git push origin a:release/1.0"), null);
});

test("push refspecs: a `heads/` or `refs/heads/` destination and an empty destination are no floor (the judge decides them)", () => {
  assert.equal(floor("git push origin HEAD:heads/main"), null);
  assert.equal(floor("git push origin heads/main"), null);
  assert.equal(floor("git push origin refs/heads/main"), null);
  assert.equal(floor("git push origin HEAD:"), null);
  assert.equal(floor("git push origin HEAD:heads/feature-x"), null);
  assert.equal(floor("git push origin HEAD:round/x"), null);
});
