// The twin of tests/test_worktree_root.py for the port of safe_ops.py: the same case names. Its other cases (`ResolverTable`, `test_main_checkout`) test
// foreman_worktree.py, which this step does not port; their TypeScript counterparts are in worktree-root.test.ts.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";
import { boardIo } from "../board.ts";
import type { PortIo } from "../paritykit.ts";
import { withGitContext } from "../safeops-core.ts";
import { listGitlinks, nestedCheckout, treeRootOf } from "../safeops-nested.ts";
import { buildSubmoduleRig, type SubmoduleRig } from "./_submodules.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

describe("NestedCheckouts", { skip: process.platform === "win32" && "POSIX paths and symlinks" }, () => {
  let tmp: string;
  let r: SubmoduleRig;
  let io: PortIo;
  const nested = (root: string, c: string): boolean => nestedCheckout(io, root, c);
  before(() => {
    tmp = fs.realpathSync.native(mkTestTmp("pf-safeops-nested-"));
    r = buildSubmoduleRig(tmp);
    io = boardIo({ cwd: tmp });
  });
  after(() => rmTestTmp(tmp));

  test("test_nested_checkout", () => {
    assert.equal(nested(r.tree, r.linkedSub), true, "(a) linked submodule worktree");
    assert.equal(nested(r.tree, r.plainSub), true, "(b) plain submodule checkout");
    assert.equal(nested(r.tree, r.tree), false);
    assert.equal(nested(r.tree, r.foreign), false, "foreign clone below an accepted checkout");
    assert.equal(nested(r.tree, r.forged), false, "gitfile not named back");
    assert.equal(nested(r.tree, r.strayInner), false, "transitive: intermediate clone not accepted");
    assert.equal(nested(r.tree, r.superproject), false);
    assert.equal(nested(path.join(r.superproject, "libs", "a"), r.linkedSub), false);
  });

  test("test_main_superproject_accepts_its_submodules", () => {
    assert.equal(nested(r.superproject, path.join(r.superproject, "b")), true);
    assert.equal(nested(r.superproject, path.join(r.superproject, "libs", "a")), true);
  });

  test("test_symlinked_tree", () => {
    const link = path.join(tmp, "tree-link");
    fs.symlinkSync(r.tree, link);
    assert.equal(nested(link, path.join(link, "libs", "a")), true);
    assert.equal(nested(link, path.join(link, "forged")), false);
  });

  test("test_list_gitlinks", async () => {
    for (const cwd of [r.superproject, r.tree]) assert.deepEqual((await withGitContext(io, {}, (ctx) => listGitlinks(ctx, cwd))).sort(), ["b", "libs/a"]);
  });

  test("the tree root is lifted out of a submodule only below a ceiling", () => {
    assert.equal(treeRootOf(io, r.linkedSub, null), r.linkedSub);
    assert.equal(treeRootOf(io, r.linkedSub, r.tree), r.tree);
    assert.equal(treeRootOf(io, r.foreign, r.tree), r.foreign);
    assert.equal(treeRootOf(io, path.dirname(tmp), null), null);
  });
});
