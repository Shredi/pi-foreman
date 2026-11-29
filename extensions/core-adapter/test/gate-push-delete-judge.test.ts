// A plain `git push origin --delete <branch>` is judge-first (danger-git-push-delete); every other delete keeps the push floor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { lineFloors, type FloorEnv } from "../floors.ts";
import { parseShell } from "../shellast.ts";

const env: FloorEnv = { cwd: "/w/repo", home: "/h/me", platform: "linux", agentDir: "/h/me/.pi/agent", writeRoots: ["/w/repo", "/tmp"], scratch: [], protectedBranches: ["release/*"], currentBranch: () => "feature/x", remoteHead: () => "main" };
const hitOf = (line: string, e: FloorEnv = env) => lineFloors(line, parseShell(line, { cwd: e.cwd, platform: "linux" }), e);

test("a plain delete of a feature branch on origin goes to the judge, for the owner and a builder", () => {
  for (const e of [env, { ...env, child: true, builder: true }]) {
    for (const l of ["git push origin --delete feature/x", "git push origin -d feature/x", "git push --delete origin feature/x"]) {
      const h = hitOf(l, e);
      assert.equal(h?.kind, "judge", l);
      assert.equal(h?.rule, "danger-git-push-delete", l);
    }
  }
});

test("a delete of a default, protected or remote-HEAD branch is the protected floor", () => {
  for (const l of ["git push origin --delete main", "git push --delete origin release/1.0", "git push origin -d main"]) assert.equal(hitOf(l)?.rule, "floor-git-push-protected", l);
  assert.equal(hitOf("git push origin --delete trunk", { ...env, remoteHead: () => "trunk" })?.rule, "floor-git-push-protected");
});

test("force, computed names, no refspec, other remotes and tags keep the force floor", () => {
  for (const l of ["git push origin --delete --force x", "git push origin -df x", "git push origin --delete :x", 'git push origin --delete "$B"', "git push upstream --delete feature/x", "git push origin --delete tag v1", "git push origin --delete refs/tags/v1", "git push --repo=u --delete origin x"]) {
    assert.equal(hitOf(l)?.rule, "floor-git-push-force", l);
  }
  assert.equal(hitOf("git push origin --delete")?.rule, "floor-git-push-force");
});

test("a git -c config override stays in the labels of the delete judge hit", () => {
  const h = hitOf("git -c core.sshCommand=x push origin --delete feature/x");
  assert.equal(h?.kind, "judge");
  assert.ok([h?.rule, ...(h?.also ?? [])].includes("danger-git-config"));
});

test("a reviewer child is floored by git-push-child", () => {
  assert.equal(hitOf("git push origin --delete x", { ...env, child: true })?.rule, "floor-git-push-child");
});

test("a plain delete stays the force floor with --git-dir, tags/, remotes/ or a separate-value option", () => {
  for (const l of ["git --git-dir=/other/.git push origin --delete feature/x", "git push origin --delete tags/v1", "git push origin --delete remotes/origin/x", "git push origin --delete --signed main feature/x", "git push origin --delete -o ci.skip feature/x"]) {
    assert.equal(hitOf(l)?.rule, "floor-git-push-force", l);
  }
  assert.equal(hitOf("git push origin --delete feature/x")?.rule, "danger-git-push-delete");
});
