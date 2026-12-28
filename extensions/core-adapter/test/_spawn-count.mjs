// Child-process counter of the core tests, loaded by _hermetic-env.mjs. The wrapped functions behave as before
// (same arguments, result and errors).
// 1. Repeat check, in every test process: a test file that really starts the same command in the same folder more than MAX_REPEATS times
//    fails, since such a file mostly asks one question over and over. A refused call or failed start is not a repeat; a started child
//    counts even if it times out or fails. The folder is shared across cwd forms; starts with no resolvable folder use one fallback.
//    Shell command repeats are counted per kind of call: starts of the same command through `exec`, `execSync`, or `spawnSync` with
//    `shell: true` are not added together across these functions.
//    `allowSpawnRepeats("<reason>")` in the file lifts the check.
// 2. Git-start check, only for test files in the adapter test tree: counts real, non-exempt git children, independently of
//    the repeat check and wrapper. See git-starts.json and _git-starts-record.mjs for the per-file ratchet.
// 3. Counts for the spawn guard of scripts/foreman_test_run.mjs: attempts per command kind, written as one small file per process on
//    exit only when the runner names a directory in FOREMAN_SPAWN_COUNT_DIR.
//    It also keeps each async child until its `exit` event and, on exit, records the ones whose pid still answers as `leftovers: [kind, ...]`
//    (a warning of the wrapper; sync spawns cannot leak, grandchildren are not seen). It sets FOREMAN_TEST_FILE to this script's label, so
//    _proc-watch.cjs names a titled node descendant by the test file that started it.
// A test that runs a stub `npm` of its own on a temp PATH sets FOREMAN_SPAWN_GUARD_EXEMPT=1 around the call; nothing is counted then.
// The installer shim sets the same marker in its forwarded npm child's env only, for the npm/npx title check in _proc-watch.cjs.
import cp from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { types } from "node:util";
import { GIT_STARTS, GIT_STARTS_COMMAND, GIT_STARTS_DATA, GIT_STARTS_ROOT, readGitStarts } from "./_git-starts.mjs";

const MAX_REPEATS = 150;
const REASON = Symbol.for("pi-foreman.spawn-repeats-reason");

/** For a test file that needs more than MAX_REPEATS real starts of one command in one folder: says why, and lifts the repeat check for this file. */
export function allowSpawnRepeats(reason) {
  if (typeof reason !== "string" || reason.trim() === "") throw new Error("allowSpawnRepeats needs a reason");
  globalThis[REASON] = reason;
}

