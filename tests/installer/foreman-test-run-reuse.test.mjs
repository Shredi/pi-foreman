// scripts/foreman_test_run.mjs: reuse of a recorded passing full-suite run.
import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "foreman_test_run.mjs");
const { treeKey, runIdentity } = await import(pathToFileURL(SCRIPT).href);

const dirs = [];
function tmp() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-test-reuse-")));
  dirs.push(d);
  return d;
}

// one small git checkout is the cwd of every wrapper run, so the tree key is stable and does not depend on this worktree
const repo = tmp();
const git = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" });
git("init", "-q");
fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
git("add", "a.txt");
git("commit", "-q", "-m", "init");
const TREE = treeKey(repo);
assert.match(TREE, /^[0-9a-f]{40}$/);

const histDir = (dir) => path.join(dir, "test-history");
const history = (dir) => fs.readFileSync(path.join(histDir(dir), "history.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

function env(dir, extra) {
  const e = { ...process.env, FOREMAN_TEST_LOCK_DIR: dir, FOREMAN_TEST_REUSE: "1", ...extra };
  for (const k of ["CI", "NODE_TEST_CONTEXT", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_TIMEOUT", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_RUN_ID", "FOREMAN_TEST_DETACHED"]) if (!(k in (extra ?? {}))) delete e[k];
  for (const [k, v] of Object.entries(extra ?? {})) if (v === null) delete e[k];
  return e;
}
const wrap = (dir, args, extra, cwd = repo) => spawnSync(process.execPath, [SCRIPT, ...args], { env: env(dir, extra), encoding: "utf8", cwd });
const CODE = 'console.log("ran")';
const execArgs = (code) => ["--exec", "--", process.execPath, "-e", code];
const hashOf = (code) => createHash("sha256").update(JSON.stringify([process.execPath, "-e", code])).digest("hex");
const ago = (ms) => new Date(Date.now() - ms).toISOString();

/** A recorded passing run `src1` of CODE in the repo; `extra` overrides fields. */
const ident = (cwd = repo, extra) => runIdentity(cwd, env("unused", extra));
const source = (code = CODE, extra = {}) => ({ id: "src1", mode: "suite", kind: "exec", detached: false, command: "x", commandHash: hashOf(code), cwd: repo, ...ident(), treeStart: TREE, tree: TREE, enqueued: ago(5000), acquired: ago(4000), ended: ago(3000), exit: 0, ...extra });
function seed(dir, lines, file = "history.jsonl") {
  fs.mkdirSync(histDir(dir), { recursive: true });
  fs.writeFileSync(path.join(histDir(dir), file), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
}
const ranOnly = (r) => {
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ran$/m);
  assert.doesNotMatch(r.stdout, /reused run/);
};
const reused = (r) => {
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /foreman_test_run: reused run src1 \(passed, same code, ended \d{4}-/);
  assert.doesNotMatch(r.stdout, /^ran$/m);
};

test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

test("reuse: a second foreground run of the same code is answered by the first", () => {
  const dir = tmp();
  ranOnly(wrap(dir, execArgs(CODE)));
  const first = history(dir)[0];
  assert.equal(first.treeStart, TREE);
  assert.equal(first.commandHash, hashOf(CODE));
  const r = wrap(dir, execArgs(CODE));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`reused run ${first.id} \\(passed, same code, ended `));
  assert.doesNotMatch(r.stdout, /^ran$/m);
});

test("reuse: a run answered from an earlier one writes a history line with reusedFrom", () => {
  const dir = tmp();
  seed(dir, [source()]);
  reused(wrap(dir, execArgs(CODE)));
  const lines = history(dir);
  assert.equal(lines.length, 2);
  assert.equal(lines[1].reusedFrom, "src1");
  assert.equal(lines[1].exit, 0);
  assert.equal(lines[1].commandHash, hashOf(CODE));
  assert.notEqual(lines[1].id, "src1");
});

test("reuse: the log path of the source is printed when the log exists", () => {
  const dir = tmp();
  seed(dir, [source()]);
  fs.writeFileSync(path.join(histDir(dir), "src1.log"), "log\n");
  const r = wrap(dir, execArgs(CODE));
  reused(r);
  assert.match(r.stdout, /foreman_test_run: log .*src1\.log/);
});

