// Live parity of the path rules of a move or copy (`Paths` of safe_ops.py) with the helpers around them. The operations that use them are not ported yet, so a small
// module written to the temp folder of the test calls them in Python.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import type { D } from "../configvalue.ts";
import { hostPathEnv, type PortIo } from "../paritykit.ts";
import { checkedPaths, clean, type GitContext, Precondition, realpath, tracked, withGitContext } from "../safeops-core.ts";
import { type Call, sameCalls, SCRIPTS, type Table } from "./_pylib.ts";
import { git, initRepo, realIo, write } from "./_safeops.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";
const MODULE = `import os, sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import safe_ops
from safe_ops import clean, tracked


def paths(req, src_roots=(), dst_roots=()):
    try:
        p = safe_ops.Paths(req, [os.path.realpath(r) for r in src_roots], [os.path.realpath(r) for r in dst_roots])
    except safe_ops.Precondition as e:
        return [e.name, e.detail]
    return [p.root, p.src, p.dst, p.rel_src, p.rel_dst]
`;
const inContext = (io: PortIo, fn: (ctx: GitContext) => Promise<unknown>): Promise<unknown> => withGitContext(realIo(io), {}, fn);
const TABLE: Table = {
  tracked: (io, root, rel) => inContext(io, (ctx) => tracked(ctx, root as string, rel as string)),
  clean: (io, root, rel) => inContext(io, (ctx) => clean(ctx, root as string, rel as string)),
  paths: (io, req, ...roots) => inContext(io, async (ctx) => {
    const [src, dst] = [0, 1].map((i) => ((roots[i] ?? []) as string[]).map((r) => realpath(ctx.io, r)));
    try {
      const p = await checkedPaths(ctx, req as D, src, dst);
      return [p.root, p.src, p.dst, p.relSrc, p.relDst];
    } catch (e) {
      if (e instanceof Precondition) return [e.name, e.detail];
      throw e;
    }
  }),
};

async function answers(t: TestContext, calls: Call[], links = false, setupRepo = initRepo): Promise<any[] | undefined> {
  const folder = mkTestTmp("pf-safeops-paths-");
  t.after(() => rmTestTmp(folder));
  fs.writeFileSync(path.join(folder, "paths_driver.py"), MODULE);
  const got = await sameCalls(t, "paths_driver", TABLE, calls, {
    argv: [folder, "paths_driver"], env: hostPathEnv(), timeoutMs: 120_000,
    setup: ({ cwd }) => {
      const repo = path.join(cwd, "repo");
      fs.mkdirSync(repo);
      setupRepo(repo);
      for (const p of ["sub/a.txt", "new.txt", "[x].txt"]) write(repo, p, "x\n");
      git(repo, "add", "sub/a.txt");
      write(cwd, "plain/f.txt", "x\n");
      write(cwd, "extra/in/f.txt", "x\n");
      write(cwd, "extra/.git/f.txt", "x\n");
      git(cwd, "init", "-q", "--bare", "bare.git");
      if (links) for (const [name, target] of [["out-file", "../plain/f.txt"], ["out-dir", "../plain"], ["in-file", "tracked.txt"], ["dangling", "nowhere"], ["to-git", ".git/config"], ["git-dir", ".git"]]) fs.symlinkSync(target!, path.join(repo, name!));
    },
  });
  return got?.[0]!.answers.map((a) => a.value ?? a.exception ?? a.oserror);
}
const paths = (src: unknown, dst: unknown, cwd: unknown = "repo", ...roots: string[][]): Call => ["paths", { cwd, args: { src, dst } }, ...roots] as Call;
const names = (got: any[]): unknown[] => got.map((a) => (path.isAbsolute(a[0]) ? "ok" : a[0]));