const DIR = process.env.FOREMAN_SPAWN_COUNT_DIR;
if (DIR) process.env.FOREMAN_TEST_FILE = scriptLabel();
const counts = {};
const running = new Map();
const repeats = new Map();
const TEST_FILE = /\.test\.(ts|mjs|js|cjs|mts)$/;
const gitStartTally = startGitTally();
let gitStarts = 0;
/** Counts an attempt for the spawn guard. Returns the command kind, undefined for an exempt call. */
const count = (file) => {
  try {
    if (process.env.FOREMAN_SPAWN_GUARD_EXEMPT === "1") return;
    const kind = commandKind(file);
    counts[kind] = (counts[kind] ?? 0) + 1;
    return kind;
  } catch {}
};
const UNKNOWN_CWD = Symbol("unknown cwd");
/** Do not invoke an option getter before Node; if Node read one, its value is not available here. */
function cwdOf(options) {
  try {
    if (types.isProxy(options)) return UNKNOWN_CWD;
    const prop = options == null ? undefined : Object.getOwnPropertyDescriptor(options, "cwd");
    return prop?.enumerable ? ("value" in prop ? prop.value : UNKNOWN_CWD) : undefined;
  } catch {
    return UNKNOWN_CWD;
  }
}
/** Normalize primitive args as Node does, without rerunning an argument's getter or coercion after the start. */
function argvOf(args) {
  if (types.isProxy(args)) return null;
  const values = [];
  for (let i = 0; i < args.length; i++) {
    const prop = Object.getOwnPropertyDescriptor(args, i), value = prop?.value;
    if ((prop ? !("value" in prop) : i in args) || (value !== null && ["object", "function"].includes(typeof value))) return null;
    values.push(String(value));
  }
  return values;
}
function countRepeat(file, args, cwd) {
  let folder = "<unknown cwd>";
  try { folder = fs.realpathSync.native(cwd ?? process.cwd()); } catch {} // string, Buffer and URL use the same filesystem lookup
  const command = commandName(file);
  if (command === "git") gitStarts++;
  const key = JSON.stringify([command, argvOf(args), folder]);
  repeats.set(key, (repeats.get(key) ?? 0) + 1);
}
const proto = cp.ChildProcess.prototype;
const origSpawn = proto.spawn;
proto.spawn = function (options) {
  const kind = count(options?.file);
  const result = origSpawn.apply(this, arguments);
  if (kind !== undefined) {
    if (this.pid > 0) countRepeat(options.file, options.args?.slice(1) ?? [], options.cwd); // args[0] is the program name
    if (DIR) {
      running.set(this, kind);
      this.once("exit", () => running.delete(this));
    }
  }
  return result;
};
/** The legacy tally is made before Node validates a call; the repeat tally needs evidence a child actually started. */
function countedSync(orig, args, file, argv, cwd, returnsPid = false) {
  const kind = count(file);
  let started = false;
  try {
    const result = orig.apply(this, args);
    started = !returnsPid || result.pid > 0;
    return result;
  } catch (error) {
    started = error?.pid > 0;
    throw error;
  } finally {
    if (kind !== undefined && started) countRepeat(file, argv, cwd);
  }
}
for (const name of ["spawnSync", "execFileSync"]) {
  const orig = cp[name];
  cp[name] = function (file, args, options) {
    const hasArgs = Array.isArray(args);
    return countedSync.call(this, orig, arguments, file, hasArgs ? args : [], cwdOf(hasArgs ? options : (args ?? options)), name === "spawnSync");
  };
}
const origExecSync = cp.execSync;
cp.execSync = function (command, options) {
  return countedSync.call(this, origExecSync, arguments, "sh", [command], cwdOf(options));
};
syncBuiltinESMExports();
process.on("exit", (code) => {
  if (DIR) writeCounts();
  checkRepeats(code);
  checkGitStarts(code);
});

function gitStartFile(root) {
  const script = process.argv[1];
  if (!TEST_FILE.test(script ?? "")) return;
  let rel;
  try { rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(script)); } catch { return; }
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return;
  return rel.split(path.sep).join("/");
}

function startGitTally() {
  const { root = GIT_STARTS_ROOT, recording } = globalThis[GIT_STARTS] ?? {};
  if (!recording) return;
  const file = gitStartFile(root);
  if (!file) return;
  const tally = path.join(recording, `${process.pid}-${randomUUID()}.json`);
  // Leave a failed tally if the process is killed before the exit hook can finish it.
  fs.writeFileSync(tally, JSON.stringify({ file, count: 0, passed: false }), { flag: "wx" });
  return { file, tally };
}

function checkGitStarts(code) {
  const { root = GIT_STARTS_ROOT, data = GIT_STARTS_DATA } = globalThis[GIT_STARTS] ?? {};
  const file = gitStartTally?.file ?? gitStartFile(root);
  if (!file) return;
  if (process.env.CI && root === GIT_STARTS_ROOT) writeStderr(`git-starts-tally ${file} ${gitStarts}\n`);
  const passed = code === 0 && !process.exitCode;
  if (gitStartTally) {
    fs.writeFileSync(gitStartTally.tally, JSON.stringify({ file, count: gitStarts, passed }));
    return;
  }
  let records;
  try {
    records = readGitStarts(data);
  } catch (error) {
    if (passed) process.exitCode = 1;
    writeStderr(`git starts: ${file}: cannot read git-start data ${data}: ${error.message}\n`);
    return;
  }
  const record = Object.hasOwn(records.files, file) ? records.files[file] : undefined;
  const limit = record === undefined ? records.default : Math.ceil(record * 1.25);
  if (gitStarts > limit) {
    if (passed) process.exitCode = 1;
    writeStderr(`git starts: ${file} started ${gitStarts} git children (limit ${limit}). Reduce starts first: use "files" mode, shared setup or noRepo where appropriate. If the starts are needed, run ${GIT_STARTS_COMMAND} --raise extensions/core-adapter/test/${file}\n`);
  } else if (passed && gitStarts < record / 2 && !process.execArgv.some((arg) => /^--test-(name-pattern|skip-pattern|only)(=|$)/.test(arg))) {
    writeStderr(`git starts note: ${file} started ${gitStarts} git children (record ${record}); lower it with ${GIT_STARTS_COMMAND} extensions/core-adapter/test/${file}\n`);
  }
}

