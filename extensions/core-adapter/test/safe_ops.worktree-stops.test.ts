// What stops `worktree_remove` of the safe_ops.py port and has no Python counterpart: a cancel, a name git cannot be given, output over the cap, a path outside the file
// root. Until git has removed the worktree nothing of them removes a file; from then on the removal is told as it is. Also: no way to force git, and what lies behind a
// link, a junction or a mounted volume stays.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { boardIo } from "../board.ts";
import { isExecutable } from "../fsroot-compat.ts";
import { isSandboxRefusal } from "../hookio.ts";
import { createFileRoot, type FileRoot, type PortIo } from "../paritykit.ts";
import { main } from "../safe-ops.ts";
import { archiveBeforeRemove, type WorktreeCheck } from "../safeops-archive.ts";
import { ActionError, SafeOpsAbort, WorktreeRemains, withGitContext } from "../safeops-core.ts";
import { removeWorktree } from "../safeops-worktree.ts";
import { defaultSpawner, type SpawnResult, type Spawner } from "../spawn.ts";
import { NotProven, usePython, volumeOf, WIN, withMountAsync } from "./_oskinds.ts";
import { needPython } from "./_parity.ts";
import { git, initWorktree, treeOf, write } from "./_safeops.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

type Around = (n: number, real: () => Promise<SpawnResult>, stop: AbortController) => Promise<SpawnResult>;
interface Rig { top: string; cwd: string; wt: string; adir: string; io: PortIo; calls: string[]; stop: AbortController }

/** A repository in `<top>/repo`, its merged worktree `<top>/wt` with litter and notes, and a trust entry pi-foreman added for it. */
function rig(t: TestContext, around: Around = (_n, real) => real()): Rig {
  const top = fs.realpathSync.native(mkTestTmp("pf-safeops-stops-"));
  t.after(() => rmTestTmp(top));
  const { repo: cwd, wt } = initWorktree(top);
  const tmp = path.join(top, "tmp");
  const adir = path.join(top, "agent");
  for (const dir of [tmp, adir]) fs.mkdirSync(dir);
  for (const rel of ["build/a", "build/b", "dist/a", ".workflow/a.md", ".workflow/b.md"]) write(wt, rel, "x");
  write(adir, "trust.json", JSON.stringify({ [wt]: true }));
  write(adir, "pi-foreman/state/sessions.json", JSON.stringify({ version: 1, sessions: [{ id: "a", trusted: wt }] }));
  const stop = new AbortController();
  const calls: string[] = [];
  const spawner: Spawner = (command, args, options) => {
    calls.push(args[6] === "worktree" ? `worktree ${args[7]}` : args[6]!);
    return around(calls.length, () => defaultSpawner(command, args, options), stop);
  };
  const env = { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, PI_CODING_AGENT_DIR: adir };
  return { top, cwd, wt, adir, io: { ...boardIo({ spawner, cwd, env }), signal: stop.signal }, calls, stop };
}
const run = (r: Rig, more: object = {}, over: Partial<FileRoot> = {}): ReturnType<typeof main> =>
  main([], { ...r.io, fs: { ...r.io.fs, ...over }, stdin: JSON.stringify({ op: "worktree_remove", cwd: ".", args: { path: "../wt" }, workflowArchive: path.join(r.top, "arch"), ...more }) });
const answer = async (out: ReturnType<typeof main>): Promise<Record<string, any>> => JSON.parse(((await out) as { stdout: string }).stdout);
const aborted = (e: unknown): boolean => e instanceof SafeOpsAbort;
/** The worktree and the branches. */
const kept = (r: Rig): unknown => [treeOf(r.wt), git(r.cwd, "branch", "--list", "--format=%(refname:short)")];
const trusted = (r: Rig): boolean => fs.readFileSync(path.join(r.adir, "trust.json"), "utf8").includes("true");
const CAP: SpawnResult = { code: null, stdout: "", stderr: "", timedOut: false, error: Object.assign(new Error("cap"), { code: "output_cap" }) };

/** The git calls of the plain removal, in order. */
async function callsOf(t: TestContext): Promise<string[]> {
  const r = rig(t);
  assert.equal((await answer(run(r))).branchDeleted, true);
  assert.equal(fs.existsSync(r.wt), false);
  assert.equal(trusted(r), false);
  assert.deepEqual(r.calls.slice(-2), ["worktree remove", "branch"]);
  return r.calls;
}

