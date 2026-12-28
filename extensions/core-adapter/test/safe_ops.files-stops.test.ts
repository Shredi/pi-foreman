// What stops `move` and `copy` of the safe_ops.py port and has no Python counterpart: a cancel, a name git cannot be given, output over the cap, a path outside the file
// root. None of them becomes an answer about the files, and a copy that stops half way is removed again.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { boardIo } from "../board.ts";
import { isExecutable } from "../fsroot-compat.ts";
import { isSandboxRefusal } from "../hookio.ts";
import { createFileRoot, encodeSurrogateEscapes, type FileRoot, type PortIo } from "../paritykit.ts";
import { main } from "../safe-ops.ts";
import { SafeOpsAbort } from "../safeops-core.ts";
import { defaultSpawner, type SpawnResult, type Spawner } from "../spawn.ts";
import { git, initRepo, treeOf, write } from "./_safeops.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";
const RESULT: SpawnResult = { code: 0, stdout: "", stderr: "", timedOut: false };

interface Rig {
  top: string;
  cwd: string;
  tmp: string;
  io: PortIo;
  stop: AbortController;
  /** The git subcommands that started. */
  calls: string[];
}
/** A repository in `<top>/cwd` and an empty temp folder; `around` replaces what a git call answers. */
function rig(t: TestContext, around: (n: number, real: () => Promise<SpawnResult>, stop: AbortController) => Promise<SpawnResult> = (_n, real) => real()): Rig {
  const top = fs.realpathSync.native(mkTestTmp("pf-safeops-stops-"));
  t.after(() => rmTestTmp(top));
  const [cwd, tmp] = [path.join(top, "cwd"), path.join(top, "tmp")];
  fs.mkdirSync(cwd);
  fs.mkdirSync(tmp);
  initRepo(cwd);
  const stop = new AbortController();
  const calls: string[] = [];
  const spawner: Spawner = (command, args, options) => {
    calls.push(args[6]!);
    return around(calls.length, () => defaultSpawner(command, args, options), stop);
  };
  return { top, cwd, tmp, io: { ...boardIo({ spawner, cwd, env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } }), signal: stop.signal }, stop, calls };
}
const run = (r: Rig, op: "move" | "copy", src: string, dst: string, more: object = {}, over: Partial<FileRoot> = {}): ReturnType<typeof main> =>
  main([], { ...r.io, fs: { ...r.io.fs, ...over }, stdin: JSON.stringify({ op, cwd: ".", args: { src, dst }, ...more }) });
const answer = async (out: ReturnType<typeof main>): Promise<Record<string, any>> => JSON.parse(((await out) as { stdout: string }).stdout);
const aborted = (e: unknown): boolean => e instanceof SafeOpsAbort;
/** The tree and git's view of it; the refresh of the index that `git status` does is no change. */
const state = (r: Rig): unknown => [treeOf(r.top), git(r.cwd, "status", "--porcelain")];

// ------------------------------------------------------------------ refusals before a change

const holdsRawNames = process.platform === "linux";

test("a move: a target git cannot be given is refused before `git mv` starts", { skip: win && "POSIX names" }, async (t) => {
  const r = rig(t);
  const before = state(r);
  const a = await answer(run(r, "move", "tracked.txt", "x\udce9"));
  assert.deepEqual([a.ok, a.error], [false, "raw_name"]);
  assert.deepEqual(r.calls, ["rev-parse", "ls-files", "status"]);
  assert.deepEqual(state(r), before);
});

test("a move: a source git cannot be given is refused before `ls-files` starts, never moved as untracked", { skip: !holdsRawNames && "not proven here: the file system takes no such name" }, async (t) => {
  const r = rig(t);
  fs.writeFileSync(encodeSurrogateEscapes(`${r.cwd}/a\udce9`), "x");
  const before = state(r);
  const a = await answer(run(r, "move", "a\udce9", "b"));
  assert.deepEqual([a.ok, a.error], [false, "raw_name"]);
  assert.deepEqual(r.calls, ["rev-parse"]);
  assert.deepEqual(state(r), before);
});