test("reuse: a source found only in an archive file is used", () => {
  const dir = tmp();
  seed(dir, [source()], "history-abc-1.jsonl");
  reused(wrap(dir, execArgs(CODE)));
});

test("reuse: a detached start is answered by a recorded run with a done file and --wait reports it", () => {
  const dir = tmp();
  seed(dir, [source()]);
  fs.writeFileSync(path.join(histDir(dir), "src1.done.json"), JSON.stringify({ id: "src1", exit: 0, ended: ago(3000), waitedMs: 0, ranMs: 1000 }));
  const r = wrap(dir, execArgs(CODE), { FOREMAN_TEST_DETACH: "1" });
  reused(r);
  assert.match(r.stdout, /--wait src1/);
  const w = wrap(dir, ["--wait", "src1"]);
  assert.equal(w.status, 0, w.stderr);
  assert.match(w.stdout, /run src1 done, exit 0/);
});

test("reuse miss: a detached source whose done file is missing runs normally", () => {
  const dir = tmp();
  seed(dir, [source()]);
  const r = wrap(dir, execArgs(CODE), { FOREMAN_TEST_DETACH: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /reused run/);
  const id = /run ([a-z0-9-]+) detached/.exec(r.stdout)[1];
  assert.notEqual(id, "src1");
  const w = wrap(dir, ["--wait", id, "--max", "60"]);
  assert.match(w.stdout, /run [a-z0-9-]+ done, exit 0/);
});

test("reuse miss: no record", () => {
  ranOnly(wrap(tmp(), execArgs(CODE)));
});

test("reuse miss: the source failed", () => {
  const dir = tmp();
  seed(dir, [source(CODE, { exit: 1 })]);
  ranOnly(wrap(dir, execArgs(CODE)));
});

test("reuse miss: the source has another tree", () => {
  const dir = tmp();
  seed(dir, [source(CODE, { tree: "0".repeat(40), treeStart: "0".repeat(40) })]);
  ranOnly(wrap(dir, execArgs(CODE)));
});

test("reuse miss: the source has an empty tree", () => {
  const dir = tmp();
  seed(dir, [source(CODE, { tree: "", treeStart: "" })]);
  ranOnly(wrap(dir, execArgs(CODE)));
});

test("reuse miss: treeStart differs from tree (the code changed during the source run)", () => {
  const dir = tmp();
  seed(dir, [source(CODE, { treeStart: "1".repeat(40) })]);
  ranOnly(wrap(dir, execArgs(CODE)));
});

test("reuse miss: a source line without treeStart", () => {
  const dir = tmp();
  const { treeStart, ...old } = source();
  seed(dir, [old]);
  ranOnly(wrap(dir, execArgs(CODE)));
});

test("reuse miss: a source older than the window", () => {
  const dir = tmp();
  seed(dir, [source(CODE, { ended: ago(25 * 3600_000) })]);
  ranOnly(wrap(dir, execArgs(CODE)));
});

test("reuse: FOREMAN_TEST_REUSE_HOURS widens the window", () => {
  const dir = tmp();
  seed(dir, [source(CODE, { ended: ago(25 * 3600_000) })]);
  reused(wrap(dir, execArgs(CODE), { FOREMAN_TEST_REUSE_HOURS: "48" }));
});

test("reuse miss: another cwd of another repository", () => {
  const dir = tmp();
  seed(dir, [source(CODE, { cwd: tmp(), repo: path.join(tmp(), ".git") })]);
  ranOnly(wrap(dir, execArgs(CODE)));
});

test("reuse miss: another command", () => {
  const dir = tmp();
  seed(dir, [source('console.log("other")')]);
  ranOnly(wrap(dir, execArgs(CODE)));
});

test("reuse miss: another kind", () => {
  const dir = tmp();
  seed(dir, [source(CODE, { kind: "node" })]);
  ranOnly(wrap(dir, execArgs(CODE)));
});

test("reuse miss: a reusedFrom line is never a source", () => {
  const dir = tmp();
  seed(dir, [source(CODE, { reusedFrom: "older" })]);
  ranOnly(wrap(dir, execArgs(CODE)));
});

test("reuse miss: a line without commandHash is never a source", () => {
  const dir = tmp();
  const { commandHash, ...old } = source();
  seed(dir, [old]);
  ranOnly(wrap(dir, execArgs(CODE)));
});

test("reuse miss: two commands that share their first 119 characters do not reuse each other", () => {
  const dir = tmp();
  const pad = `/*${"x".repeat(150)}*/`;
  const a = `console.log("ran");${pad}1`;
  const b = `console.log("ran");${pad}2`;
  ranOnly(wrap(dir, execArgs(a)));
  ranOnly(wrap(dir, execArgs(b)));
  const r = wrap(dir, execArgs(a));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /reused run/);
});