// An `npm` reached through a shell or a grandchild is not seen by the wrappers above, but the fake `npm` of _hermetic-env.mjs (first
// on PATH, POSIX only) logs one line per call in FOREMAN_FAKE_NPM_LOG. Rule: npm = max(direct count, log lines). A direct `npm`
// spawn that hit the fake is in both numbers and counts once; a shell-started one is only in the log. The log is read on exit, before
// _hermetic-env.mjs removes its dir (this module is imported first, so its exit handler runs first). Windows has no fake: direct only.
function writeCounts() {
  try {
    const log = process.env.FOREMAN_FAKE_NPM_LOG;
    if (log && process.platform !== "win32") {
      const lines = fs.readFileSync(log, "utf8").split("\n").filter((l) => l !== "").length;
      if (lines > (counts.npm ?? 0)) counts.npm = lines;
    }
  } catch {}
  const leftovers = [];
  for (const [child, kind] of running) {
    try {
      if (child.pid !== undefined) {
        process.kill(child.pid, 0);
        leftovers.push(kind);
      }
    } catch {}
  }
  try {
    fs.writeFileSync(path.join(DIR, `${process.pid}.json`), JSON.stringify({ file: scriptLabel(), ...counts, ...(leftovers.length ? { leftovers } : {}) }));
  } catch {}
}

/** Fails this process when it is a test file that started one command in one folder too often. An exit code other than 0 is kept. */
function checkRepeats(code) {
  if (globalThis[REASON] || !TEST_FILE.test(process.argv[1] ?? "")) return;
  const over = [...repeats].filter(([, n]) => n > MAX_REPEATS);
  if (over.length === 0) return;
  const lines = over.map(([key, n]) => {
    const [command, args, folder] = JSON.parse(key);
    return `spawn repeats: ${scriptLabel()} started the same command ${n} times (limit ${MAX_REPEATS}): ${[command, ...(args ?? ["<unknown arguments>"])].join(" ").slice(0, 200)}\n  in ${folder}\n`;
  });
  if (code === 0 && !process.exitCode) process.exitCode = 1;
  writeStderr(`${lines.join("")}  Ask once per file and keep the answer, or call allowSpawnRepeats("<reason>") from _spawn-count.mjs in the test file.\n`);
}

function writeStderr(text) {
  try {
    fs.writeSync(2, text); // sync on every system, also into a pipe
  } catch {
    process.stderr.write(text);
  }
}

/** The script this process runs (process.argv[1]) relative to the cwd; the basename when that is not inside the cwd; "-" for none. */
function scriptLabel() {
  const script = process.argv[1];
  if (!script) return "-";
  const rel = path.relative(process.cwd(), script);
  return rel.startsWith("..") || path.isAbsolute(rel) ? path.basename(script) : rel;
}

/** The command's file name in lower case, without a Windows ending. */
function commandName(file) {
  return String(file).split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
}

/** git, python, node, npm (also npm.cmd, npx, npx.cmd: npx runs npm's CLI) or other, by the command's file name. */
function commandKind(file) {
  const base = commandName(file);
  if (base === "npx") return "npm";
  if (base === "git" || base === "node" || base === "npm") return base;
  return base.startsWith("python") ? "python" : "other";
}