for (const [n, name] of ["rev-parse", "ls-files", "status", "mv"].entries()) {
  test(`a move: output over the cap at \`${name}\` is an error, never "not tracked" or "clean"`, async (t) => {
    const r = rig(t, (at, real) => (at === n + 1 ? Promise.resolve({ ...RESULT, code: null, error: Object.assign(new Error("cap"), { code: "output_cap" }) }) : real()));
    const before = state(r);
    const a = await answer(run(r, "move", "tracked.txt", "b"));
    assert.deepEqual([a.ok, a.error, a.precondition], [false, "output_cap", undefined]);
    assert.equal(r.calls.at(-1), name);
    assert.deepEqual(state(r), before);
  });
}

test("a path outside the file root rejects: it is never missing, and a root there is never left out", async (t) => {
  const r = rig(t);
  const outside = path.join(r.top, "outside");
  write(r.top, "outside/a.txt", "x");
  const lookup = r.io.fs; // git lies outside the narrow root: only its lookup may go there
  r.io = { ...r.io, env: { ...r.io.env, TMPDIR: r.cwd, TEMP: r.cwd, TMP: r.cwd }, fs: { ...createFileRoot(r.cwd), isExecutable: (p) => isExecutable(lookup, p) } };
  const before = state(r);
  /** The refusal is about that path and comes after these git calls: nothing else ended the operation. */
  const refuses = async (calls: string[], ...[op, src, dst, more]: ["move" | "copy", string, string, object?]): Promise<void> => {
    r.calls.length = 0;
    await assert.rejects(run(r, op, src, dst, more), (e: Error) => isSandboxRefusal(e) && e.message.includes(outside));
    assert.deepEqual(r.calls, calls);
  };
  for (const op of ["move", "copy"] as const) {
    await refuses(["rev-parse"], op, path.join(outside, "a.txt"), "b");
    await refuses(["rev-parse"], op, "tracked.txt", path.join(outside, "b"));
  }
  for (const key of ["srcRoots", "dstRoots"]) await refuses([], "copy", "tracked.txt", "b", { [key]: [outside] }); // the roots come first, as in Python
  assert.deepEqual(state(r), before);
});

test("a real file or folder with a device name, as Node can make one: Python sees the device there", { skip: !win && "only Windows has device names" }, async (t) => {
  for (const [op, src, dst, name] of [["move", "tracked.txt", "nul/b", "dst_parent_missing"], ["copy", "tracked.txt", "nul/b", "dst_parent_missing"], ["move", "nul", "b", "outside_workspace"], ["copy", "nul", "b", "outside_workspace"], ["copy", "d", "e", "src_not_regular"]] as const) {
    const r = rig(t);
    fs.mkdirSync(path.join(r.cwd, "nul"));
    write(r.cwd, "d/nul", "x");
    const before = treeOf(r.top);
    const a = await answer(run(r, op, src, dst));
    assert.deepEqual([a.ok, a.precondition], [false, name], `${op} ${src} ${dst}`);
    assert.deepEqual(r.calls, ["rev-parse"]);
    assert.deepEqual(treeOf(r.top), before);
  }
});

// ------------------------------------------------------------------ cancel

for (const [n, name] of ["rev-parse", "ls-files", "status"].entries()) {
  test(`a move cancelled during \`${name}\` starts no further git call and changes nothing`, async (t) => {
    const r = rig(t, async (at, real, stop) => {
      const res = await real();
      if (at === n + 1) stop.abort();
      return res;
    });
    const before = state(r);
    await assert.rejects(run(r, "move", "tracked.txt", "b"), aborted);
    assert.equal(r.calls.length, n + 1);
    assert.deepEqual(state(r), before);
  });
}

test("a cancel after the last git call: no link, no rename and no copy starts", async (t) => {
  for (const [op, src] of [["move", "a.txt"], ["move", "d"], ["copy", "a.txt"], ["copy", "d"], ["copy", "none"]] as const) {
    const last = op === "move" ? 2 : 1;
    const r = rig(t, async (at, real, stop) => {
      const res = await real();
      if (at === last) stop.abort();
      return res;
    });
    write(r.cwd, "a.txt", "x");
    write(r.cwd, "d/b.txt", "x");
    fs.mkdirSync(path.join(r.cwd, "none"));
    const before = state(r);
    const made: string[] = [];
    const mkdirExclusive = (p: string, mode?: number): void => {
      if (!p.includes("pf-nohooks-")) made.push(p);
      r.io.fs.mkdirExclusive!(p, mode);
    };
    await assert.rejects(run(r, op, src, "new", {}, { mkdirExclusive }), aborted, `${op} ${src}`);
    assert.deepEqual(made, []);
    assert.equal(r.calls.length, last);
    assert.deepEqual(state(r), before);
  }
});