test("reuse off: FOREMAN_TEST_REUSE=0 always runs", () => {
  const dir = tmp();
  seed(dir, [source()]);
  ranOnly(wrap(dir, execArgs(CODE), { FOREMAN_TEST_REUSE: "0" }));
});

test("reuse off: a truthy CI without FOREMAN_TEST_REUSE runs; an explicit FOREMAN_TEST_REUSE=1 wins over CI", () => {
  const dir = tmp();
  seed(dir, [source()]);
  ranOnly(wrap(dir, execArgs(CODE), { CI: "1", FOREMAN_TEST_REUSE: null }));
  // the CI run above recorded a newer pass, which is the source now
  assert.match(wrap(dir, execArgs(CODE), { CI: "1", FOREMAN_TEST_REUSE: "1" }).stdout, /reused run/);
});

test("reuse: a targeted run is never reused", () => {
  const dir = tmp();
  const file = path.join(tmp(), "ok.test.mjs");
  fs.writeFileSync(file, 'import { test } from "node:test";\ntest("x", () => {});\n');
  for (let i = 0; i < 2; i++) {
    const r = wrap(dir, ["--targeted", file]);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /reused run/);
  }
  const lines = history(dir);
  assert.deepEqual(lines.map((l) => [l.mode, l.reusedFrom]), [["targeted", undefined], ["targeted", undefined]]);
  assert.ok(lines[0].treeStart, "a targeted run records treeStart too");
});

test("history: --history counts reuse lines in a separate reused figure and keeps them out of the runs figure", () => {
  const dir = tmp();
  seed(dir, [source(CODE, { id: "a" }), source(CODE, { id: "b", reusedFrom: "a", acquired: null }), source(CODE, { id: "c", reusedFrom: "a", acquired: null })]);
  const r = wrap(dir, ["--history"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^suite exec: runs 1; waited 0 /m);
  assert.match(r.stdout, /^suite exec: reused 2$/m);
  seed(dir, [source(CODE, { id: "a" })]);
  assert.doesNotMatch(wrap(dir, ["--history"]).stdout, /reused/);
});

// ---- cross-worktree reuse and the setup key ----

/** A linked worktree of `repo` at the same commit (a new folder each call). */
function linked() {
  const wt = path.join(tmp(), "wt");
  const r = git("worktree", "add", "-q", "--detach", wt);
  assert.equal(r.status, 0, r.stderr);
  return fs.realpathSync(wt);
}
const done = (dir, id = "src1") => fs.writeFileSync(path.join(histDir(dir), `${id}.done.json`), JSON.stringify({ id, exit: 0, ended: ago(3000), waitedMs: 0, ranMs: 1000 }));

test("history: a real run records repo, prefix and envKey", () => {
  const dir = tmp();
  ranOnly(wrap(dir, execArgs(CODE)));
  const e = history(dir)[0];
  const want = ident();
  assert.ok(want.repo && want.envKey);
  assert.equal(e.repo, want.repo);
  assert.equal(e.prefix, "");
  assert.match(e.envKey, /^[0-9a-f]{64}$/);
  assert.equal(e.envKey, want.envKey);
});

test("reuse: a foreground start in a linked worktree is answered by a run in the main checkout", () => {
  const dir = tmp();
  ranOnly(wrap(dir, execArgs(CODE)));
  const first = history(dir)[0];
  const wt = linked();
  assert.equal(treeKey(wt), TREE);
  const r = wrap(dir, execArgs(CODE), undefined, wt);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`reused run ${first.id} \\(passed, same code, ended `));
  assert.doesNotMatch(r.stdout, /^ran$/m);
  const line = history(dir).at(-1);
  assert.equal(line.reusedFrom, first.id);
  assert.equal(line.cwd, wt);
  assert.equal(line.repo, first.repo);
});

test("reuse: a detached start in a linked worktree is answered by a recorded run with a done file", () => {
  const dir = tmp();
  seed(dir, [source()]);
  done(dir);
  const r = wrap(dir, execArgs(CODE), { FOREMAN_TEST_DETACH: "1" }, linked());
  reused(r);
  assert.match(r.stdout, /--wait src1/);
});

