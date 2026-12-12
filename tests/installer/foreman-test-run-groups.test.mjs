// scripts/foreman_test_run.mjs: the test group facts of a full-suite run (changed paths from git, would-select groups, changes.jsonl) and the "files changed during the run" display.
import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "foreman_test_run.mjs");
const R = await import(pathToFileURL(SCRIPT).href);

const dirs = [];
function tmp() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-test-groups-run-")));
  dirs.push(d);
  return d;
}
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const NL_NAME = process.platform !== "win32";
const GIT_ID = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];
/** A work checkout on branch `feat` (two commits ahead of main); `remote`: it has an `origin` whose default branch is main. */
function mkRepo({ remote = true, map } = {}) {
  const root = tmp();
  const work = path.join(root, "work");
  const git = (...a) => spawnSync("git", [...GIT_ID, ...a], { cwd: work, encoding: "utf8" });
  if (remote) {
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", path.join(root, "origin.git")]);
    spawnSync("git", ["clone", "-q", path.join(root, "origin.git"), work], { encoding: "utf8" });
    git("checkout", "-q", "-B", "main");
  } else {
    fs.mkdirSync(work);
    git("init", "-q", "-b", "main");
  }
  git("config", "core.longpaths", "true"); // the 360-character path of the cap test needs it on Windows
  fs.writeFileSync(path.join(work, "a.txt"), "a\n");
  fs.writeFileSync(path.join(work, ".gitignore"), "ignored.txt\n");
  git("add", "a.txt", ".gitignore");
  git("commit", "-q", "-m", "init");
  if (remote) {
    git("push", "-q", "-u", "origin", "main");
    git("remote", "set-head", "origin", "main");
  }
  git("checkout", "-q", "-b", "feat");
  if (map !== undefined) {
    fs.mkdirSync(path.join(work, ".agents"));
    fs.writeFileSync(path.join(work, ".agents", "foreman-test-groups.json"), typeof map === "string" ? map : JSON.stringify(map));
  }
  return { root, work, git };
}

