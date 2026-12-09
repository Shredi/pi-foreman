// scripts/foreman_test_run.mjs: the setup key of a run (started program, toolchain settings, install record, config files above the checkout)
// and the ignored-entry report on a reuse from another working copy.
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
const mod = await import(pathToFileURL(SCRIPT).href);
const WIN = process.platform === "win32";

const dirs = [];
function tmp() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-test-setup-")));
  dirs.push(d);
  return d;
}
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const gitIn = (cwd, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" });

/** A committed checkout `<parent>/a` with `files` ({path: content}); `exec` names the files that get the executable bit. */
function mkRepo(files, { parent = tmp(), exec = [] } = {}) {
  const a = path.join(parent, "a");
  fs.mkdirSync(a, { recursive: true });
  assert.equal(gitIn(a, "init", "-q").status, 0);
  // Windows git defaults to autocrlf: a linked worktree would check tracked files out with CRLF while these LF files stay as written, and a config file would hash differently.
  assert.equal(gitIn(a, "config", "core.autocrlf", "false").status, 0);
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(a, f)), { recursive: true });
    fs.writeFileSync(path.join(a, f), text);
  }
  for (const f of exec) fs.chmodSync(path.join(a, f), 0o755);
  assert.equal(gitIn(a, "add", "-A").status, 0);
  assert.equal(gitIn(a, "commit", "-q", "-m", "init").status, 0);
  return fs.realpathSync(a);
}
/** A linked worktree of `a` at the same commit, in `<parent>/wt`. */
function linked(a, parent = tmp()) {
  const wt = path.join(parent, "wt");
  const r = gitIn(a, "worktree", "add", "-q", "--detach", wt);
  assert.equal(r.status, 0, r.stderr);
  return fs.realpathSync(wt);
}
const put = (root, rel, text = "x\n") => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