test("reuse miss: a clone of the repository (another git common dir)", () => {
  const dir = tmp();
  seed(dir, [source()]);
  const clone = path.join(tmp(), "clone");
  assert.equal(spawnSync("git", ["clone", "-q", repo, clone], { encoding: "utf8" }).status, 0);
  assert.equal(treeKey(clone), TREE);
  ranOnly(wrap(dir, execArgs(CODE), undefined, clone));
});

test("reuse miss: another prefix (a subfolder of the same checkout)", () => {
  const dir = tmp();
  seed(dir, [source()]);
  fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
  try {
    assert.equal(ident(path.join(repo, "sub")).prefix, "sub/");
    ranOnly(wrap(dir, execArgs(CODE), undefined, path.join(repo, "sub")));
  } finally {
    fs.rmSync(path.join(repo, "sub"), { recursive: true, force: true });
  }
});

test("reuse miss: a changed NODE_OPTIONS", () => {
  const dir = tmp();
  seed(dir, [source()]);
  ranOnly(wrap(dir, execArgs(CODE), { NODE_OPTIONS: "--no-warnings" }));
});

test("reuse: the same NODE_OPTIONS in source and start still hits", () => {
  const dir = tmp();
  seed(dir, [source(CODE, ident(repo, { NODE_OPTIONS: "--no-warnings" }))]);
  reused(wrap(dir, execArgs(CODE), { NODE_OPTIONS: "--no-warnings" }));
});

test("reuse miss: a changed or absent node_modules/.package-lock.json", () => {
  const dir = tmp();
  const nm = path.join(repo, "node_modules");
  const lock = path.join(nm, ".package-lock.json");
  fs.mkdirSync(nm, { recursive: true });
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "node_modules/\n"); // ignored, as in a real checkout: the tree key stays the same
  try {
    fs.writeFileSync(lock, '{"a":1}\n');
    seed(dir, [source()]);
    reused(wrap(dir, execArgs(CODE)));
    fs.writeFileSync(lock, '{"a":2}\n');
    ranOnly(wrap(dir, execArgs(CODE)));
    seed(dir, [source()]);
    fs.rmSync(lock);
    ranOnly(wrap(dir, execArgs(CODE)));
  } finally {
    fs.rmSync(nm, { recursive: true, force: true });
  }
});

test("reuse miss: an entry without envKey", () => {
  const dir = tmp();
  const { envKey, ...rest } = source();
  seed(dir, [rest]);
  ranOnly(wrap(dir, execArgs(CODE)));
});

test("reuse miss: an entry without repo", () => {
  const dir = tmp();
  const { repo: _repo, ...rest } = source();
  seed(dir, [rest]);
  ranOnly(wrap(dir, execArgs(CODE)));
});

// ---- tree key: what the suite can read must be in it (review fix, ledger item 8) ----

const { findReusable } = await import(pathToFileURL(SCRIPT).href);
const gitIn = (cwd, ...a) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...a], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
/** A repo `a` with tracked lib.js and sub/test.js, one commit. */
function keyRepo() {
  const top = path.join(tmp(), "a");
  fs.mkdirSync(path.join(top, "sub"), { recursive: true });
  gitIn(path.dirname(top), "init", "-q", "-b", "main", top);
  fs.writeFileSync(path.join(top, "lib.js"), "export const v = 1;\n");
  fs.writeFileSync(path.join(top, "sub", "test.js"), "import '../lib.js';\n");
  gitIn(top, "add", "-A");
  gitIn(top, "commit", "-q", "-m", "one");
  return top;
}
function keyLinked(top) {
  const wt = path.join(tmp(), "b");
  gitIn(top, "worktree", "add", "-q", "--detach", wt);
  return fs.realpathSync(wt);
}
function keyWithSubmodule() {
  const depSrc = path.join(tmp(), "dep-src");
  fs.mkdirSync(depSrc);
  gitIn(depSrc, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(depSrc, "dep.js"), "export const d = 1;\n");
  gitIn(depSrc, "add", "-A");
  gitIn(depSrc, "commit", "-q", "-m", "dep");
  const a = keyRepo();
  gitIn(a, "submodule", "add", "-q", depSrc, "dep");
  gitIn(a, "commit", "-q", "-m", "add dep");
  return a;
}
const KH = "c".repeat(64);
/** Whether a pass recorded with the keys of `src` is reused for a start in `cwd`. */
function reusesAcross(src, cwd) {
  const dir = tmp();
  const entry = { id: "k1", mode: "suite", kind: "exec", detached: false, command: "x", commandHash: KH, cwd: src, ...runIdentity(src), treeStart: treeKey(src), tree: treeKey(src), enqueued: ago(3000), acquired: ago(2000), ended: ago(1000), exit: 0 };
  fs.writeFileSync(path.join(dir, "history.jsonl"), `${JSON.stringify(entry)}\n`);
  return findReusable(dir, { commandHash: KH, ...runIdentity(cwd), mode: "suite", kind: "exec", tree: treeKey(cwd) })?.id === "k1";
}

