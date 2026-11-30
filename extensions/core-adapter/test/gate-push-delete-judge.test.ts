// No delete form of a push is a floor: the lineFloors read of a parsed push is empty (JUDGE_FIRST `danger-git-push` sends every push to the judge, gate-push-judge.test.ts); the child deny and the git-config hit stay.
import { test } from "node:test";
import assert from "node:assert/strict";
import { lineFloors, type FloorEnv } from "../floors.ts";
import { parseShell } from "../shellast.ts";

const env: FloorEnv = { cwd: "/w/repo", home: "/h/me", platform: "linux", agentDir: "/h/me/.pi/agent", writeRoots: ["/w/repo", "/tmp"], scratch: [], protectedBranches: ["release/*"], currentBranch: () => "feature/x", remoteHead: () => "main" };
const hitOf = (line: string, e: FloorEnv = env) => lineFloors(line, parseShell(line, { cwd: e.cwd, platform: "linux" }), e);

test("no delete form of a push is a floor, for the owner and a builder", () => {
  for (const e of [env, { ...env, child: true, builder: true }]) {
    for (const l of ["git push origin --delete feature/x", "git push origin -d feature/x", "git push --delete origin feature/x", "git push origin --delete main", "git push --delete origin release/1.0", "git push origin --delete --force x", "git push origin -df x", "git push origin --delete :x", "git push upstream --delete feature/x", "git push origin --delete tag v1", "git push origin --delete refs/tags/v1", "git push origin --delete", "git --git-dir=/other/.git push origin --delete feature/x", "git push origin --delete tags/v1", "git push origin --delete --signed main feature/x", "git push origin --delete -o ci.skip feature/x"]) {
      assert.equal(hitOf(l, e), null, l);
    }
  }
});

test("an unreadable delete line is one judge hit, no option read", () => {
  const h = hitOf('git push origin --delete "$B"');
  assert.equal(h?.kind, "judge");
  assert.equal(h?.rule, "danger-git-push");
});

test("a git -c config override stays a judge hit with its own label on a delete", () => {
  const h = hitOf("git -c core.sshCommand=x push origin --delete feature/x");
  assert.equal(h?.kind, "judge");
  assert.equal(h?.rule, "danger-git-config");
});

test("a reviewer child is floored by git-push-child", () => {
  assert.equal(hitOf("git push origin --delete x", { ...env, child: true })?.rule, "floor-git-push-child");
});
