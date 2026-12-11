// scripts/test_tmp_root.mjs: the per-run temp root and the start sweep. Every test uses its own bases; the real temp dir is never swept.
import "./_sandbox-home.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const { createRunRoot, leftovers, removeRunRoot, sweepStale, realTmpBase, RUN_PREFIX } = await import(pathToFileURL(path.join(ROOT, "scripts", "test_tmp_root.mjs")).href);

const MADE = [];
after(() => {
  for (const d of MADE) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});
function base() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-tmproot-test-")));
  MADE.push(d);
  return d;
}
const DAY = 24 * 60 * 60 * 1000;
/** A top-level entry `name` in `b` whose mtime is `ageMs` old. */
function entry(b, name, ageMs, { file = false } = {}) {
  const p = path.join(b, name);
  if (file) fs.writeFileSync(p, "x");
  else {
    fs.mkdirSync(p);
    fs.writeFileSync(path.join(p, "f"), "x");
  }
  const t = new Date(Date.now() - ageMs);
  fs.utimesSync(p, t, t);
  return p;
}

test("createRunRoot makes pf-run-* under the base and names it in the env; removeRunRoot removes it with its content", () => {
  const b = base();
  const { root, env } = createRunRoot(b);
  assert.equal(path.dirname(root), b);
  assert.ok(path.basename(root).startsWith(RUN_PREFIX));
  assert.equal(env.FOREMAN_TEST_TMP_ROOT, root);
  assert.equal(env.PI_FOREMAN_TEST_TMP, root);
  if (process.platform === "win32") assert.equal(env.TMPDIR, undefined);
  else assert.deepEqual([env.TMPDIR, env.TMP, env.TEMP], [root, root, root]);
  fs.mkdirSync(path.join(root, "a", "b"), { recursive: true });
  fs.writeFileSync(path.join(root, "top.txt"), "x");
  assert.deepEqual(leftovers(root).sort(), ["a", "top.txt"]);
  removeRunRoot(root);
  assert.ok(!fs.existsSync(root));
  assert.deepEqual(leftovers(root), []);
  removeRunRoot(root); // already gone: no throw
});

test("realTmpBase is os.tmpdir() unless that is under /tmp or win32, then the cache base", () => {
  const t = path.resolve(os.tmpdir());
  const under = t === "/tmp" || t.startsWith("/tmp/");
  if (process.platform === "win32" || under) assert.equal(realTmpBase(), path.join(os.homedir(), ".cache", "pi-foreman-tests"));
  else assert.equal(realTmpBase(), os.tmpdir());
});

test("sweepStale removes old pf- entries only: prefix, age, top level", () => {
  const b = base();
  entry(b, "pf-old-dir", 3 * DAY);
  entry(b, "pf-old-file", 3 * DAY, { file: true });
  entry(b, "pf-new-dir", 1000);
  entry(b, "other-old-dir", 3 * DAY);
  entry(b, "pf-just-inside", DAY - 60_000);
  // an old pf- dir nested in a fresh non-pf dir, and in a fresh pf- dir: never reached
  const keep = entry(b, "keep", 1000);
  const nested = entry(keep, "pf-nested-old", 3 * DAY);
  const fresh = entry(b, "pf-fresh-parent", 1000);
  const nested2 = entry(fresh, "pf-nested-old2", 3 * DAY);
  const r = sweepStale({ bases: [b] });
  assert.equal(r.removed, 2);
  assert.deepEqual(fs.readdirSync(b).sort(), ["keep", "other-old-dir", "pf-fresh-parent", "pf-just-inside", "pf-new-dir"]);
  assert.ok(fs.existsSync(nested) && fs.existsSync(nested2));
});

test("sweepStale takes `now` and `maxAgeMs` and ignores a missing base", () => {
  const b = base();
  entry(b, "pf-a", 2000);
  const r = sweepStale({ bases: [path.join(b, "missing"), b], maxAgeMs: 1000 });
  assert.equal(r.removed, 1);
  entry(b, "pf-b", 1000);
  assert.equal(sweepStale({ bases: [b], now: Date.now() + 10 * DAY }).removed, 1);
});

test("sweepStale does not follow a symlink: the link goes, the target stays", { skip: process.platform === "win32" }, () => {
  const b = base();
  const target = base();
  fs.writeFileSync(path.join(target, "precious"), "x");
  const link = path.join(b, "pf-link");
  fs.symlinkSync(target, link);
  const old = new Date(Date.now() - 3 * DAY);
  fs.lutimesSync(link, old, old);
  const r = sweepStale({ bases: [b] });
  assert.equal(r.removed, 1);
  assert.ok(!fs.existsSync(link));
  assert.ok(fs.existsSync(path.join(target, "precious")));
});