function env(lockDir, extra) {
  const e = { ...process.env, FOREMAN_TEST_LOCK_DIR: lockDir, FOREMAN_TEST_REUSE: "0", ...extra };
  for (const k of ["CI", "NODE_TEST_CONTEXT", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_TIMEOUT", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_RUN_ID", "FOREMAN_TEST_DETACHED", "FOREMAN_TEST_BASE_BRANCH"]) if (!(k in (extra ?? {}))) delete e[k];
  return e;
}
const wrap = (lockDir, cwd, args, extra) => spawnSync(process.execPath, [SCRIPT, ...args], { env: env(lockDir, extra), encoding: "utf8", cwd });
const execArgs = (code, pre = []) => [...pre, "--exec", "--", process.execPath, "-e", code];
const hist = (lockDir) => path.join(lockDir, "test-history");
const rows = (lockDir, file) => (fs.existsSync(path.join(hist(lockDir), file)) ? fs.readFileSync(path.join(hist(lockDir), file), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const history = (lockDir) => rows(lockDir, "history.jsonl");
const CODE = 'console.log("ran")';

test("changed paths: committed, working-tree and untracked files at the top level, from a subdirectory, with diff.relative set; ignored files stay out", () => {
  const { work, git } = mkRepo();
  fs.mkdirSync(path.join(work, "sub"));
  fs.writeFileSync(path.join(work, "sub", "s.txt"), "s\n");
  git("add", "sub/s.txt");
  git("mv", "a.txt", "moved.txt");
  git("commit", "-q", "-m", "work");
  fs.writeFileSync(path.join(work, "sub", "s.txt"), "changed\n");
  fs.writeFileSync(path.join(work, "top level.txt"), "t\n");
  if (NL_NAME) fs.writeFileSync(path.join(work, "new\nline.txt"), "n\n"); // Windows cannot have a newline in a file name
  fs.writeFileSync(path.join(work, "ignored.txt"), "i\n");
  git("config", "diff.relative", "true");
  const lock = tmp();
  const r = wrap(lock, path.join(work, "sub"), execArgs(CODE));
  assert.equal(r.status, 0, r.stderr);
  const [h] = history(lock);
  assert.equal(h.mode, "suite");
  assert.equal(h.head, git("rev-parse", "HEAD").stdout.trim());
  assert.equal(h.dirty, true);
  assert.equal(h.base, "origin/main");
  assert.match(h.mergeBase, /^[0-9a-f]{40}$/);
  assert.equal(h.changedTotal, NL_NAME ? 5 : 4);
  assert.deepEqual(h.wouldSelect, []);
  const [c] = rows(lock, "changes.jsonl");
  assert.equal(c.id, h.id);
  assert.equal(c.head, h.head);
  assert.deepEqual([...c.changedPaths].sort(), c.changedPaths);
  for (const p of ["a.txt", "moved.txt", ...(NL_NAME ? ["new\nline.txt"] : []), "sub/s.txt", "top level.txt"]) assert.ok(c.changedPaths.includes(p), p);
  assert.ok(!c.changedPaths.includes("ignored.txt"));
});

test("a clean branch is not dirty; no remote and no setting: only the working-tree part, mergeBase null", () => {
  const { work, git } = mkRepo({ remote: false });
  fs.writeFileSync(path.join(work, "f.txt"), "f\n");
  git("add", "f.txt");
  git("commit", "-q", "-m", "f");
  const lock = tmp();
  assert.equal(wrap(lock, work, execArgs(CODE)).status, 0);
  let [h] = history(lock);
  assert.equal(h.mergeBase, null);
  assert.equal(h.base, null);
  assert.equal(h.dirty, false);
  assert.equal(h.changedTotal, 0);
  fs.writeFileSync(path.join(work, "u.txt"), "u\n");
  assert.equal(wrap(lock, work, execArgs(CODE)).status, 0);
  h = history(lock)[1];
  assert.equal(h.dirty, true);
  assert.equal(h.changedTotal, 1);
  assert.deepEqual(rows(lock, "changes.jsonl")[1].changedPaths, ["u.txt"]);
});

test("FOREMAN_TEST_BASE_BRANCH names the base and the started command never sees it", () => {
  const { work, git } = mkRepo({ remote: false });
  git("branch", "develop");
  fs.writeFileSync(path.join(work, "f.txt"), "f\n");
  git("add", "f.txt");
  git("commit", "-q", "-m", "f");
  const lock = tmp();
  const r = wrap(lock, work, execArgs('console.log("BB=" + process.env.FOREMAN_TEST_BASE_BRANCH)'), { FOREMAN_TEST_BASE_BRANCH: "develop" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^BB=undefined$/m);
  const [h] = history(lock);
  assert.equal(h.base, "develop");
  assert.deepEqual(rows(lock, "changes.jsonl")[0].changedPaths, ["f.txt"]);
});

test("a git that hangs gives changedError inside the budget and the run is not affected", { skip: process.platform === "win32" }, () => {
  const { work } = mkRepo();
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const bin = tmp();
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in *"diff --name-only"*) exec sleep 60;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const lock = tmp();
  const t = Date.now();
  const r = wrap(lock, work, execArgs(CODE), { PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Date.now() - t < 40_000, "ended near the 10 s budget, not at the 60 s sleep");
  const [h] = history(lock);
  assert.equal(h.exit, 0);
  assert.match(h.changedError, /timed out/);
  assert.equal(h.changedTotal, undefined);
  assert.equal(rows(lock, "changes.jsonl")[0].changedPaths, null);
});

test("outside a git checkout: changedError, no other change", () => {
  const dir = tmp();
  const lock = tmp();
  const r = wrap(lock, dir, execArgs(CODE));
  assert.equal(r.status, 0, r.stderr);
  const [h] = history(lock);
  assert.equal(h.changedError, "not a git checkout");
  assert.equal(h.exit, 0);
  assert.deepEqual(rows(lock, "changes.jsonl"), []);
});

const MAP = { version: 1, groups: [{ name: "unit", command: "placeholder", inputs: ["src/**"] }, { name: "docs", command: "npm run docs", inputs: ["docs"] }], selectAll: ["package.json"] };

test("with a map: wouldSelect, selectAllReason and the group of the command; the map itself selects every group", () => {
  const { work, git } = mkRepo({ map: MAP });
  fs.mkdirSync(path.join(work, "src"));
  fs.writeFileSync(path.join(work, "src", "x.ts"), "x\n");
  git("add", ".");
  git("commit", "-q", "-m", "src");
  const lock = tmp();
  // the command line the runner builds is the argv joined with single spaces: node -e <code>
  const line = `${process.execPath} -e ${CODE}`;
  const withGroup = { ...MAP, groups: [{ ...MAP.groups[0], command: line }, MAP.groups[1]] };
  fs.writeFileSync(path.join(work, ".agents", "foreman-test-groups.json"), JSON.stringify(withGroup));
  git("add", ".");
  git("commit", "-q", "-m", "map");
  let r = wrap(lock, work, execArgs(CODE));
  assert.equal(r.status, 0, r.stderr);
  let h = history(lock)[0];
  assert.equal(h.group, "unit");
  assert.deepEqual(h.wouldSelect, ["docs", "unit"], "the map file is a changed path: every group");
  assert.equal(h.selectAllReason, "map");
  assert.equal(h.mapError, undefined);
  // put the map file on the base: only src/ differs
  git("checkout", "-q", "main");
  git("checkout", "-q", "feat", "--", ".agents");
  git("commit", "-q", "-m", "map on main");
  git("push", "-q", "origin", "main");
  git("checkout", "-q", "feat");
  git("merge", "-q", "--no-edit", "main");
  r = wrap(lock, work, execArgs(CODE));
  h = history(lock)[1];
  assert.deepEqual(h.wouldSelect, ["unit"]);
  assert.equal(h.selectAllReason, undefined);
  const row = rows(lock, "changes.jsonl")[1];
  assert.deepEqual(row.selectAllBy, []);
  assert.ok(row.changedPaths.includes("src/x.ts"));
});

test("a malformed map: one stderr line, the record carries mapError, the run goes on as without a map", () => {
  const { work } = mkRepo({ map: "{nope" });
  const lock = tmp();
  const r = wrap(lock, work, execArgs(CODE));
  assert.equal(r.status, 0, r.stderr);
  const warn = r.stderr.split("\n").filter((l) => l.includes("test group map .agents/foreman-test-groups.json ignored:"));
  assert.equal(warn.length, 1);
  const [h] = history(lock);
  assert.match(h.mapError, /invalid JSON/);
  assert.deepEqual(h.wouldSelect, []);
  assert.equal(h.group, undefined);
  assert.ok(h.changedTotal >= 1);
});

test("a map at the old .pi path is not read", () => {
  const { work } = mkRepo();
  fs.mkdirSync(path.join(work, ".pi"));
  fs.writeFileSync(path.join(work, ".pi", "foreman-test-groups.json"), JSON.stringify(MAP));
  const lock = tmp();
  const r = wrap(lock, work, execArgs(CODE));
  assert.equal(r.status, 0, r.stderr);
  const [h] = history(lock);
  assert.deepEqual(h.wouldSelect, []);
  assert.equal(h.group, undefined);
  assert.equal(h.mapError, undefined);
});

test("the records of a suite run only: no fields on a targeted or light run, no changes row, none on a reuse line", () => {
  const { work } = mkRepo();
  const lock = tmp();
  assert.equal(wrap(lock, work, execArgs(CODE, ["--targeted"])).status, 0);
  assert.equal(wrap(lock, work, execArgs(CODE, ["--light"])).status, 0);
  for (const h of history(lock)) {
    assert.notEqual(h.mode, "suite");
    for (const k of ["head", "dirty", "base", "mergeBase", "changedTotal", "wouldSelect", "group", "changedError"]) assert.equal(h[k], undefined, k);
  }
  assert.deepEqual(rows(lock, "changes.jsonl"), []);
  // suite, then a reuse hit: the hit is a history line without the fields and has no changes row
  const first = wrap(lock, work, execArgs(CODE), { FOREMAN_TEST_REUSE: "1" });
  assert.equal(first.status, 0, first.stderr);
  const second = wrap(lock, work, execArgs(CODE), { FOREMAN_TEST_REUSE: "1" });
  assert.match(second.stdout, /reused run /);
  const lines = history(lock).filter((h) => h.mode === "suite");
  assert.equal(lines.length, 2);
  assert.equal(lines[1].reusedFrom, lines[0].id);
  for (const k of ["head", "changedTotal", "wouldSelect", "changedError"]) assert.equal(lines[1][k], undefined, k);
  assert.equal(rows(lock, "changes.jsonl").length, 1);
});

test("the cap: 100 paths kept, the total beside them; a long path is cut", () => {
  const { work } = mkRepo();
  fs.mkdirSync(path.join(work, "many"));
  for (let i = 0; i < 130; i++) fs.writeFileSync(path.join(work, "many", `f${String(i).padStart(3, "0")}.txt`), "x\n");
  const long = `${"d".repeat(120)}/${"e".repeat(120)}/${"f".repeat(120)}`;
  fs.mkdirSync(path.join(work, path.dirname(long)), { recursive: true });
  fs.writeFileSync(path.join(work, long), "x\n");
  const lock = tmp();
  assert.equal(wrap(lock, work, execArgs(CODE)).status, 0);
  const [h] = history(lock);
  const [c] = rows(lock, "changes.jsonl");
  assert.equal(h.changedTotal, 131);
  assert.equal(c.changedTotal, 131);
  assert.equal(c.changedPaths.length, 100);
  assert.ok(c.changedPaths.every((p) => p.length <= 301));
  assert.equal(c.changedPaths[0].length, 301, "dddd… sorts first and is cut to 300 characters plus …");
  assert.ok(c.changedPaths[0].endsWith("…"));
});

test("changes.jsonl rotates at 4 MB and keeps two archives", () => {
  const { work } = mkRepo();
  const lock = tmp();
  fs.mkdirSync(hist(lock), { recursive: true });
  fs.writeFileSync(path.join(hist(lock), "changes.jsonl"), `${JSON.stringify({ id: "old", pad: "x".repeat(4 * 1024 * 1024 + 10) })}\n`);
  assert.equal(wrap(lock, work, execArgs(CODE)).status, 0);
  const names = fs.readdirSync(hist(lock));
  assert.ok(names.some((n) => /^changes-[a-z0-9]+-\d+\.jsonl$/.test(n)), names.join());
  assert.equal(rows(lock, "changes.jsonl").length, 1);
});

test("none of the new fields enters the reuse key: two entries that differ only in them are both hits", () => {
  const base = { id: "src1", mode: "suite", kind: "exec", commandHash: "h", repo: "/r", prefix: "", envKey: "e".repeat(64), treeStart: "t".repeat(40), tree: "t".repeat(40), exit: 0, ended: new Date().toISOString() };
  const a = { ...base };
  const b = { ...base, id: "src2", head: "x", dirty: true, base: "origin/main", mergeBase: "y", changedTotal: 3, wouldSelect: ["u"], selectAllReason: "map", group: "u", mapError: "m", changedError: "c" };
  for (const e of [a, b]) {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "history.jsonl"), `${JSON.stringify(e)}\n`);
    const hit = R.findReusable(dir, { commandHash: "h", mode: "suite", kind: "exec", repo: "/r", prefix: "", envKey: "e".repeat(64), tree: "t".repeat(40) });
    assert.equal(hit?.id, e.id);
  }
});

test("appendHistory keeps its signature: dir, entry, {maxBytes, keep}", () => {
  const dir = tmp();
  for (let i = 0; i < 6; i++) R.appendHistory(dir, { i, ended: new Date().toISOString(), pad: "x".repeat(100) }, { maxBytes: 300, keep: 1 });
  const names = fs.readdirSync(dir);
  assert.equal(names.filter((n) => /^history-/.test(n)).length, 1);
  assert.ok(names.includes("history.jsonl"));
});

// ------------------------------------------------------------------ files changed during the run

const TOUCH = 'require("fs").writeFileSync("changing.txt", String(Date.now()) + "\\n"); console.log("touched")';

test("files changed during the run: stderr line before the done file, done.json and history flag, the next run is not reused", () => {
  const { work } = mkRepo();
  const lock = tmp();
  const r = wrap(lock, work, execArgs(TOUCH));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /foreman_test_run: files changed during the run; this result is not reused/);
  const [h] = history(lock);
  assert.equal(h.changedDuringRun, true);
  const done = JSON.parse(fs.readFileSync(path.join(hist(lock), `${h.id}.done.json`), "utf8"));
  assert.equal(done.changedDuringRun, true);
  // reuse unchanged: the run's tree key differs from its start key, so a later run does not reuse it
  const again = wrap(lock, work, execArgs(TOUCH), { FOREMAN_TEST_REUSE: "1" });
  assert.doesNotMatch(again.stdout, /reused run/);
});