test("a cancel between the link and the unlink of a move keeps the source", async (t) => {
  const r = rig(t);
  write(r.cwd, "a.txt", "x");
  const link = (from: string, to: string): void => {
    r.io.fs.link!(from, to);
    r.stop.abort();
  };
  await assert.rejects(run(r, "move", "a.txt", "b.txt", {}, { link }), aborted);
  assert.equal(fs.readFileSync(path.join(r.cwd, "a.txt"), "utf8"), "x");
});

test("a copy cancelled at any file change is removed again, in full, and is never `copy_failed`", async (t) => {
  const changes = 8; // e, a, in, none, z, in/b, the times of none and of in; the times of e are the last change, after which nothing asks
  for (let k = 1; k <= changes; k++) {
    const r = rig(t);
    for (const rel of ["a", "z", "in/b"]) write(r.cwd, `d/${rel}`, rel);
    fs.mkdirSync(path.join(r.cwd, "d", "none"));
    const before = state(r);
    let n = 0;
    const counted = <A extends unknown[], R>(f: (...a: A) => R) => (...a: A): R => {
      const res = f(...a);
      if (!String(a[0]).includes("pf-nohooks-") && ++n === k) r.stop.abort();
      return res;
    };
    const real = r.io.fs;
    const over: Partial<FileRoot> = {
      mkdirExclusive: counted((p: string, mode?: number) => real.mkdirExclusive!(p, mode)),
      copyExclusive: counted((from: string, to: string, budget?: number) => real.copyExclusive!(from, to, budget)),
      copyStat: counted((from: string, to: string) => real.copyStat!(from, to)),
    };
    await assert.rejects(run(r, "copy", "d", "e", {}, over), aborted, `change ${k}`);
    assert.equal(n, k, "no change after the cancel");
    assert.deepEqual(state(r), before, `change ${k}`);
  }
});

test("a long copy lets the event loop run: a cancel arrives while the source is looked at and while files are copied", async (t) => {
  const r = rig(t);
  for (let i = 0; i < 600; i++) write(r.cwd, `d/f${i}`, "");
  write(r.cwd, "d/sub/x", "");
  const before = state(r);
  const real = r.io.fs;
  let made = 0;
  const listed: string[] = [];
  await assert.rejects(run(r, "copy", "d", "e", {}, {
    readdir: (p) => {
      setImmediate(() => r.stop.abort());
      listed.push(path.basename(p));
      return real.readdir(p);
    },
    mkdirExclusive: (p, mode) => {
      if (!p.includes("pf-nohooks-")) made++;
      real.mkdirExclusive!(p, mode);
    },
  }), aborted);
  assert.equal(made, 0);
  assert.deepEqual(listed.filter((name) => name === "d" || name === "sub"), ["d"], "the scan stops as well");

  const stop = new AbortController();
  r.io = { ...r.io, signal: stop.signal };
  let copied = 0;
  await assert.rejects(run(r, "copy", "d", "e", {}, {
    copyExclusive: (from, to, budget) => {
      if (++copied === 1) setImmediate(() => stop.abort());
      return real.copyExclusive!(from, to, budget);
    },
  }), aborted);
  assert.ok(copied > 0 && copied <= 256, String(copied));
  assert.deepEqual(state(r), before);
});

test("a bug or a path outside the root in the middle of a copy: the copy goes, the error stays what it is", async (t) => {
  for (const text of ["a bug", "file access outside the sandbox: x"]) {
    const r = rig(t);
    write(r.cwd, "d/a", "x");
    write(r.cwd, "d/b", "x");
    const before = state(r);
    const copyExclusive = (from: string, to: string, budget?: number): number => {
      if (from.endsWith("b")) throw new TypeError(text);
      return r.io.fs.copyExclusive!(from, to, budget);
    };
    await assert.rejects(run(r, "copy", "d", "e", {}, { copyExclusive }), (e: Error) => e instanceof TypeError && e.message === text);
    assert.deepEqual(state(r), before);
  }
});