/** A program file that runs like Node: a hard link of this Node, else a copy (always a copy with `copy` or `older`: a test that changes its mtime must not touch the shared hard-linked file). */
function fake(file, { older, copy } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (older || copy) {
    fs.copyFileSync(process.execPath, file);
    if (older) fs.utimesSync(file, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
    return file;
  }
  try {
    fs.linkSync(process.execPath, file);
  } catch {
    fs.copyFileSync(process.execPath, file);
  }
  return file;
}
const exeName = (n) => (WIN ? `${n}.exe` : n);

const hist = (dir) => path.join(dir, "test-history");
const history = (dir) => fs.readFileSync(path.join(hist(dir), "history.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
function env(dir, extra = {}) {
  const e = { ...process.env, FOREMAN_TEST_LOCK_DIR: dir, FOREMAN_TEST_REUSE: "1", ...extra };
  for (const k of ["CI", "NODE_TEST_CONTEXT", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_TIMEOUT", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_RUN_ID", "FOREMAN_TEST_DETACHED", "FOREMAN_TEST_IGNORED", "FOREMAN_TEST_IDENTITY"]) if (!(k in extra)) delete e[k];
  for (const [k, v] of Object.entries(extra)) if (v === null) delete e[k];
  return e;
}
const wrap = (dir, cwd, args, extra) => spawnSync(process.execPath, [SCRIPT, ...args], { env: env(dir, extra), encoding: "utf8", cwd });
const CODE = 'console.log("ran")';
const exec = (...argv) => ["--exec", "--", ...argv];
const node = (code = CODE) => exec(process.execPath, "-e", code);
const withPath = (...bins) => ({ PATH: [...bins, process.env.PATH].join(path.delimiter) });

const ran = (r) => {
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ran$/m);
  assert.doesNotMatch(r.stdout, /reused run/);
};
const reused = (r) => {
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /foreman_test_run: reused run \S+ \(passed, same code, ended \d{4}-/);
  assert.doesNotMatch(r.stdout, /^ran$/m);
};
const fromLine = (r) => r.stdout.split("\n").find((l) => l.startsWith("from "));

// ---- Rust- and Java-shaped repositories ----

test("reuse: a Rust-shaped repository reuses a pass across working copies and the reuse line names the source and the ignored entries", () => {
  const dir = tmp();
  const bin = path.join(tmp(), "bin");
  fake(path.join(bin, exeName("cargo")));
  const a = mkRepo({ "Cargo.lock": "# lock\n", "rust-toolchain.toml": '[toolchain]\nchannel = "1.80"\n', ".gitignore": "target/\n" });
  const b = linked(a);
  put(a, "target/debug/x");
  put(b, "target/debug/x");
  const run = (cwd) => wrap(dir, cwd, exec("cargo", "-e", CODE), withPath(bin));
  ran(run(a));
  assert.deepEqual(history(dir)[0].ignored, ["target/"]);
  const r = run(b);
  reused(r);
  assert.equal(fromLine(r), `from ${a}; ignored only there: none; only here: none; in both: target/`);
  const line = history(dir).at(-1);
  assert.deepEqual([line.from, line.onlyThere, line.onlyHere, line.inBoth, line.ignored], [a, [], [], ["target/"], ["target/"]]);
});

test("reuse: a Java-shaped repository reuses a pass of its tracked ./gradlew across working copies, also after a changed mtime", { skip: WIN && "an extensionless script does not run on win32" }, () => {
  const dir = tmp();
  const a = mkRepo({ gradlew: `#!/bin/sh\necho ran\n`, "gradle/wrapper/gradle-wrapper.properties": "distributionUrl=x\n" }, { exec: ["gradlew"] });
  const b = linked(a);
  ran(wrap(dir, a, exec("./gradlew")));
  fs.utimesSync(path.join(b, "gradlew"), new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
  reused(wrap(dir, b, exec("./gradlew")));
});

// ---- toolchain settings in the environment ----

test("reuse miss: a changed JAVA_HOME, RUSTUP_TOOLCHAIN, GRADLE_OPTS or RUSTC_WRAPPER", () => {
  const a = mkRepo({ "a.txt": "a\n" });
  for (const name of ["JAVA_HOME", "RUSTUP_TOOLCHAIN", "GRADLE_OPTS", "RUSTC_WRAPPER"]) {
    const dir = tmp();
    ran(wrap(dir, a, node(), { [name]: "one" }));
    reused(wrap(dir, a, node(), { [name]: "one" }));
    ran(wrap(dir, a, node(), { [name]: "two" }));
  }
});

test("setup key: session variables and shell names do not change it, toolchain names do", () => {
  const a = mkRepo({ "a.txt": "a\n" });
  const base = { PATH: process.env.PATH };
  const key = (extra) => mod.runIdentity(a, { ...base, ...extra }).envKey;
  const plain = key({});
  assert.match(plain, /^[0-9a-f]{64}$/);
  for (const extra of [{ HERDR_APP_HOME: "x" }, { PI_FOREMAN_STATE_DIR: "x" }, { TERM_PROGRAM_VERSION: "1" }, { CONDA_SHLVL: "2" }, { TERM_PROGRAM_VERSION: "3", CONDA_SHLVL: "4" }]) assert.equal(key(extra), plain, JSON.stringify(extra));
  for (const extra of [{ JAVA_HOME: "x" }, { RUSTUP_TOOLCHAIN: "x" }, { GRADLE_OPTS: "x" }, { RUSTC_WRAPPER: "x" }, { GOFLAGS: "x" }, { PYENV_VERSION: "x" }, { MAVEN_OPTS: "x" }]) assert.notEqual(key(extra), plain, JSON.stringify(extra));
  assert.notEqual(key({ JAVA_HOME: "x" }), key({ JAVA_HOME: "y" }));
});

// ---- toolchain config files above the checkout ----

test("reuse miss: a .tool-versions above only the second working copy; the same file above both still hits", () => {
  const dir = tmp();
  const a = mkRepo({ "a.txt": "a\n" });
  const parent = tmp();
  const b = linked(a, parent);
  ran(wrap(dir, a, node()));
  put(parent, ".tool-versions", "nodejs 22\n");
  ran(wrap(dir, b, node()));
  const common = tmp();
  const a2 = mkRepo({ "a.txt": "a\n" }, { parent: path.join(common, "p") });
  const b2 = linked(a2, path.join(common, "q"));
  put(common, ".tool-versions", "nodejs 22\n");
  const dir2 = tmp();
  ran(wrap(dir2, a2, node()));
  reused(wrap(dir2, b2, node()));
});

test("reuse miss: an ignored go.work at the top that differs between the working copies", () => {
  const dir = tmp();
  const a = mkRepo({ ".gitignore": "go.work\n", "a.txt": "a\n" });
  const b = linked(a);
  put(a, "go.work", "go 1.22\n");
  put(b, "go.work", "go 1.23\n");
  ran(wrap(dir, a, node()));
  ran(wrap(dir, b, node()));
  put(b, "go.work", "go 1.22\n");
  reused(wrap(dir, b, node()));
});

// ---- the ignored-entry report ----

test("ignored report: an ignored .venv only in the first working copy is listed under only there, one in both under in both", () => {
  const dir = tmp();
  const a = mkRepo({ "pyproject.toml": "[project]\nname='x'\n", ".gitignore": ".venv/\n" });
  const b = linked(a);
  put(a, ".venv/pyvenv.cfg");
  ran(wrap(dir, a, node()));
  const r = wrap(dir, b, node());
  reused(r);
  assert.equal(fromLine(r), `from ${a}; ignored only there: .venv/; only here: none; in both: none`);
  put(b, ".venv/pyvenv.cfg");
  const r2 = wrap(dir, b, node());
  reused(r2);
  assert.equal(fromLine(r2), `from ${a}; ignored only there: none; only here: none; in both: .venv/`);
});

test("ignored report: more than 10 names in one part are capped with +N more", () => {
  const dir = tmp();
  const a = mkRepo({ ".gitignore": "d*/\n", "a.txt": "a\n" });
  const b = linked(a);
  for (let i = 10; i < 22; i++) put(a, `d${i}/f`);
  ran(wrap(dir, a, node()));
  const r = wrap(dir, b, node());
  reused(r);
  const names = Array.from({ length: 10 }, (_, i) => `d${i + 10}/`).join(", ");
  assert.equal(fromLine(r), `from ${a}; ignored only there: ${names}, +2 more; only here: none; in both: none`);
});

test("ignored report: the stored list is capped at 50 paths plus +N more", () => {
  const a = mkRepo({ ".gitignore": "d*/\n", "a.txt": "a\n" });
  for (let i = 100; i < 160; i++) put(a, `d${i}/f`);
  const l = mod.ignoredEntries(a);
  assert.equal(l.length, 51);
  assert.equal(l[0], "d100/");
  assert.equal(l[49], "d149/");
  assert.equal(l[50], "+10 more");
});

test("ignored report: same-folder reuse prints no second line and the history line has no from", () => {
  const dir = tmp();
  const a = mkRepo({ ".gitignore": "target/\n", "a.txt": "a\n" });
  put(a, "target/x");
  ran(wrap(dir, a, node()));
  const r = wrap(dir, a, node());
  reused(r);
  assert.equal(fromLine(r), undefined);
  assert.equal("from" in history(dir).at(-1), false);
});

test("ignored report: a source whose listing failed (null) prints unknown", () => {
  const dir = tmp();
  const a = mkRepo({ "a.txt": "a\n" });
  const b = linked(a);
  ran(wrap(dir, a, node()));
  const file = path.join(hist(dir), "history.jsonl");
  const lines = history(dir).map((l) => ({ ...l, ignored: null }));
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  const r = wrap(dir, b, node());
  reused(r);
  assert.equal(fromLine(r), `from ${a}; ignored only there: unknown; only here: unknown; in both: unknown`);
  assert.deepEqual([history(dir).at(-1).onlyThere, history(dir).at(-1).inBoth], [null, null]);
});

test("ignored report: node_modules shows its install record; no record shows (no record); a nested ignored path stays as printed", () => {
  const a = mkRepo({ ".gitignore": "node_modules\n__pycache__/\n", "sub/m.py": "x = 1\n" });
  put(a, "node_modules/.package-lock.json", "{}\n");
  put(a, "sub/__pycache__/m.pyc");
  assert.deepEqual(mod.ignoredEntries(a), ["node_modules/ (record: .package-lock.json)", "sub/__pycache__/"]);
  fs.rmSync(path.join(a, "node_modules", ".package-lock.json"));
  put(a, "node_modules/x/y");
  assert.deepEqual(mod.ignoredEntries(a), ["node_modules/ (no record)", "sub/__pycache__/"]);
});

test("ignored report: a symlinked node_modules gets the record label too", (t) => {
  const a = mkRepo({ ".gitignore": "node_modules\n", "a.txt": "a\n" });
  const target = path.join(tmp(), "nm");
  put(target, ".package-lock.json", "{}\n");
  try {
    fs.symlinkSync(target, path.join(a, "node_modules"), "junction");
  } catch {
    t.skip("a symlink cannot be created here");
    return;
  }
  // git prints a symlink without a slash, a Windows junction as a folder with one
  assert.deepEqual(mod.ignoredEntries(a), [WIN ? "node_modules/ (record: .package-lock.json)" : "node_modules (record: .package-lock.json)"]);
});

test("reuse: node_modules with .package-lock.json reuses across working copies and is shown with its record; another record misses", () => {
  const dir = tmp();
  const a = mkRepo({ ".gitignore": "node_modules/\n", "a.txt": "a\n" });
  const b = linked(a);
  put(a, "node_modules/.package-lock.json", '{"a":1}\n');
  put(b, "node_modules/.package-lock.json", '{"a":1}\n');
  ran(wrap(dir, a, node()));
  const r = wrap(dir, b, node());
  reused(r);
  assert.match(fromLine(r), /in both: node_modules\/ \(record: \.package-lock\.json\)$/);
  put(b, "node_modules/.package-lock.json", '{"a":2}\n');
  ran(wrap(dir, b, node()));
});

test("reuse: a record file of pnpm or yarn that differs between the working copies misses, an equal one hits", () => {
  for (const name of [".pnpm/lock.yaml", ".yarn-state.yml", ".yarn-integrity"]) {
    const dir = tmp();
    const a = mkRepo({ ".gitignore": "node_modules/\n", "a.txt": "a\n" });
    const b = linked(a);
    put(a, `node_modules/${name}`, "one\n");
    put(b, `node_modules/${name}`, "two\n");
    ran(wrap(dir, a, node()));
    ran(wrap(dir, b, node()));
    put(b, `node_modules/${name}`, "one\n");
    const r = wrap(dir, b, node());
    reused(r);
    assert.match(fromLine(r), new RegExp(`in both: node_modules/ \\(record: ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)$`), name);
  }
});

test("reuse: a tool under node_modules/.bin reuses across working copies (no mtime), also from a subfolder", () => {
  const dir = tmp();
  const a = mkRepo({ ".gitignore": "node_modules/\n", "sub/f.txt": "f\n" });
  const b = linked(a);
  for (const root of [a, b]) {
    put(root, "node_modules/.package-lock.json", "{}\n");
    fake(path.join(root, "node_modules", ".bin", exeName("tool")), { copy: true });
  }
  fs.utimesSync(path.join(b, "node_modules", ".bin", exeName("tool")), new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
  const argv = exec(`../node_modules/.bin/${exeName("tool")}`, "-e", CODE);
  ran(wrap(dir, path.join(a, "sub"), argv));
  const r = wrap(dir, path.join(b, "sub"), argv);
  reused(r);
  assert.equal(history(dir)[0].prefix, "sub/");
});

// ---- started program ----

test("reuse miss: another executable of one name in two PATH folders", () => {
  const dir = tmp();
  const a = mkRepo({ "a.txt": "a\n" });
  const bin1 = path.join(tmp(), "bin");
  const bin2 = path.join(tmp(), "bin");
  fake(path.join(bin1, exeName("cargo")));
  fake(path.join(bin2, exeName("cargo")), { older: true });
  ran(wrap(dir, a, exec("cargo", "-e", CODE), withPath(bin1)));
  reused(wrap(dir, a, exec("cargo", "-e", CODE), withPath(bin1)));
  ran(wrap(dir, a, exec("cargo", "-e", CODE), withPath(bin2)));
});

test("setup key: an unresolvable first word gives an empty envKey that never reuses", () => {
  const a = mkRepo({ "a.txt": "a\n" });
  assert.equal(mod.runIdentity(a, { PATH: process.env.PATH }, "no-such-program-xyz").envKey, "");
  const dir = tmp();
  const r = wrap(dir, a, exec("no-such-program-xyz"));
  assert.notEqual(r.status, 0);
  assert.equal(history(dir)[0].envKey, "");
});

// ---- a setup that changes during the run, detached hand-off ----

test("reuse miss: a setup change during the run (the install record rewritten) stores an empty envKey", () => {
  const dir = tmp();
  const a = mkRepo({ ".gitignore": "node_modules/\n", "a.txt": "a\n" });
  const b = linked(a);
  for (const root of [a, b]) put(root, "node_modules/.package-lock.json", "{}\n");
  const code = `require("fs").writeFileSync("node_modules/.package-lock.json", String(Date.now())); console.log("ran")`;
  ran(wrap(dir, a, node(code)));
  assert.equal(history(dir)[0].envKey, "");
  ran(wrap(dir, a, node(code)));
  ran(wrap(dir, b, node(code)));
});

const waitDone = (dir, id, cwd) => {
  const w = wrap(dir, cwd, ["--wait", id, "--max", "90"]);
  assert.match(w.stdout, new RegExp(`run ${id} done, exit 0`), w.stdout + w.stderr);
  return w;
};

test("detached: the pass records the ignored list and the setup taken at enqueue, hands neither to a nested run, and is reused in another working copy", () => {
  const dir = tmp();
  const a = mkRepo({ ".gitignore": "target/\nlate/\n", "a.txt": "a\n" });
  const b = linked(a);
  put(a, "target/x");
  const code = `const fs = require("fs"); fs.mkdirSync("late"); console.log("ran"); console.log("HAND " + (process.env.FOREMAN_TEST_IGNORED ?? "unset") + " " + (process.env.FOREMAN_TEST_IDENTITY ?? "unset"))`;
  const extra = {};
  const start = wrap(dir, a, node(code), { ...extra, FOREMAN_TEST_DETACH: "1" });
  assert.equal(start.status, 0, start.stderr);
  const id = /run ([a-z0-9-]+) detached/.exec(start.stdout)[1];
  const w = waitDone(dir, id, a);
  assert.match(w.stdout, /^HAND unset unset$/m);
  const line = history(dir).find((l) => l.id === id);
  assert.deepEqual(line.ignored, ["target/"]);
  assert.match(line.envKey, /^[0-9a-f]{64}$/);
  assert.equal(line.envKey, mod.runIdentity(a, env(dir, extra), process.execPath).envKey);
  const r = wrap(dir, b, node(code));
  reused(r);
  assert.match(fromLine(r), /^from .*; ignored only there: (late\/, )?target\/; only here: none; in both: none$/);
});

test("detached: a child reads FOREMAN_TEST_IGNORED and FOREMAN_TEST_IDENTITY only with FOREMAN_TEST_DETACHED=1 and takes an unparsable value as null and an empty envKey", () => {
  const a = mkRepo({ ".gitignore": "target/\n", "a.txt": "a\n" });
  put(a, "target/x");
  const bad = { FOREMAN_TEST_IGNORED: "not json", FOREMAN_TEST_IDENTITY: "{" };
  const dir = tmp();
  ran(wrap(dir, a, node(), bad));
  const fg = history(dir)[0];
  assert.deepEqual(fg.ignored, ["target/"]);
  assert.match(fg.envKey, /^[0-9a-f]{64}$/);
  const dir2 = tmp();
  ran(wrap(dir2, a, node(), { ...bad, FOREMAN_TEST_DETACHED: "1", FOREMAN_TEST_RUN_ID: `${Date.now().toString(36)}-1` }));
  const bg = history(dir2)[0];
  assert.equal(bg.ignored, null);
  assert.equal(bg.envKey, "");
  const dir3 = tmp();
  const good = { FOREMAN_TEST_IGNORED: JSON.stringify(["from-launcher/"]), FOREMAN_TEST_IDENTITY: JSON.stringify(mod.runIdentity(a, env(dir3), process.execPath)) };
  ran(wrap(dir3, a, node(), { ...good, FOREMAN_TEST_DETACHED: "1", FOREMAN_TEST_RUN_ID: `${Date.now().toString(36)}-2` }));
  assert.deepEqual(history(dir3)[0].ignored, ["from-launcher/"]);
  assert.match(history(dir3)[0].envKey, /^[0-9a-f]{64}$/);
});

// ---- resolver ----

const files = (root, names) => {
  for (const n of names) put(root, n);
  return root;
};

test("resolveProgram POSIX: PATH order, executable files only, a word with a slash against the cwd, an empty entry is the cwd", { skip: WIN && "POSIX lookup" }, () => {
  const d1 = files(path.join(tmp(), "d1"), ["x"]);
  const d2 = files(path.join(tmp(), "d2"), ["x"]);
  fs.chmodSync(path.join(d1, "x"), 0o755);
  fs.chmodSync(path.join(d2, "x"), 0o755);
  const cwd = tmp();
  assert.equal(mod.resolveProgram("x", cwd, { PATH: `${d1}:${d2}` }, "linux"), path.join(d1, "x"));
  assert.equal(mod.resolveProgram("x", cwd, { PATH: `${d2}:${d1}` }, "linux"), path.join(d2, "x"));
  fs.chmodSync(path.join(d1, "x"), 0o644);
  assert.equal(mod.resolveProgram("x", cwd, { PATH: `${d1}:${d2}` }, "linux"), path.join(d2, "x"));
  put(cwd, "sub/y");
  fs.chmodSync(path.join(cwd, "sub", "y"), 0o755);
  assert.equal(mod.resolveProgram("sub/y", cwd, { PATH: "" }, "linux"), path.join(cwd, "sub", "y"));
  assert.equal(mod.resolveProgram("y", path.join(cwd, "sub"), { PATH: `:${d1}` }, "linux"), path.join(cwd, "sub", "y"));
  assert.equal(mod.resolveProgram("nope", cwd, { PATH: d1 }, "linux"), undefined);
});

test("resolveProgram win32: cwd before PATH, .com before .exe, the exe next to a bare file, the extension rule, Path in any case, no .cmd, a word with a separator", () => {
  const r = (word, cwd, env) => mod.resolveProgram(word, cwd, env, "win32");
  const cwd = tmp();
  const bin = tmp();
  const PATH = `;"${bin}";`;
  // cwd first
  files(cwd, ["cargo.exe"]);
  files(bin, ["cargo.exe"]);
  assert.equal(r("cargo", cwd, { PATH }), path.join(cwd, "cargo.exe"));
  // .com before .exe; the bare file never runs
  const c2 = tmp();
  const b2 = files(tmp(), ["cargo", "cargo.exe", "cargo.com"]);
  assert.equal(r("cargo", c2, { PATH: b2 }), path.join(b2, "cargo.com"));
  const b3 = files(tmp(), ["cargo", "cargo.exe"]);
  assert.equal(r("cargo", c2, { PATH: b3 }), path.join(b3, "cargo.exe"));
  // a name with an extension is tried as given
  assert.equal(r("cargo.exe", c2, { PATH: b3 }), path.join(b3, "cargo.exe"));
  // Path in any case, found after sorting the names
  assert.equal(r("cargo", c2, { Path: b3 }), path.join(b3, "cargo.exe"));
  // a .cmd or an extensionless script alone never resolves
  const b4 = files(tmp(), ["tool.cmd", "script"]);
  assert.equal(r("tool", c2, { PATH: b4 }), undefined);
  assert.equal(r("script", c2, { PATH: b4 }), undefined);
  // a word with a separator is taken against the cwd with the same extension rule
  files(c2, ["sub/cargo.exe"]);
  assert.equal(r("sub/cargo", c2, { PATH: "" }), path.join(c2, "sub", "cargo.exe"));
  assert.equal(r("sub/cargo.exe", c2, { PATH: "" }), path.join(c2, "sub", "cargo.exe"));
  assert.equal(r("cargo", c2, { PATH: "" }), undefined);
});

test("reuse miss: an ignored program named like a glob (t[ab]) next to a tracked ta still counts by size and date", { skip: WIN && "an extensionless program does not spawn on win32" }, () => {
  const dir = tmp();
  const a = mkRepo({ ".gitignore": "t\\[ab\\]\n", ta: "tracked\n" });
  const prog = path.join(a, "t[ab]");
  fake(prog, { copy: true });
  const argv = exec("./t[ab]", "-e", CODE);
  ran(wrap(dir, a, argv));
  fs.utimesSync(prog, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
  ran(wrap(dir, a, argv));
});

test("ignoredComparison: two capped lists with equal visible entries never show a +N more marker", () => {
  const a = ["a/", "b/", "+5 more"];
  const b = ["a/", "b/", "+9 more"];
  const c = mod.ignoredComparison("/x", a, b);
  assert.equal(c.capped, true);
  assert.deepEqual(c.onlyThere, []);
  assert.deepEqual(c.onlyHere, []);
  assert.deepEqual(c.inBoth, ["a/", "b/"]);
  assert.doesNotMatch(c.line, /\+\d+ more/);
  assert.ok(c.line.endsWith("; lists capped, comparison incomplete"));
});

test("ignoredComparison: one capped list shows no marker in any part and the incomplete note", () => {
  const c = mod.ignoredComparison("/x", ["a/", "+3 more"], ["a/", "c/"]);
  assert.equal(c.capped, true);
  assert.deepEqual(c.onlyThere, []);
  assert.deepEqual(c.onlyHere, ["c/"]);
  assert.deepEqual(c.inBoth, ["a/"]);
  assert.doesNotMatch(c.line, /\+\d+ more/);
  assert.ok(c.line.endsWith("; lists capped, comparison incomplete"));
});

test("ignoredComparison: no capped list leaves the line unchanged", () => {
  const c = mod.ignoredComparison("/x", ["a/", "b/"], ["a/", "c/"]);
  assert.equal(c.capped, false);
  assert.equal(c.line, "from /x; ignored only there: b/; only here: c/; in both: a/");
});

test("setup key: the same working copy reached through a link or a short name gives the same key as its real path (config file in the folder)", (t) => {
  const a = mkRepo({ ".gitignore": "go.work\n", "a.txt": "a\n" });
  const b = linked(a);
  const links = path.join(tmp(), "l");
  fs.mkdirSync(links);
  try {
    fs.symlinkSync(a, path.join(links, "a"), "junction");
    fs.symlinkSync(b, path.join(links, "b"), "junction");
  } catch {
    t.skip("a symlink cannot be created here");
    return;
  }
  put(a, "go.work", "go 1.22\n");
  put(b, "go.work", "go 1.22\n");
  const key = (cwd) => mod.runIdentity(cwd, process.env, process.execPath).envKey;
  assert.match(key(a), /^[0-9a-f]{64}$/);
  assert.equal(key(path.join(links, "a")), key(a));
  assert.equal(key(path.join(links, "b")), key(a));
});