test("sweepStale keeps the persistent pf-rb-work cache", () => {
  const b = base();
  entry(b, "pf-rb-work", 30 * DAY);
  entry(b, "pf-rb-work-other", 30 * DAY);
  assert.equal(sweepStale({ bases: [b] }).removed, 1);
  assert.deepEqual(fs.readdirSync(b), ["pf-rb-work"]);
});

test("sweepStale skips an entry another user owns (where getuid exists)", { skip: typeof process.getuid !== "function" }, (t) => {
  const b = base();
  entry(b, "pf-mine", 3 * DAY);
  const real = process.getuid;
  t.mock.method(process, "getuid", () => real.call(process) + 1);
  const r = sweepStale({ bases: [b] });
  assert.equal(r.removed, 0);
  assert.ok(fs.existsSync(path.join(b, "pf-mine")));
});

test("sweepStale stops at the cap", () => {
  const b = base();
  for (let i = 0; i < 5; i++) entry(b, `pf-old-${i}`, 3 * DAY);
  const r = sweepStale({ bases: [b], cap: 3 });
  assert.equal(r.removed, 3);
  assert.equal(fs.readdirSync(b).length, 2);
});

test("sweepStale stops when the time budget is spent", () => {
  const b = base();
  entry(b, "pf-old-0", 3 * DAY);
  assert.equal(sweepStale({ bases: [b], budgetMs: -1 }).removed, 0);
});

test("leftovers leaves tool caches out of the count", () => {
  const b = base();
  fs.mkdirSync(path.join(b, "node-compile-cache"));
  fs.mkdirSync(path.join(b, "jiti"));
  fs.mkdirSync(path.join(b, "tsx-501"));
  assert.deepEqual(leftovers(b), []);
  fs.mkdirSync(path.join(b, "pf-leak"));
  assert.deepEqual(leftovers(b), ["pf-leak"]);
});

const { removeTree, makeRemovable, writeOwner } = await import(pathToFileURL(path.join(ROOT, "scripts", "test_tmp_root.mjs")).href);
const posixOnly = { skip: process.platform === "win32" || process.getuid?.() === 0 };

test("removeRunRoot removes a root with a 0o555 folder that holds a file", posixOnly, () => {
  const b = base();
  const { root } = createRunRoot(b);
  fs.mkdirSync(path.join(root, "ro", "inner"), { recursive: true });
  fs.writeFileSync(path.join(root, "ro", "inner", "f"), "x");
  fs.writeFileSync(path.join(root, "ro", "f"), "x");
  fs.chmodSync(path.join(root, "ro", "inner"), 0o555);
  fs.chmodSync(path.join(root, "ro"), 0o555);
  assert.deepEqual(removeRunRoot(root), { removed: true });
  assert.ok(!fs.existsSync(root));
});