test("a cancel during any git call before the removal: no further call, and nothing is removed", async (t) => {
  const all = await callsOf(t);
  for (let n = 1; n < all.length - 1; n++) {
    const r = rig(t, async (at, real, stop) => {
      const res = await real();
      if (at === n) stop.abort();
      return res;
    });
    const before = kept(r);
    await assert.rejects(run(r), aborted, `${n} ${all[n - 1]}`);
    assert.deepEqual(r.calls, all.slice(0, n));
    assert.deepEqual(kept(r), before, `${n} ${all[n - 1]}`);
    assert.equal(trusted(r), true);
  }
});

test("a cancel while the notes are copied: no further note is copied, and nothing is removed", async (t) => {
  const r = rig(t);
  const before = kept(r);
  const writeFile: FileRoot["writeFile"] = (p, data, opts) => {
    r.io.fs.writeFile(p, data, opts);
    if (p.endsWith(`${path.sep}a.md`)) r.stop.abort();
  };
  await assert.rejects(run(r, {}, { writeFile }), aborted);
  assert.deepEqual(fs.readdirSync(path.join(r.top, "arch")), ["a.md"]);
  assert.deepEqual(kept(r), before);
});

test("a cancel while litter is deleted: the next entry stays, and git is not asked to remove the worktree", async (t) => {
  const r = rig(t);
  const { rmtree } = r.io.fs;
  const seen: string[] = [];
  await assert.rejects(run(r, {}, { rmtree: async (p, step, ids) => {
    seen.push(path.basename(p));
    await rmtree!(p, async () => {
      await step!();
      r.stop.abort();
    }, ids);
  } }), aborted);
  assert.equal(seen.length, 1);
  assert.equal(fs.readdirSync(path.join(r.wt, seen[0]!)).length, 1, "one entry went before the stop");
  assert.ok(!r.calls.includes("worktree remove"));
  assert.equal(trusted(r), true);
});

for (const point of ["before the member", "during the walk"] as const) test(`untracked delete refuses a replacement ${point}`, async (t) => {
  const r = rig(t);
  const hold = path.join(r.top, "hold"), other = path.join(r.top, "other");
  const replace = (p: string): void => {
    fs.renameSync(p, hold);
    if (point === "before the member") write(p, "foreign", "replacement");
    else fs.symlinkSync(other, p, WIN ? "junction" : "dir");
  };
  write(other, "a", "outside");
  const { rmtree } = r.io.fs;
  let replaced = false;
  const a = await answer(run(r, { workflowArchive: null, config: { worktreeDisposable: ["build/", "dist/", ".workflow/"] } }, { async rmtree(p, step, ids) {
    if (p !== path.join(r.wt, "build")) return rmtree!(p, step, ids);
    if (point === "before the member") { replace(p); replaced = true; }
    await rmtree!(p, async () => {
      await step!();
      if (!replaced) { replace(p); replaced = true; }
    }, ids);
  } }));
  assert.ok(replaced);
  assert.deepEqual([a.ok, a.error, a.message], [false, "untracked_outside", "untracked_outside: build/ changed during the removal"]);
  assert.ok(!r.calls.includes("worktree remove"));
  assert.ok(fs.existsSync(path.join(r.wt, ".git")));
  assert.equal(fs.readFileSync(path.join(other, "a"), "utf8"), "outside");
  assert.equal(fs.readFileSync(path.join(hold, "a"), "utf8"), "x");
  if (point === "before the member") assert.equal(fs.readFileSync(path.join(r.wt, "build/foreign"), "utf8"), "replacement");
  else assert.ok(fs.lstatSync(path.join(r.wt, "build")).isSymbolicLink());
});

test("a cancel while git removes the worktree: the trust entry goes with it, and the branch stays", async (t) => {
  const r = rig(t, async (_at, real, stop) => {
    const res = await real();
    if (r.calls.at(-1) === "worktree remove") stop.abort();
    return res;
  });
  await assert.rejects(run(r), aborted);
  assert.equal(fs.existsSync(r.wt), false);
  assert.equal(trusted(r), false);
  assert.equal(r.calls.at(-1), "worktree remove");
  assert.match(git(r.cwd, "branch"), /feat/);
});