test("Paths: good pairs and each refusal", { timeout: 120_000 }, async (t) => {
  const table: [Call, string][] = [
    [paths("tracked.txt", "b.txt"), "ok"], [paths("sub/", "sub2/"), "ok"], [paths("sub/../tracked.txt", "sub/ü.txt"), "ok"], [paths("a.txt", "../b.txt", "repo/sub"), "ok"],
    [paths("tracked.txt", "nope/b.txt"), "dst_parent_missing"], [paths("nope", "b.txt"), "src_missing"], [paths("tracked.txt", "new.txt"), "dst_exists"], [paths("tracked.txt", "sub"), "dst_exists"],
    [paths("../plain/f.txt", "b.txt"), "outside_workspace"], [paths("tracked.txt", "../b.txt"), "outside_workspace"], [paths(".git/config", "b"), "inside_git_dir"], [paths("tracked.txt", ".git/b"), "inside_git_dir"],
    ...["", " ", " ", "a\0b", ".", "..", "/", "sub/..", 5, null, []].flatMap((bad): [Call, string][] => [[paths(bad, "b.txt"), "bad_request"], [paths("tracked.txt", bad), "bad_request"]]),
    [["paths", { cwd: "repo", args: [] }], "bad_request"], [["paths", {}], "bad_request"], [paths("a", "b", "nope"), "bad_request"],
    [paths("f.txt", "g.txt", "plain"), "ok"], [paths("../repo/tracked.txt", "g.txt", "plain"), "outside_workspace"], [paths("config", "b", "repo/.git"), "not_a_git_repo"], [paths("config", "b", "bare.git"), "not_a_git_repo"],
  ];
  const got = await answers(t, table.map(([c]) => c));
  if (got) assert.deepEqual(names(got), table.map(([, name]) => name));
});

test("Paths: the extra roots of a copy", { timeout: 120_000 }, async (t) => {
  const table: [Call, string][] = [
    [paths("../extra/in/f.txt", "b.txt", "repo", ["extra"]), "ok"], [paths("../extra/in/f.txt", "b.txt", "repo", ["plain", "extra/in"]), "ok"], [paths("../extra/in", "b", "repo", ["extra/in"]), "outside_workspace"],
    [paths("../extra/in/f.txt", "b.txt", "repo", ["plain"]), "outside_workspace"], [paths("../extra/in/f.txt", "b.txt", "repo", [], ["extra"]), "outside_workspace"],
    [paths("tracked.txt", "../extra/g.txt", "repo", [], ["extra"]), "ok"], [paths("tracked.txt", "../extra/g.txt", "repo", ["extra"]), "outside_workspace"], [paths("../extra/.git/f.txt", "b", "repo", ["extra"]), "inside_git_dir"],
  ];
  const got = await answers(t, table.map(([c]) => c));
  if (got) assert.deepEqual(names(got), table.map(([, name]) => name));
});

test("Paths: links", { skip: win && "symlinks need a privilege on Windows", timeout: 120_000 }, async (t) => {
  const table: [Call, string][] = [
    [paths("in-file", "b"), "ok"], [paths("dangling", "b"), "ok"], [paths("out-file", "b"), "outside_workspace"], [paths("out-dir/f.txt", "b"), "outside_workspace"], [paths("tracked.txt", "out-dir/b"), "outside_workspace"],
    [paths("tracked.txt", "dangling"), "dst_exists"], [paths("to-git", "b"), "inside_git_dir"], [paths("git-dir/config", "b"), "inside_git_dir"], [paths("tracked.txt", "git-dir/b"), "inside_git_dir"],
    [paths("out-file", "b", "repo", ["plain"]), "outside_workspace"], [paths("out-dir/f.txt", "b", "repo", ["plain"]), "ok"],
  ];
  const got = await answers(t, table.map(([c]) => c), true);
  if (got) assert.deepEqual(names(got), table.map(([, name]) => name));
});

test("tracked and clean", { timeout: 120_000 }, async (t) => {
  const rels = ["tracked.txt", "sub/a.txt", "sub", "new.txt", "nope", "[x].txt", "../plain", "."];
  const got = await answers(t, [...rels.flatMap((r): Call[] => [["tracked", "repo", r], ["clean", "repo", r]]), ["tracked", "plain", "f.txt"], ["clean", "plain", "f.txt"]], false, (repo) => {
    initRepo(repo);
    git(repo, "update-index", "--refresh");
  });
  if (got) assert.deepEqual(got.slice(0, 8), [true, true, true, false, true, false, false, false]);
});
