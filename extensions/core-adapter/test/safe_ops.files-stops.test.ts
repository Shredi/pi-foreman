// What stops `move` and `copy` of the safe_ops.py port and has no Python counterpart: a cancel, a name git cannot be given, output over the cap, a path outside the file
// root. None of them becomes an answer about the files, and a copy that stops half way is removed again.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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

test("T12: zero inodes with a known device allow copy, fallback move, rollback and recursive removal", async (t) => {
  const r = rig(t);
  write(r.cwd, "src/a", "a");
  write(r.cwd, "src/sub/b", "b");
  write(r.cwd, "source", "source");
  const { lstatSync, fstatSync } = nodeFs;
  const full = Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
  let otherDevice = false;
  const foreign = path.join(r.cwd, "foreign");
  const link = (): never => { throw Object.assign(new Error("no hard links"), { code: "EPERM" }); };
  const failCopy: NonNullable<FileRoot["copyExclusive"]> = function (...args) {
    return r.io.fs.copyExclusive!.apply({ ...r.io.fs, copyStat() {
      otherDevice = args[1] === foreign;
      throw full;
    } }, args);
  };
  Object.assign(nodeFs, {
    lstatSync(p: Parameters<typeof lstatSync>[0], opts?: Parameters<typeof lstatSync>[1]) {
      if (!opts?.bigint) return lstatSync(p, opts);
      const st = lstatSync(p, { ...opts, bigint: true });
      if (st) Object.assign(st, { ino: 0n, dev: otherDevice && String(p) === foreign ? st.dev + 1n : st.dev });
      return st;
    },
    fstatSync(fd: number, opts?: fs.StatOptions) {
      return opts?.bigint ? Object.assign(fstatSync(fd, { bigint: true }), { ino: 0n }) : fstatSync(fd, opts);
    },
  });
  syncBuiltinESMExports();
  try {
    const looked = r.io.fs.lstat!(path.join(r.cwd, "src"));
    assert.equal(looked.id, null);
    assert.equal(looked.dev, lstatSync(r.cwd, { bigint: true }).dev.toString());
    assert.equal((await answer(run(r, "copy", "src", "copy"))).action, "copy_dir");
    assert.equal((await answer(run(r, "move", "source", "moved", {}, { link }))).action, "rename_file");
    assert.equal(fs.readFileSync(path.join(r.cwd, "copy", "sub", "b"), "utf8"), "b");
    assert.equal(fs.readFileSync(path.join(r.cwd, "moved"), "utf8"), "source");
    assert.equal(fs.existsSync(path.join(r.cwd, "source")), false);
    await r.io.fs.rmtree!(path.join(r.cwd, "copy"));
    assert.equal(fs.existsSync(path.join(r.cwd, "copy")), false);
    assert.equal((await answer(run(r, "copy", "src", "rollback", {}, { copyExclusive: failCopy }))).error, "copy_failed");
    assert.equal(fs.existsSync(path.join(r.cwd, "rollback")), false);
    assert.equal((await answer(run(r, "copy", "src/a", "foreign", {}, { copyExclusive: failCopy }))).error, "copy_failed");
    assert.equal(fs.readFileSync(foreign, "utf8"), "a", "a different device is not our entry even when neither inode is known");
  } finally {
    Object.assign(nodeFs, { lstatSync, fstatSync });
    syncBuiltinESMExports();
  }
});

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
    const mkdirExclusive: NonNullable<FileRoot["mkdirExclusive"]> = (...args) => {
      if (!args[0].includes("pf-nohooks-")) made.push(args[0]);
      r.io.fs.mkdirExclusive!(...args);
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
      mkdirExclusive: counted(real.mkdirExclusive!.bind(real)),
      copyExclusive: counted(real.copyExclusive!.bind(real)),
      copyStat: counted(real.copyStat!.bind(real)),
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
    mkdirExclusive: (...args) => {
      if (!args[0].includes("pf-nohooks-")) made++;
      real.mkdirExclusive!(...args);
    },
  }), aborted);
  assert.equal(made, 0);
  assert.deepEqual(listed.filter((name) => name === "d" || name === "sub"), ["d"], "the scan stops as well");

  const stop = new AbortController();
  r.io = { ...r.io, signal: stop.signal };
  let copied = 0;
  await assert.rejects(run(r, "copy", "d", "e", {}, {
    copyExclusive: (...args) => {
      if (++copied === 1) setImmediate(() => stop.abort());
      return real.copyExclusive!(...args);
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
    const copyExclusive: NonNullable<FileRoot["copyExclusive"]> = (...args) => {
      if (args[0].endsWith("b")) throw new TypeError(text);
      return r.io.fs.copyExclusive!(...args);
    };
    await assert.rejects(run(r, "copy", "d", "e", {}, { copyExclusive }), (e: Error) => e instanceof TypeError && e.message === text);
    assert.deepEqual(state(r), before);
  }
});

test("a target folder swapped for a link out of the file root: `copy_failed`, nothing behind the link is written or deleted, a move keeps its source", async (t) => {
  const link = (): never => { throw Object.assign(new Error("no hard links"), { code: "EPERM" }); };
  for (const [op, src, dst, at, rel] of [["copy", "d", "hold/e", "copyExclusive", "hold/e/a"], ["copy", "d", "hold/e", "mkdirExclusive", "hold/e"], ["copy", "d", "hold/e", "copyStat", "hold/e"],
    ["copy", "d/a", "hold/e", "copyExclusive", "hold/e"], ["move", "d/a", "hold/e", "copyExclusive", "hold/e"]] as const) {
    const r = rig(t);
    const outside = path.join(r.top, "outside");
    write(r.cwd, "d/a", "ours");
    fs.mkdirSync(path.join(r.cwd, "hold"));
    write(outside, op === "copy" && src === "d" ? "e/a" : "keep", "theirs");
    if (at === "mkdirExclusive") fs.rmSync(path.join(outside, "e"), { recursive: true });
    const before = treeOf(outside);
    const lookup = r.io.fs; // git lies outside the narrow root: only its lookup may go there
    const root = createFileRoot(r.cwd);
    r.io = { ...r.io, env: { ...r.io.env, TMPDIR: r.cwd, TEMP: r.cwd, TMP: r.cwd }, fs: { ...root, isExecutable: (p) => isExecutable(lookup, p) } };
    let swapped = false;
    const swap = (p: string): void => {
      if (swapped || !p.startsWith(path.join(r.cwd, "hold"))) return;
      fs.renameSync(path.join(r.cwd, "hold"), path.join(r.cwd, "saved"));
      fs.symlinkSync(outside, path.join(r.cwd, "hold"), win ? "junction" : "dir");
      swapped = true; // only now: the copy can answer a swap that failed half way like a whole one
    };
    const a = await answer(run(r, op, src, dst, {}, {
      link,
      mkdirExclusive(...args) { if (at === "mkdirExclusive") swap(args[0]); root.mkdirExclusive!(...args); },
      copyExclusive(...args) { if (at === "copyExclusive") swap(args[1]); return root.copyExclusive!(...args); },
      copyStat(...args) { if (at === "copyStat") swap(args[1]); root.copyStat!(...args); },
    }));
    assert.ok(swapped);
    assert.deepEqual([a.error, a.message], ["copy_failed", `copy_failed: the destination changed during the copy: ${rel} (entries that could not be checked were left in place)`], `${op} ${src} ${at}`);
    assert.deepEqual(treeOf(outside), before, `${op} ${src} ${at}`);
    assert.equal(fs.readFileSync(path.join(r.cwd, "d", "a"), "utf8"), "ours");
  }
});

/** Moves `folder` to `saved` and puts a link to `to` in its place. */
const relink = (folder: string, saved: string, to = saved): void => {
  fs.renameSync(folder, saved);
  fs.symlinkSync(to, folder, win ? "junction" : "dir");
};
const changedAt = (rel: string): string => `copy_failed: the destination changed during the copy: ${rel} (entries that could not be checked were left in place)`;

test("unknown inodes: a foreign folder behind an ancestor swapped for a link gets nothing and loses nothing", async (t) => {
  const r = rig(t);
  for (const rel of ["src/sub/a", "src/sub/b"]) write(r.cwd, rel, "own");
  write(r.top, "other/sub/a", "foreign");
  const before = treeOf(path.join(r.top, "other"));
  const sub = path.join(r.top, "other", "sub");
  fs.utimesSync(sub, 1_000_000_000, 1_000_000_000);
  const { lstatSync, fstatSync } = nodeFs;
  Object.assign(nodeFs, {
    lstatSync(p: Parameters<typeof lstatSync>[0], opts?: Parameters<typeof lstatSync>[1]) {
      if (!opts?.bigint) return lstatSync(p, opts);
      const st = lstatSync(p, { ...opts, bigint: true });
      return st && Object.assign(st, { ino: 0n });
    },
    fstatSync: (fd: number, opts?: fs.StatOptions) => (opts?.bigint ? Object.assign(fstatSync(fd, { bigint: true }), { ino: 0n }) : fstatSync(fd, opts)),
  });
  syncBuiltinESMExports();
  let swapped = false;
  try {
    const a = await answer(run(r, "copy", "src", "out", {}, { copyExclusive(...args) {
      const n = r.io.fs.copyExclusive!(...args);
      if (args[1] === path.join(r.cwd, "out", "sub", "a")) {
        relink(path.join(r.cwd, "out"), path.join(r.cwd, "saved"), path.join(r.top, "other"));
        swapped = true;
      }
      return n;
    } }));
    assert.equal(a.message, changedAt(path.join("out", "sub", "b")));
  } finally {
    Object.assign(nodeFs, { lstatSync, fstatSync });
    syncBuiltinESMExports();
  }
  assert.ok(swapped);
  assert.deepEqual(treeOf(path.join(r.top, "other")).map(([p, kind]) => [p, kind]), before.map(([p, kind]) => [p, kind]));
  assert.equal(fs.readFileSync(path.join(sub, "a"), "utf8"), "foreign");
  assert.equal(fs.statSync(sub).mtimeMs, 1_000_000_000_000);
});

for (const [what, member, victim] of [["file", "unlink", "out/x/sub/a"], ["folder", "rmdirEntry", "out/x/sub/empty"]] as const) {
  for (const hold of ["out/x/sub", "out/x", "out"]) {
    test(`a rollback deletes no ${what} behind ${hold} when it becomes a link between the check and the delete`, async (t) => {
      const r = rig(t);
      const at = (rel: string): string => path.join(r.cwd, ...rel.split("/"));
      write(r.cwd, "src/x/sub/a", "a");
      write(r.cwd, "src/x/z", "z");
      fs.mkdirSync(at("src/x/sub/empty"));
      const real = r.io.fs;
      let swapped = false;
      const swap = (p: string): void => {
        if (swapped || p !== at(victim)) return;
        relink(at(hold), at("saved"));
        swapped = true; // only now: the rollback swallows an error of the swap
      };
      const a = await answer(run(r, "copy", "src", "out", {}, {
        copyStat(...args) {
          if (args[1] === at("out/x/sub")) throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
          real.copyStat!(...args);
        },
        [member]: (...args: [string]) => {
          swap(args[0]);
          (real[member] as (...x: typeof args) => void)(...args);
        },
      }));
      assert.ok(swapped);
      assert.ok(fs.existsSync(path.join(at("saved"), path.relative(at(hold), at(victim)))), "it is still there");
      assert.equal(a.message, changedAt(path.join(...victim.split("/"))));
    });
  }
}

for (const [what, member, victim] of [["file", "unlink", "out/x/sub/a"], ["folder", "rmdirEntry", "out/x/sub/empty"]] as const) {
  for (const hold of ["out/x/sub", "out/x", "out"]) {
    test(`a rollback names the ${what} that went while ${hold} became a link between the check and the delete`, async (t) => {
      const r = rig(t);
      const at = (rel: string): string => path.join(r.cwd, ...rel.split("/"));
      write(r.cwd, "src/x/sub/a", "a");
      write(r.cwd, "src/x/z", "z");
      fs.mkdirSync(at("src/x/sub/empty"));
      const real = r.io.fs;
      let swapped = false;
      const a = await answer(run(r, "copy", "src", "out", {}, {
        copyStat(...args) {
          if (args[1] === at("out/x/sub")) throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
          real.copyStat!(...args);
        },
        [member]: (...args: [string]) => {
          if (!swapped && args[0] === at(victim)) {
            fs.rmSync(at(victim), { recursive: true });
            relink(at(hold), at("saved"));
            swapped = true; // only now: the rollback swallows an error of the swap
          }
          (real[member] as (...x: typeof args) => void)(...args);
        },
      }));
      assert.ok(swapped);
      assert.equal(a.message, changedAt(path.join(...victim.split("/"))));
    });
  }
}