test("output over the cap at any git call before the removal is an error, and nothing is removed", async (t) => {
  const all = await callsOf(t);
  for (let n = 1; n < all.length - 1; n++) {
    const r = rig(t, (at, real) => (at === n ? Promise.resolve(CAP) : real()));
    const before = kept(r);
    const a = await answer(run(r));
    assert.deepEqual([a.ok, a.error, a.precondition], [false, "output_cap", undefined], `${n} ${all[n - 1]}`);
    assert.deepEqual(kept(r), before, `${n} ${all[n - 1]}`);
  }
});

test("output over the cap once the worktree is gone: the removal is told, the branch counts as kept", async (t) => {
  const sha = git(rig(t).cwd, "rev-parse", "feat").trim();
  for (const [sub, more, deleted] of [["branch", {}, false], ["update-ref", { verifiedMerged: sha, verifiedBranch: "feat", config: { baseBranch: "main" } }, false], ["config", { verifiedMerged: sha, verifiedBranch: "feat" }, true]] as const) {
    const r = rig(t, (_at, real) => (r.calls.includes("worktree remove") && r.calls.at(-1) === sub ? Promise.resolve(CAP) : real()));
    const a = await answer(run(r, more));
    assert.deepEqual([a.ok, a.branchDeleted, typeof a.branchMessage], [true, deleted, deleted ? "undefined" : "string"], sub);
    assert.equal(r.calls.at(-1), sub);
    assert.equal(fs.existsSync(r.wt), false);
    assert.equal(trusted(r), false);
  }
});

test("post-Git cleanup and trust release finish before a cancel or a capped branch result is reported", async (t) => {
  for (const stopReason of ["cancel", "cap"] as const) {
    const r = rig(t, async (_at, real, stop) => {
      if (r.calls.at(-1) === "branch" && stopReason === "cap") return CAP;
      const res = await real();
      if (r.calls.at(-1) === "worktree remove") {
        write(r.wt, "kept/note", "keep");
        fs.mkdirSync(path.join(r.wt, "empty/sub"), { recursive: true });
        if (stopReason === "cancel") stop.abort();
      }
      return res;
    });
    const a = await answer(run(r));
    assert.deepEqual([a.ok, a.error], [false, "worktree_remains"]);
    assert.match(a.message, /remaining: kept\/note\); branch feat deletion could not be confirmed/);
    assert.equal(trusted(r), false);
    assert.equal(fs.existsSync(path.join(r.wt, "empty")), false);
    assert.equal(fs.readFileSync(path.join(r.wt, "kept/note"), "utf8"), "keep");
    assert.equal(r.calls.at(-1), stopReason === "cancel" ? "worktree remove" : "branch");
    assert.match(git(r.cwd, "branch"), /feat/);
  }
});

const checked = (r: Rig, more: Partial<WorktreeCheck> = {}): WorktreeCheck => ({ target: r.wt, mainDir: r.cwd, branch: "feat", head: "", untracked: ["build/", ".workflow/"], withGit: [], workflowExempt: true, ...more });

test("a name git cannot be given is refused before the archive and the first delete", { skip: WIN && "POSIX names" }, async (t) => {
  for (const more of [{ target: "/x\udce9" }, { mainDir: "/x\udce9" }, { branch: "x\udce9" }]) {
    const r = rig(t);
    const before = kept(r);
    const raw = (e: unknown): boolean => e instanceof ActionError && e.name === "raw_name";
    await assert.rejects(withGitContext(r.io, {}, (ctx) => archiveBeforeRemove(ctx, checked(r, more), path.join(r.top, "arch"))), raw);
    await assert.rejects(withGitContext(r.io, {}, (ctx) => removeWorktree(ctx, checked(r, more))), raw);
    assert.deepEqual(r.calls, []);
    assert.equal(fs.existsSync(path.join(r.top, "arch")), false);
    assert.deepEqual(kept(r), before);
  }
});

test("a worktree or a trust store outside the file root rejects before anything is removed", async (t) => {
  for (const inside of ["cwd", "both"] as const) {
    const r = rig(t);
    const root = inside === "cwd" ? r.cwd : r.top;
    const other = fs.realpathSync.native(mkTestTmp("pf-safeops-other-"));
    const lookup = r.io.fs; // git lies outside the narrow root: only its lookup may go there
    t.after(() => rmTestTmp(other));
    const env = { ...r.io.env, TMPDIR: r.cwd, TEMP: r.cwd, TMP: r.cwd, ...(inside === "both" ? { PI_CODING_AGENT_DIR: other } : {}) };
    r.io = { ...r.io, env, fs: { ...createFileRoot(root, { cwd: r.cwd }), isExecutable: (p) => isExecutable(lookup, p) } };
    const before = kept(r);
    await assert.rejects(run(r), (e: Error) => isSandboxRefusal(e) && (inside === "cwd" ? /[\\/]wt$/.test(e.message) : e.message.includes(other)), inside);
    assert.equal(r.calls.at(-1), inside === "cwd" ? "rev-parse" : "ls-files", "git had answered up to the refusal");
    assert.ok(!r.calls.includes("worktree remove"));
    assert.deepEqual(kept(r), before);
  }
});