test("no flag for a run that changed nothing, and none when a key is empty (outside a checkout)", () => {
  const { work } = mkRepo();
  const lock = tmp();
  const r = wrap(lock, work, execArgs(CODE));
  assert.doesNotMatch(r.stderr, /files changed during the run/);
  assert.equal(history(lock)[0].changedDuringRun, undefined);
  const plain = tmp();
  const lock2 = tmp();
  const r2 = wrap(lock2, plain, execArgs('require("fs").writeFileSync("x.txt", "1")'));
  assert.equal(r2.status, 0, r2.stderr);
  assert.doesNotMatch(r2.stderr, /files changed during the run/);
  assert.equal(history(lock2)[0].changedDuringRun, undefined);
  const done = JSON.parse(fs.readFileSync(path.join(hist(lock2), `${history(lock2)[0].id}.done.json`), "utf8"));
  assert.equal(done.changedDuringRun, undefined);
});

test("--wait names the change after the result, --history counts it", () => {
  const { work } = mkRepo();
  const lock = tmp();
  const start = wrap(lock, work, execArgs(TOUCH, ["--detach"]));
  assert.equal(start.status, 0, start.stderr);
  const id = /run (\S+) detached|detached.*?run (\S+)/.exec(start.stdout)?.slice(1).find(Boolean) ?? /--wait (\S+)/.exec(start.stdout)?.[1];
  assert.ok(id, start.stdout);
  const w = wrap(lock, work, ["--wait", id, "--max", "60"]);
  assert.equal(w.status, 0, w.stdout + w.stderr);
  assert.match(w.stdout, /run \S+ done, exit 0, waited \d+(\.\d+)? min, ran \d+ s, files changed during the run \(not reused\)/);
  const hl = wrap(lock, work, ["--history"]);
  assert.match(hl.stdout, /suite exec: runs 1;.*; changed during run 1/);
  assert.match(R.historyLines([{ mode: "suite", kind: "exec", enqueued: new Date().toISOString(), acquired: new Date().toISOString(), ended: new Date().toISOString(), exit: 0 }])[0], /run median \S+ s, p90 \S+ s$/);
});