test("tree key control: an unchanged checkout and an unchanged linked worktree reuse", () => {
  const a = keyRepo();
  assert.match(treeKey(a), /^[0-9a-f]{40}$/);
  assert.equal(treeKey(a), treeKey(a));
  assert.equal(reusesAcross(path.join(a, "sub"), path.join(a, "sub")), true);
  assert.equal(reusesAcross(a, keyLinked(a)), true);
});

test("tree key: an untracked file at the top counts when the cwd is a subfolder", () => {
  const a = keyRepo();
  const sub = path.join(a, "sub");
  const before = treeKey(sub);
  assert.ok(before);
  fs.writeFileSync(path.join(a, "helper.js"), "throw new Error('x');\n");
  assert.notEqual(treeKey(sub), before);
  const b = keyLinked(a);
  fs.writeFileSync(path.join(b, "conftest.py"), "raise SystemExit(1)\n");
  assert.equal(reusesAcross(path.join(a, "sub"), path.join(b, "sub")), false);
});

test("tree key: untracked content counts, not only size and mtime", () => {
  const a = keyRepo();
  const b = keyLinked(a);
  const when = new Date(Date.now() - 60_000);
  for (const [d, text] of [[a, "export const ok = 1;\n"], [b, "export const ok = 0;\n"]]) {
    fs.writeFileSync(path.join(d, "local.js"), text);
    fs.utimesSync(path.join(d, "local.js"), when, when);
  }
  assert.notEqual(treeKey(a), treeKey(b));
  assert.equal(reusesAcross(a, b), false);
});

test("tree key: a submodule that is not checked out differs from one that is", () => {
  const a = keyWithSubmodule();
  const b = keyLinked(a);
  assert.ok(!fs.existsSync(path.join(b, "dep", "dep.js")));
  assert.equal(reusesAcross(a, b), false);
});

test("tree key: a second edit inside an already dirty submodule changes the key", () => {
  const a = keyWithSubmodule();
  fs.writeFileSync(path.join(a, "dep", "dep.js"), "export const d = 2;\n");
  const first = treeKey(a);
  assert.ok(first);
  fs.writeFileSync(path.join(a, "dep", "dep.js"), "throw new Error('longer text');\n");
  assert.notEqual(treeKey(a), first);
});

test("tree key: an untracked file inside a submodule changes the key", () => {
  const a = keyWithSubmodule();
  const first = treeKey(a);
  assert.ok(first);
  fs.writeFileSync(path.join(a, "dep", "extra.js"), "1;\n");
  const second = treeKey(a);
  assert.notEqual(second, first);
  fs.writeFileSync(path.join(a, "dep", "extra.js"), "2;\n");
  assert.notEqual(treeKey(a), second);
});

test("tree key: a moved submodule commit changes the key", () => {
  const a = keyWithSubmodule();
  const first = treeKey(a);
  fs.writeFileSync(path.join(a, "dep", "dep.js"), "export const d = 5;\n");
  gitIn(path.join(a, "dep"), "commit", "-q", "-am", "next");
  assert.notEqual(treeKey(a), first);
});

test("tree key: an assume-unchanged or skip-worktree file gives an empty key", () => {
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    const a = keyRepo();
    const b = keyLinked(a);
    assert.ok(treeKey(b));
    gitIn(b, "update-index", flag, "lib.js");
    fs.writeFileSync(path.join(b, "lib.js"), "throw new Error('x');\n");
    assert.equal(treeKey(b), "", flag);
    assert.equal(reusesAcross(a, b), false, flag);
  }
});