test("the source holds no option that forces git", () => {
  const dir = path.join(import.meta.dirname, "..");
  for (const name of fs.readdirSync(dir).filter((n) => /^safeops-.*\.ts$|^safe-ops\.ts$/.test(n))) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, name), "utf8"), /["'`](?:--force[\w-]*|-f|-D|-ff)["'`]/, name);
  }
});

test("a link or junction in place of litter: only the entry goes, never what it leads to", async (t) => {
  const r = rig(t);
  write(r.top, "deps/keep", "keep");
  fs.symlinkSync(path.join(r.top, "deps"), path.join(r.wt, "target"), "junction");
  fs.symlinkSync(path.join(r.top, "deps"), path.join(r.wt, "build", "inner"), "junction");
  const a = await answer(run(r));
  assert.deepEqual([a.ok, a.branchDeleted], [true, true], JSON.stringify(a));
  assert.equal(fs.existsSync(r.wt), false);
  assert.equal(fs.readFileSync(path.join(r.top, "deps", "keep"), "utf8"), "keep");
});

for (const which of ["same volume", "other volume"] as const) {
  test(`a mounted ${which} as litter and inside litter: the mount point goes, the volume keeps what it holds`, { skip: !WIN && "only Windows has mounted folders" }, async (t) => {
    const py = await needPython(t);
    if (!py) return;
    usePython(py.executable);
    try {
      const volume = volumeOf(which);
      const held = fs.readdirSync(volume).sort();
      for (const inside of [false, true]) {
        const inner = inside ? "litter" : "";
        await withMountAsync(volume, async (dir) => {
          const target = fs.realpathSync.native(dir);
          const mountPoint = path.join(target, inner, "entry");
          assert.equal(fs.existsSync(mountPoint), true);
          const r = rig(t, () => Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false })); // git itself has no part in it
          const chk = checked(r, { target, untracked: [inside ? `${inner}/` : "entry/"] });
          try {
            await withGitContext(r.io, {}, (ctx) => removeWorktree(ctx, chk));
            assert.equal(fs.existsSync(mountPoint), false, "the mount point is gone");
            assert.equal(fs.existsSync(target), false, "the empty worktree is gone");
          } finally {
            assert.deepEqual(fs.readdirSync(volume).sort(), held);
          }
        }, inner);
      }
    } catch (e) {
      if (!(e instanceof NotProven)) throw e;
      t.skip(`not proven: ${e.message}`);
    }
  });

  test(`a mounted ${which} left after Git: worktree_remains, mount and volume kept`, { skip: !WIN && "only Windows has mounted folders" }, async (t) => {
    const py = await needPython(t);
    if (!py) return;
    usePython(py.executable);
    try {
      const volume = volumeOf(which);
      const held = fs.readdirSync(volume).sort();
      await withMountAsync(volume, async (dir) => {
        const target = fs.realpathSync.native(dir);
        const mountPoint = path.join(target, "litter", "entry");
        assert.equal(fs.existsSync(mountPoint), true);
        const r = rig(t, () => Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false }));
        const chk = checked(r, { target, untracked: [] });
        await assert.rejects(withGitContext(r.io, {}, (ctx) => removeWorktree(ctx, chk)), (e) => {
          assert.ok(e instanceof WorktreeRemains);
          assert.equal(e.name, "worktree_remains");
          assert.match(e.detail, /remaining: litter\/entry\)/);
          return true;
        });
        assert.equal(fs.existsSync(target), true);
        assert.equal(r.io.fs.lstat!(mountPoint).kind, "link", "the mount point is still marked");
        assert.deepEqual(fs.readdirSync(mountPoint).sort(), held);
        assert.deepEqual(fs.readdirSync(volume).sort(), held);
      }, "litter");
    } catch (e) {
      if (!(e instanceof NotProven)) throw e;
      t.skip(`not proven: ${e.message}`);
    }
  });
}