test("removeRunRoot never follows a symlink: the mode of an outside 0o555 folder stays", posixOnly, () => {
  const b = base();
  const outside = path.join(base(), "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "keep"), "x");
  fs.chmodSync(outside, 0o555);
  try {
    const { root } = createRunRoot(b);
    fs.mkdirSync(path.join(root, "ro"));
    fs.chmodSync(path.join(root, "ro"), 0o555);
    fs.symlinkSync(outside, path.join(root, "link"));
    assert.equal(removeRunRoot(root).removed, true);
    assert.ok(!fs.existsSync(root));
    assert.equal(fs.statSync(outside).mode & 0o777, 0o555);
    assert.ok(fs.existsSync(path.join(outside, "keep")));
  } finally {
    fs.chmodSync(outside, 0o755);
  }
});

test("removeRunRoot returns the code when the root cannot be removed", posixOnly, () => {
  const b = base();
  const { root } = createRunRoot(b);
  fs.chmodSync(b, 0o555);
  try {
    const r = removeRunRoot(root);
    assert.equal(r.removed, false);
    assert.equal(r.code, "EACCES");
  } finally {
    fs.chmodSync(b, 0o755);
  }
});

/** A fake fs over a plain tree {name: {mode, nlink, link, kids}}; records chmod calls and refuses rmSync until `ok`. */
function fakeIo(tree, { rmOk }) {
  const calls = [];
  // the walk joins with path.join (a backslash on win32): split on both separators so the lookup works on every platform
  const at = (p) => p.split(/[\\/]/).filter(Boolean).reduce((n, k) => n.kids[k], { kids: tree });
  const stat = (n) => ({ mode: n.mode, nlink: n.nlink ?? 1, isSymbolicLink: () => !!n.link, isDirectory: () => !!n.kids });
  let removed = 0;
  return {
    calls,
    lstatSync: (p) => stat(at(p)),
    readdirSync: (p) => Object.keys(at(p).kids),
    chmodSync: (p, m) => calls.push([p, m]),
    rmSync: () => {
      if (!rmOk(calls)) throw Object.assign(new Error("x"), { code: "EPERM" });
      removed++;
    },
    get removed() {
      return removed;
    },
  };
}

test("the walk (injected fs): folders get mode|0o700, a link is skipped, files only on win32 and not with nlink > 1", () => {
  const tree = { r: { mode: 0o40555, kids: { d: { mode: 0o40500, kids: { f: { mode: 0o100444 }, h: { mode: 0o100444, nlink: 2 } } }, l: { mode: 0o120777, link: true, kids: { x: { mode: 0 } } } } } };
  const posix = fakeIo(tree, { rmOk: () => true });
  makeRemovable("/r", { io: posix, platform: "linux" });
  // the root is recorded as passed; children are joined with path.join (backslashes on win32)
  assert.deepEqual(posix.calls, [["/r", 0o755], [path.join("/r", "d"), 0o700]]);
  const win = fakeIo(tree, { rmOk: () => true });
  makeRemovable("/r", { io: win, platform: "win32" });
  assert.deepEqual(win.calls.map(([p]) => p), ["/r", path.join("/r", "d"), path.join("/r", "d", "f")]);
  assert.equal(win.calls.at(-1)[1], 0o666);
});

test("removeTree retries once after the walk; no retry help gives the code", () => {
  const tree = { r: { mode: 0o40555, kids: {} } };
  const io = fakeIo(tree, { rmOk: (calls) => calls.length > 0 });
  assert.deepEqual(removeTree("/r", { io, platform: "linux", maxRetries: 0 }), { removed: true });
  const stuck = fakeIo(tree, { rmOk: () => false });
  assert.deepEqual(removeTree("/r", { io: stuck, platform: "linux", maxRetries: 0 }), { removed: false, code: "EPERM" });
});

test("win32: a read-only file is removed", { skip: process.platform !== "win32" }, () => {
  const b = base();
  const { root } = createRunRoot(b);
  const f = path.join(root, "ro.txt");
  fs.writeFileSync(f, "x");
  fs.chmodSync(f, 0o444);
  assert.equal(removeRunRoot(root).removed, true);
  assert.ok(!fs.existsSync(root));
});

test("leftovers leaves the .owner file out", () => {
  const b = base();
  const { root } = createRunRoot(b);
  writeOwner(root);
  assert.deepEqual(leftovers(root), []);
  fs.writeFileSync(path.join(root, "x"), "");
  assert.deepEqual(leftovers(root), ["x"]);
});

function deadPid() {
  // a pid that existed and is gone
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(r.stdout);
}

test("sweepStale removes a young pf-run root whose owner pid is dead, keeps a live one, an own one and one without .owner", () => {
  const b = base();
  const mk = (n, owner) => {
    const p = path.join(b, `${RUN_PREFIX}${n}`);
    fs.mkdirSync(p);
    fs.writeFileSync(path.join(p, "f"), "x");
    if (owner !== undefined) fs.writeFileSync(path.join(p, ".owner"), JSON.stringify({ pid: owner, started: Date.now() }));
    return p;
  };
  const dead = mk("dead", deadPid());
  const live = mk("live", process.pid);
  const none = mk("none");
  const bad = path.join(b, `${RUN_PREFIX}bad`);
  fs.mkdirSync(bad);
  fs.writeFileSync(path.join(bad, ".owner"), "{");
  const res = sweepStale({ bases: [b] });
  assert.equal(res.removed, 1);
  assert.ok(!fs.existsSync(dead));
  for (const p of [live, none, bad]) assert.ok(fs.existsSync(p), p);
});

test("sweepStale keeps the caller's own young root even when its owner pid is dead", () => {
  const b = base();
  const p = path.join(b, `${RUN_PREFIX}mine`);
  fs.mkdirSync(p);
  fs.writeFileSync(path.join(p, ".owner"), JSON.stringify({ pid: deadPid(), started: Date.now() }));
  const saved = process.env.FOREMAN_TEST_TMP_ROOT;
  process.env.FOREMAN_TEST_TMP_ROOT = p;
  try {
    assert.equal(sweepStale({ bases: [b] }).removed, 0);
  } finally {
    if (saved === undefined) delete process.env.FOREMAN_TEST_TMP_ROOT;
    else process.env.FOREMAN_TEST_TMP_ROOT = saved;
  }
  assert.ok(fs.existsSync(p));
});

test("sweepStale removes an old root with a 0o555 folder", posixOnly, () => {
  const b = base();
  const p = entry(b, "pf-old", 2 * DAY);
  fs.mkdirSync(path.join(p, "ro"));
  fs.writeFileSync(path.join(p, "ro", "f"), "x");
  fs.chmodSync(path.join(p, "ro"), 0o555);
  const t = new Date(Date.now() - 2 * DAY);
  fs.utimesSync(p, t, t);
  assert.equal(sweepStale({ bases: [b] }).removed, 1);
  assert.ok(!fs.existsSync(p));
});
