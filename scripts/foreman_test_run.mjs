// Runs a test suite behind a machine-wide lock so parallel sessions queue instead of overloading the host.
// Usage: node scripts/foreman_test_run.mjs [--timeout <s>] <node args and globs...>      -> node <leading options> --test --test-concurrency=N <globs>
//        node scripts/foreman_test_run.mjs [--timeout <s>] --targeted <node args and globs/files...>  -> the same behind a shared slot
//        node scripts/foreman_test_run.mjs [--timeout <s>] --exec -- <command> [args...]  -> the command, lock only (no concurrency flag)
//        node scripts/foreman_test_run.mjs --generic [--detach] --targeted|--light [--session-paths] --node-test -- <command> [args...]  -> the command as a node test run: the spawn guard applies (the test_run `tests` form); the flag is the wrapper's own, a word after -- is a command word
//        node scripts/foreman_test_run.mjs [--timeout <s>] --light --exec -- <command> [args...]  -> the command in the light lane (own small slot pool, 10 min cap)
//        FOREMAN_TEST_DETACH=1 <any form above> (or a leading --detach)  -> background run, returns the run id; node scripts/foreman_test_run.mjs --wait <id> [--max <s>] collects it
//        node scripts/foreman_test_run.mjs --history [--days N]  -> wait and run figures of the last N days
// Generic mode (`foreman test-run [--detach] [--targeted|--light [--session-paths] [--node-test]] [--timeout <s>] -- <cmd...>`, or `--targeted <node args and files...>` for the node-mode shared-slot run, `foreman test-run --wait <id>`, `--stop <id>`; the bin dispatcher
// passes a leading `--generic`): the command runs as `--exec` (`--targeted` = shared slot) in the caller's directory, usable in any repository. One log per run,
// output tee'd to it: $FOREMAN_OUT/test-runs/<id>.log when set (a child session can read it), else <tmpdir>/pi-foreman-test-runs/<id>.log; the path is printed in
// foreground and detached mode. Generic and direct --exec runs in every lane pass FOREMAN_TEST_OUTER_RUN=<run id> and the absolute lock dir.
// With a live lock or slot holder an inner runner uses the same argument checks and command supervision, but no own lock, cap, stop file,
// log or history. It uses the outer temp root and keeps the marker for deeper runs. With a stale or absent marker the runner queues normally.
// An inner run cannot be detached: drop --detach (or FOREMAN_TEST_DETACH=1) or detach the outer run.
// Help: --help or -h in the wrapper option part, before --, a command word or a control flag.
// Time limit: a leading `--timeout <s>` or env FOREMAN_TEST_TIMEOUT=<s> (flag wins; positive number, fractions allowed) is one deadline
// for the lock wait plus the run, also with the lock off. When it passes, the run and its descendants are stopped (SIGTERM, after 5 s
// SIGKILL; Windows taskkill /T /F), the lock is released, one stderr line names limit, elapsed time and the holder waited on; exit 124.
// A bad value exits 2 with nothing run. FOREMAN_TEST_TIMEOUT is consumed by the wrapper (ignored if detached), not inherited by its
// command; set it inside the command to give an inner run its own limit. The wait for the lock ends after FOREMAN_TEST_LOCK_WAIT_MINUTES (default 20) without progress
// (the wait counter restarts whenever the holder changes): exit 75, nothing run. A waiter (the head waiter too) whose holder is known and live
// does not give up while that holder is inside its legal time: the budget is at least started + FOREMAN_TEST_LOCK_MAX_MINUTES + the 60 s heartbeat
// grace of the holder (slots: the earliest end among the holders), after which the holder stops itself or is taken over. 75 therefore means: no
// holder known, or the holder passed its cap and is not yet taken over. An old-format lock without an id (no heartbeat) keeps the plain budget.
// Every run prints one stderr line with its run id and keeps a record <lockdir>/test-runs/<id>.json (removed on exit). `--stop <id>` writes
// <id>.stop, which the run polls (waiting or running): a queued run leaves the queue, a running run's tree is stopped and the lock released;
// the stopped run exits 130. A SIGINT, SIGTERM or SIGHUP to the wrapper itself ends it the same way: waiting, the ticket is dropped; running,
// the whole child tree is stopped (SIGTERM, after 5 s SIGKILL), the lock is released and it exits 128+signal. These signals are handled without a gap from before the record is written
// until the done file is. A detached worker's first record is written by its launcher, so the worker handles them before its first git call; one that arrives during those synchronous calls ends the run when they are
// over, before a command starts. Known limit: until the worker process has loaded this script a signal has its default action; the run then has no done file, and `--wait` says that it died. A foreground run has no
// record during those calls, and a signal ends it at once. A command that ended by itself before a stop request was seen keeps its exit code; `--stop` then says so. A command that cannot be started (not found, or spawn throws) ends the run with 127.
// Orphan check: a caller that is aborted (a tool timeout, a SIGKILL) can die without signalling the wrapper. The wrapper records process.ppid at start and checks it on the
// wait poll (250 ms) and the stop poll (200 ms, also while the git facts are awaited): POSIX, the ppid changed (reparented to 1 or a subreaper); Windows, the start parent pid is no longer alive. Then it stops
// like `--stop` (waiting: ticket dropped; running: tree stopped, lock released), prints `foreman_test_run: run <id> caller gone ...` and exits 125. The detached worker
// (FOREMAN_TEST_DETACHED, orphaned by design) is exempt. An inner run also ends this way when the process that held the lock or slot at its start is dead (`outer run <id> ended`): a process between
// the two (npm in its own process group) can outlive the outer run. Only that pid counts, not the lock file: a late heartbeat or a takeover does not end an inner run whose outer run lives. The dead caller's stdout/stderr pipes are closed: stream errors (EPIPE) are ignored so the stop path always ends. Known limit: a wrapper whose parent is already gone at start (ppid 1 from the start) is not seen as orphaned, since ppid 1 is also a legitimate parent (init, a container). `--stop-cwd` stops this worktree's runs only; `--stop-owner <tag> [--since <epoch ms>] [--json]` stops the live runs whose record `owner` is <tag>; `--stop-own` takes no argument and uses the tag in `FOREMAN_TEST_OWNER`
// (env FOREMAN_TEST_OWNER, set by the harness per session or child run; cut at 200 characters, not passed to the started command): --json prints one line {stopped, still, before}
// (before: runs of that owner whose done file has stopped:true and ended >= --since); exit 0 when none is still alive, 1 otherwise, 2 on a usage error. The done file also carries owner and stopped:true
// (the run ended on a stop request; a stop file that came too late does not count, and `--stop-owner` then lists the run nowhere). A detached start writes the run record right after the spawn (worker pid, flag wx, no key). `--list` prints the holder and the runs. No signals, no pattern kill.
// The holder touches the lock file every 5 s (heartbeat); a lock is stale when its pid is dead or the heartbeat is older than 60 s (a lock without an id, written by the old wrapper, instead when `started` is older than the max minutes). A live
// holder is never taken over: it caps its own run at FOREMAN_TEST_LOCK_MAX_MINUTES (default 30; 60 for a full `npm run test:ci`) and exits 124.
// `--targeted <node args and globs/files...>` is a node-mode run that takes one of FOREMAN_TEST_TARGETED_SLOTS (default 2) machine-wide
// shared slots (<lockdir>/test-slot-<k>, one queue) instead of the exclusive lock, so it never waits for or blocks a full-suite run; its
// --test-concurrency is max(1, cores / FOREMAN_TEST_TARGETED_SHARE) (default share 4); FOREMAN_TEST_CONCURRENCY does not apply to it.
// Same run id, record (mode targeted|suite), --stop, heartbeat/stale takeover, run cap and wait limits as the full-suite lock.
// `--light -- <cmd>` (generic or `--light --exec -- <cmd>`; a command only, not with `--targeted`) is the fast lane for short checks (lint, type check, a few test files): one
// of FOREMAN_TEST_LIGHT_SLOTS (default 2) own slots (<lockdir>/test-light-slot-<k>, queue test-light-slots.queue) that never waits for the exclusive lock or the targeted
// slots; same FIFO, heartbeat, stale takeover and wait rules, mode `light` in record and history, never reused. The run is capped at FOREMAN_TEST_LIGHT_MAX_MINUTES
// (default 10; a positive number, fractions allowed; invalid = default): exit 124 with a line that names the light cap and says to run it without --light. No cap
// and no pool when the lock is off (FOREMAN_TEST_LOCK=0 or CI).
// Leading node options (`--import ./x.mjs`, other `-x` flags) stay before `--test`; the first plain argument starts the globs.
// Env: FOREMAN_TEST_LOCK=0 (or a truthy CI) skips the lock; FOREMAN_TEST_CONCURRENCY=N sets --test-concurrency (default
// half the cores); FOREMAN_TEST_LOCK_MAX_MINUTES (default 30, 60 for a full `npm run test:ci`) is the run cap of the lock holder;
// FOREMAN_TEST_LOCK_DIR overrides the lock directory (default <agentDir>/pi-foreman/state, else the temp dir).
// Run temp root: a run makes <tmpdir>/pf-run-XXXXXX and points the command's TMPDIR/TMP/TEMP
// (POSIX; PI_FOREMAN_TEST_TMP and FOREMAN_TEST_TMP_ROOT everywhere) at it. The root is
// removed on every exit (also stop, lock give-up and signals); entries a test left in it are named on stderr (a warning, not a failure). A run that finds
// FOREMAN_TEST_TMP_ROOT set (nested) reuses that root and removes nothing. The lock and the run records never live in the root.
// History: every wrapped run appends one JSON line {id, mode, kind (exec|node), detached, command, commandHash, cwd, repo, prefix, envKey, treeStart, tree, enqueued, acquired (null
// when the lock was never taken), ended, exit} to <lockdir>/test-history/history.jsonl (over 2 MB it is renamed to a unique history-<time>-<pid>.jsonl, the newest two
// archives are kept; history errors never change the exit code). `tree` is a sha1 of HEAD, the diff against HEAD and the name and content of every untracked, not ignored file of the checkout,
// the same for each submodule (each entry behind a type tag, file or symlink). The key is "" (never reused) outside a git checkout and for: an embedded repository (an untracked folder), an
// uninitialised submodule folder that holds files, an unreadable or special untracked file, and a file marked assume-unchanged or skip-worktree; `treeStart` is the same key taken at enqueue, `commandHash` a sha256 of the full argv (`command` is cut at 119 characters).
// `repo` is the real path of `git rev-parse --git-common-dir` (the same for every linked worktree of one repository; a clone has another), `prefix` the `git rev-parse
// --show-prefix` (the subfolder of the checkout), `envKey` a sha256 of the setup: process.version, platform, arch; the program the command starts (hit path, real path, size and mtime, found the way the
// spawn finds it, see resolveProgram; no size or mtime for a git-tracked file or one under node_modules/ with an install record); the toolchain settings of the caller's env after the session variables are
// removed (names ending in _HOME, _OPTS, _OPTIONS, FLAGS or ENV_VERSION, containing TOOLCHAIN, starting with NODE_, NPM_CONFIG_, CARGO_, RUSTUP_, PYTHON or JAVA, plus a list of explicit names such as
// VIRTUAL_ENV, GOROOT, RUSTC_WRAPPER and UV_PYTHON; never PATH); the install record in <checkout top>/node_modules (npm .package-lock.json, pnpm .pnpm/lock.yaml, yarn .yarn-state.yml or .yarn-integrity: each lists
// the installed versions) or `absent`; and the toolchain config files (go.work, rust-toolchain(.toml), .cargo/config(.toml), global.json, Directory.Build.*, NuGet.Config, .python-version, .tool-versions,
// mise.toml, .nvmrc, .node-version, .java-version, .sdkmanrc, .npmrc) in the checkout top, every folder above it and the working folder. It is read at enqueue and again at exit; a setup that changed in between,
// an unresolvable first word or any failure gives "", which never matches. A run whose command never started (a stop, a signal, a gone caller or a give-up in the queue or while the git
// facts are awaited, no temp dir, a command that cannot be started) makes no closing git call and records no facts: its `tree` and `envKey` are "". Known limit: a run whose command has started makes these calls synchronously after its end or stop, each with a limit of 10 s; a signal in that time does not cut them short. `ignored` is the list of git-ignored entries at the checkout top taken at enqueue (`git ls-files --others --ignored
// --exclude-standard --directory`, at most 50 then `+N more`, node_modules with its install record, null on failure); a detached launcher hands it and the setup to the background run in FOREMAN_TEST_IGNORED
// and FOREMAN_TEST_IDENTITY, which the background run reads only with FOREMAN_TEST_DETACHED=1 (strictly) and which the started command never sees.
// Test group map (measuring only, scripts/foreman_test_groups.mjs): a full-suite run (mode suite, not reused) also records `head`, `dirty`, `base`, `mergeBase`, `changedTotal`, `wouldSelect`, `selectAllReason`, `group`, `mapError`,
// `changedError` in its history line and one row {id, ended, head, changedPaths (first 100), changedTotal, selectAllBy} in changes.jsonl (4 MB, two archives). The paths come from git only (merge-base with the base branch, FOREMAN_TEST_BASE_BRANCH
// from test_run, else the remote default branch, plus working-tree changes and untracked files), within a 10 s budget; none of it enters the reuse key. A run whose start and end tree keys are both known and differ says
// `files changed during the run; this result is not reused` on stderr, carries changedDuringRun in its done file and history line, and `--wait` and `--history` show it; the reuse rule is unchanged.
// `--history [--days N]` (default 7) prints per mode and kind: runs, waited runs (acquired - enqueued > 5 s) with wait median/p90/max, exit 75, exit 124
// while queued and while running, exit 130, run duration median/p90; a `<mode> <kind>: reused N` line follows when reuse lines exist (they stay out of the other figures).
// Reuse: before it queues a non-targeted run, the wrapper looks in the history and the archives for a run with the same commandHash, mode and kind, a non-empty
// equal repo, prefix and envKey (so a linked worktree of the same repository can reuse and a clone cannot), exit 0, ended within FOREMAN_TEST_REUSE_HOURS (default 24), no reusedFrom, and a non-empty treeStart equal to its tree and to the current tree key; on a
// hit it prints `foreman_test_run: reused run <id> (passed, same code, ended <time>)`, runs nothing, exits 0 and appends a line with `reusedFrom`. When the source ran in another folder a second line follows:
// `from <source cwd>; ignored only there: ...; only here: ...; in both: ...` (10 names per part then `+N more`, `none`, `unknown` when a list is null), and the history line carries from, onlyThere, onlyHere, inBoth, capped.
// A capped list (its `+N more` marker is never compared) makes the comparison incomplete, and the line ends with `; lists capped, comparison incomplete`.
// No code decides from the ignored names: the reviewer judges them. A reuse in the same folder prints no second line.
// An entry without repo or envKey (older history lines) never matches. Not covered by the keys (accepted gaps): files git ignores, tool settings kept outside the working copy (rustup overrides, Poetry/Pipenv/Hatch
// environments), a toolchain updated in place, a program the started program picks itself (only the first word is resolved; the Python an npm script starts), the files inside installed packages, and other env settings (for example CI).
// FOREMAN_TEST_REUSE=0 always runs, =1 wins over CI; a truthy CI otherwise runs. A detached start checks before it starts the background run (a missing done file is a miss).
// Detach: env FOREMAN_TEST_DETACH=1 or a leading `--detach` starts the run in the background (stdout and stderr to <lockdir>/test-history/<id>.log) and
// returns at once with the run id, the log path and the --wait command; a second detached start of the same command (same real-path cwd, lane, command,
// FOREMAN_OUT and toolchain settings; the record carries the key) while that run still waits in the queue starts nothing and prints `foreman_test_run: same command already queued as
// run <id>; collect it with --wait <id>` (exit 0), so it keeps its place; a running or finished run is not matched. A detached run ignores FOREMAN_TEST_TIMEOUT and --timeout (lock rules, FIFO,
// give-up and the run cap stay). Each detach start removes done files, kept dead records and logs older than 7 days. Every run appends its history line first on exit, then writes
// <lockdir>/test-history/<id>.done.json {exit, ended, waitedMs, ranMs} (a done file implies the history line), then removes its record.
// The live and done records carry the log path for detached and generic foreground runs. When a dead record is removed without a done file, `<id>.died.json` keeps its id and log path in test-history; a done file wins.
// `--wait <id> [--max <s>]` (default 240, at most 540) polls and ends with one state line `foreman_test_run: run <id> <state>` preceded by `foreman_test_run: log <path>` (the last 40 log lines follow on done or died),
// or `foreman_test_run: no log file for this run`. States: done (exit = the run's exit), queued with position and holder or running (exit 3, the run goes on), starting (log younger than 30 s, no record
// yet; exit 3), died (a dead record or an old log with no done file; exit 1), unsettled (the deadline passed with a done file that has no integer exit and
// no live record, or a record without pid; `record present|gone`; exit 3, ask again), unknown run (exit 2). The deadline is checked on every pass, so --max
// always ends the wait. The run's own exit can equal 1, 2 or 3: the state line decides.
// The command's env has the running-session variables of extensions/core-adapter/test/session-env.json removed (the lock reads its own env first).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { withoutSessionEnv } from "./session_env.mjs";
import { GIT_BUDGET_MS, GIT_MAX_BUFFER, MAP_FILE, appendLine, changedFromBase, groupOfCommand, pathsRecord, readMapFile, repoKeyPath, selectGroups, testStateDir } from "./foreman_test_groups.mjs";
import { createRunRoot, leftovers, removeRunRoot } from "./test_tmp_root.mjs";

// Spawn guard (node mode, and `--node-test` exec runs in the targeted and light lanes): the run names a temp dir in FOREMAN_SPAWN_COUNT_DIR; the test preload
// (extensions/core-adapter/test/_spawn-count.mjs) writes one file of child-process counts per test process, and the CJS preload
// _proc-watch.cjs (put in the run's NODE_OPTIONS) writes a title record for a node process that changed its process title and
// stops a process whose wrapper died. A run that passed but started any npm, or had a titled node process, fails; there is no
// limit on the total count. Async children still running when a test process ended are listed as a warning only.
const PROC_WATCH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "extensions", "core-adapter", "test", "_proc-watch.cjs");

const OPTIONS_WITH_VALUE = new Set([
  "--import", "--require", "-r", "--loader", "--env-file", "--test-name-pattern", "--test-skip-pattern", "--test-reporter",
  "--test-reporter-destination", "--test-timeout", "--test-concurrency", "--test-shard", "--conditions", "-C", "--experimental-loader", "--env-file-if-exists",
]);
const WRAPPER_OPTIONS = new Set(["--detach", "--timeout", "--targeted", "--light", "--session-paths", "--node-test"]);
const POLL_MS = 250;
export const ORPHAN_EXIT = 125;
const TICKET_STALE_MS = 30_000;
/** A parked ticket (a waiter that returned before its call limit) keeps its place this long; a re-run of the same command claims it. */
const PARKED_STALE_MS = 120_000;
const CALL_MARGIN_MIN_S = 60;
const HEARTBEAT_MS = 5000;
const HEARTBEAT_STALE_MS = 60_000;
const STOP_WAIT_MS = 15_000;
/** The owner tag a run carries (env FOREMAN_TEST_OWNER, set by the harness): a non-empty string, cut at OWNER_MAX characters; undefined when unset. */
const OWNER_MAX = 200;
const ownerOf = (env) => (typeof env.FOREMAN_TEST_OWNER === "string" && env.FOREMAN_TEST_OWNER ? env.FOREMAN_TEST_OWNER.slice(0, OWNER_MAX) : undefined);
const STOP_POLL_MS = 200;
const WAIT_POLL_MS = 500;
const WAIT_DEFAULT_S = 240;
const WAIT_CAP_S = 540;
const LOG_TAIL_LINES = 40;
const LOG_FRESH_MS = 30_000;
const SWEEP_MS = 7 * 24 * 3600_000;
const HISTORY_MAX_BYTES = 2 * 1024 * 1024;
const HISTORY_ARCHIVES = 2;
const WAITED_MS = 5000;
const TREE_CAP_MS = 10_000;

/** `--test-concurrency` value: FOREMAN_TEST_CONCURRENCY when a positive integer, else half the cores (at least 1). */
export function testConcurrency({ env = process.env, cores = os.availableParallelism() } = {}) {
  const v = env.FOREMAN_TEST_CONCURRENCY;
  if (v !== undefined && /^\s*[1-9]\d*\s*$/.test(v)) return Number(v);
  return Math.max(1, Math.floor(cores / 2));
}

/** Targeted mode: {slots, concurrency}; FOREMAN_TEST_TARGETED_SLOTS (default 2) and FOREMAN_TEST_TARGETED_SHARE (default 4) when positive integers, concurrency = max(1, floor(cores / share)). */
export function targetedSettings({ env = process.env, cores = os.availableParallelism() } = {}) {
  const pos = (v, d) => (v !== undefined && /^\s*[1-9]\d*\s*$/.test(v) ? Number(v) : d);
  const slots = pos(env.FOREMAN_TEST_TARGETED_SLOTS, 2);
  const share = pos(env.FOREMAN_TEST_TARGETED_SHARE, 4);
  return { slots, concurrency: Math.max(1, Math.floor(cores / share)) };
}

/** Light lane: {slots, maxMinutes}; FOREMAN_TEST_LIGHT_SLOTS (default 2, positive integer) and FOREMAN_TEST_LIGHT_MAX_MINUTES (default 10, any number > 0, fractions allowed). */
export function lightSettings({ env = process.env } = {}) {
  const n = Number(env.FOREMAN_TEST_LIGHT_SLOTS);
  const m = Number(env.FOREMAN_TEST_LIGHT_MAX_MINUTES);
  const slots = /^\s*[1-9]\d*\s*$/.test(env.FOREMAN_TEST_LIGHT_SLOTS ?? "") ? n : 2;
  return { slots, maxMinutes: Number.isFinite(m) && m > 0 && (env.FOREMAN_TEST_LIGHT_MAX_MINUTES ?? "").trim() !== "" ? m : 10 };
}

/** Run cap in minutes of a non-light run: FOREMAN_TEST_LOCK_MAX_MINUTES when positive, else 60 for the whole `test:ci` in the lock lane, else 30. */
export function runCapMinutes({ env = process.env, cmd, args = [], targeted = false } = {}) {
  const set = Number(env.FOREMAN_TEST_LOCK_MAX_MINUTES);
  if (set > 0) return set;
  if (targeted) return 30;
  const npmCi = cmd === "npm" && args.length === 2 && args[0] === "run" && args[1] === "test:ci";
  const nodeCi = (cmd === "node" || cmd === process.execPath) && args.length === 1 &&
    (path.normalize(args[0]) === path.join("scripts", "foreman_ci.mjs") || path.resolve(args[0]) === fileURLToPath(new URL("./foreman_ci.mjs", import.meta.url)));
  return npmCi || nodeCi ? 60 : 30;
}

/** NODE_OPTIONS for a node-mode run: the existing value kept, then `--require=<preload>`; JSON quoting escapes `\` and `"` the way node's parser reads them. */
export function nodeOptionsWithWatch(existing, preload = PROC_WATCH) {
  const req = `--require=${JSON.stringify(path.resolve(preload))}`;
  if (!existing) return req;
  return existing.includes(req) ? existing : `${existing} ${req}`;
}

/** The env of a node-mode run: the count dir, the watch preload in NODE_OPTIONS and this process as the wrapper pid. */
export function nodeRunEnv(env, countDir, wrapperPid = process.pid, keep = []) {
  return { ...withoutSessionEnv(env, keep), FOREMAN_SPAWN_COUNT_DIR: countDir, NODE_OPTIONS: nodeOptionsWithWatch(env.NODE_OPTIONS), FOREMAN_TEST_WRAPPER_PID: String(wrapperPid) };
}

/** Record fields that are not child counts. */
const NON_COUNT_FIELDS = new Set(["titled", "leftovers", "file"]);

/** Sums per-process count objects ({ git: 2, npm: 1, ... }) into totals by git, python, node, npm and other. */
export function sumSpawnCounts(records) {
  const t = { git: 0, python: 0, node: 0, npm: 0, other: 0, total: 0 };
  for (const r of records) {
    for (const [k, n] of Object.entries(r ?? {})) {
      if (NON_COUNT_FIELDS.has(k) || !Number.isInteger(n) || n < 0) continue;
      t[k in t && k !== "total" ? k : "other"] += n;
      t.total += n;
    }
  }
  return t;
}

/** The npm starts per test file, largest first: [[file, n], ...]; records without a file (older shape) are "(no file)". */
export function npmCountsByFile(records) {
  const byFile = new Map();
  for (const r of records) {
    const n = r?.npm;
    if (!Number.isInteger(n) || n <= 0) continue;
    const file = typeof r.file === "string" ? r.file : "(no file)";
    byFile.set(file, (byFile.get(file) ?? 0) + n);
  }
  return [...byFile].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

/** The per-process count files in `dir`, parsed; unreadable files are skipped. */
export function readSpawnCounts(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    try {
      out.push(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
    } catch {}
  }
  return out;
}

export function spawnSummaryLine(t) {
  return `child processes: ${t.total} (git ${t.git}, python ${t.python}, node ${t.node}, npm ${t.npm}, other ${t.other})`;
}

/** The files that had a node process with a changed process title, sorted, without repeats. */
export function titledFiles(records) {
  const files = new Set();
  for (const r of records) if (r?.titled === true) files.add(typeof r.file === "string" ? r.file : "(no file)");
  return [...files].sort();
}

/** Why a run that exited with `code` fails the guard: a list of reasons, empty when it passes (or the run failed already). `npmFiles` and `titled` list offending files; `records` supplies title kinds and count coverage. */
export function spawnGuardFailures(code, t, npmFiles = [], titled = [], records = []) {
  if (code !== 0) return [];
  const out = [];
  if (t.npm > 0) {
    out.push(`the test run started npm ${t.npm} time(s); tests must not start npm (see docs/development.md)`);
    for (const [file, n] of npmFiles) out.push(`  npm ${n} in ${file}`);
  }
  if (titled.length > 0) {
    const counted = new Set(records.filter((r) => r?.titled !== true).map((r) => r?.file));
    const titledNpm = new Map(records.filter((r) => r?.titled === true && (r.command === "npm" || r.command === "npx")).map((r) => [r.file, r]));
    out.push(`the test run had ${titled.length} file(s) with a node process that changed its process title; tests must not (see docs/development.md)`);
    for (const file of titled) {
      const npm = titledNpm.get(file);
      out.push(`  titled ${npm?.command ?? "node"} process in ${file}`);
      if (npm?.fromTestFile && !counted.has(file)) {
        out.push(`  child-process counts do not cover ${file}: no count record. If the suite has a counting preload, pass it with \`node --import <preload>\` (\`nodeArgs\` in the test_run tool; see docs/development.md).`);
      }
    }
  }
  return out;
}

/** The warning lines for async children still running when a test process ended: empty when none, else a header and one line per file with count and kinds. */
export function leftoverLines(records) {
  const byFile = new Map();
  for (const r of records) {
    if (!Array.isArray(r?.leftovers) || r.leftovers.length === 0) continue;
    const file = typeof r.file === "string" ? r.file : "(no file)";
    const e = byFile.get(file) ?? { n: 0, kinds: new Set() };
    for (const k of r.leftovers) {
      e.n += 1;
      e.kinds.add(String(k));
    }
    byFile.set(file, e);
  }
  if (byFile.size === 0) return [];
  const lines = [...byFile].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([file, e]) => `  ${file}: ${e.n} (${[...e.kinds].sort().join(", ")})`);
  return ["warning: child processes still running when a test process ended:", ...lines];
}

/** The node argv for a test run: leading options, then `--test --test-concurrency=N`, then the globs. */
export function nodeTestArgs(args, concurrency) {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) i += OPTIONS_WITH_VALUE.has(args[i]) ? 2 : 1;
  return [...args.slice(0, i), "--test", `--test-concurrency=${concurrency}`, ...args.slice(i)];
}

/** Whether the lock is skipped: FOREMAN_TEST_LOCK=0 or a truthy CI. */
export function lockDisabled(env = process.env) {
  if (env.FOREMAN_TEST_LOCK === "0") return true;
  const ci = (env.CI ?? "").toLowerCase();
  return ci !== "" && ci !== "0" && ci !== "false";
}

/** The slot files of targeted mode: <lockdir>/test-slot-<k>, k = 0..slots-1. */
export function slotPaths(env = process.env, slots = targetedSettings({ env }).slots) {
  const dir = path.dirname(lockPath(env));
  return Array.from({ length: slots }, (_, k) => path.join(dir, `test-slot-${k}`));
}

/** The slot files of the light lane: <lockdir>/test-light-slot-<k>, k = 0..slots-1. */
export function lightSlotPaths(env = process.env, slots = lightSettings({ env }).slots) {
  const dir = path.dirname(lockPath(env));
  return Array.from({ length: slots }, (_, k) => path.join(dir, `test-light-slot-${k}`));
}

export function lockPath(env = process.env) {
  return path.join(testStateDir(env, os.homedir()), "test-lock");
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function readLock(file) {
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    const started = Date.parse(info?.started);
    if (Number.isInteger(info?.pid) && info.pid > 0 && !Number.isNaN(started))
      return { pid: info.pid, started, cwd: typeof info.cwd === "string" ? info.cwd : undefined, id: typeof info.id === "string" ? info.id : undefined, command: typeof info.command === "string" ? info.command : undefined, capMs: Number.isFinite(info.capMs) && info.capMs > 0 ? info.capMs : undefined };
  } catch {}
  return undefined;
}

/** Why the lock file is stale (dead holder, heartbeat older than `heartbeatStaleMs`, unreadable for a few seconds), else undefined. A live, heartbeating holder is never stale however old. A lock without an `id` (old wrapper, no heartbeat) is stale only when `started` is older than `legacyMaxMs`. */
function staleReason(file, heartbeatStaleMs, legacyMaxMs, now = Date.now()) {
  const info = readLock(file);
  if (!info) {
    try {
      return now - fs.statSync(file).mtimeMs > 5000 ? "unreadable" : undefined;
    } catch {
      return undefined;
    }
  }
  if (!pidAlive(info.pid)) return "dead";
  if (info.id === undefined) return now - info.started > legacyMaxMs ? "old" : undefined;
  try {
    if (now - fs.statSync(file).mtimeMs > heartbeatStaleMs) return "heartbeat";
  } catch {}
  return undefined;
}

let ticketCounter = 0;
const TICKET_NAME = /^(\d{15})-(\d+)-(\d+)\.json$/;

/** The body of a ticket: {pid, cwd, key, parkedAt}; undefined when unreadable (missing, or half-written by another process). A parked ticket has `parkedAt` (epoch ms) and no pid. */
function readTicket(dir, name) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    if (j && typeof j === "object") return j;
  } catch {}
  return undefined;
}

/** A ticket file that stays unreadable longer than this is junk, not a write in progress. */
const TICKET_UNREADABLE_MS = 5000;
/** Temp files of atomic ticket writes: a name TICKET_NAME does not match, so the queue scan ignores them. */
const TICKET_TMP = ".tmp-";
let tmpCounter = 0;

/** Replaces the body of a ticket atomically (temp file in the same dir, then rename over) so no poller reads a half-written body. When the rename fails (Windows, target open) it falls back to a direct write. */
function writeTicketBody(dir, name, body) {
  const tmp = path.join(dir, `${TICKET_TMP}${process.pid}-${tmpCounter++}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(body));
    fs.renameSync(tmp, path.join(dir, name));
    return;
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
  }
  fs.writeFileSync(path.join(dir, name), JSON.stringify(body));
}

/** The pid that owns a ticket: undefined when parked, the body pid when it has one (an adopted ticket), else the pid in the name. */
function ticketPid(name, body) {
  if (Number.isFinite(body.parkedAt)) return undefined;
  if (Number.isInteger(body.pid) && body.pid > 0) return body.pid;
  return Number(TICKET_NAME.exec(name)[3]);
}

/** Writes this waiter's ticket in `dir` (named by arrival time, so sorted names are arrival order) and returns its name. */
function writeTicket(dir, key) {
  fs.mkdirSync(dir, { recursive: true });
  for (;;) {
    const name = `${String(Date.now()).padStart(15, "0")}-${String(ticketCounter++).padStart(6, "0")}-${process.pid}.json`;
    try {
      fs.writeFileSync(path.join(dir, name), JSON.stringify({ pid: process.pid, cwd: process.cwd(), key }), { flag: "wx" });
      return name;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
}

/** Takes over the oldest ticket with `key` that is parked (within `graceMs`) or whose owner is dead: the name (and so the queue place) stays, the body gets this pid. Undefined when there is none. */
function adoptTicket(dir, key, graceMs, now = Date.now()) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => TICKET_NAME.test(n)).sort();
  } catch {}
  for (const n of names) {
    const body = readTicket(dir, n);
    if (!body || body.key !== key) continue;
    const pid = ticketPid(n, body);
    if (pid === undefined ? now - body.parkedAt > graceMs : pidAlive(pid)) continue;
    try {
      writeTicketBody(dir, n, { pid: process.pid, cwd: process.cwd(), key });
      return n;
    } catch {}
  }
  return undefined;
}

/** Marks a ticket parked: it keeps its name (place), loses the pid and gets `parkedAt`. */
function parkTicket(dir, name, key, now = Date.now()) {
  try {
    writeTicketBody(dir, name, { cwd: process.cwd(), key, parkedAt: now });
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes a ticket; true only when this call removed it, false when it was already gone or the removal failed (Windows EPERM while the
 * file is open, retried at the next poll). Neither rename nor unlink decides a single winner on Windows: both work through handles
 * opened by name, so two callers can each rename the file to their own claim name and then each set the delete disposition, and both
 * succeed (CI run 47124555779, job 144318020875: 201 wins for 200 tickets). An exclusive create (`wx`, CREATE_NEW) is atomic by name
 * on every OS, so the caller that creates the per-ticket marker `.tmp-claim-<name>` is the only one that removes the ticket; a later
 * holder comes only after the earlier one deleted the ticket and the marker, and sees ENOENT (or EPERM while the file is
 * delete-pending). The marker is removed afterwards; one left by a crashed caller is swept like the other `.tmp-` files.
 */
export function removeTicket(dir, name) {
  const marker = path.join(dir, `${TICKET_TMP}claim-${name}`);
  try {
    fs.writeFileSync(marker, String(process.pid), { flag: "wx" });
  } catch {
    return false;
  }
  try {
    fs.unlinkSync(path.join(dir, name));
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.unlinkSync(marker);
    } catch {}
  }
}

/**
 * One queue poll: touches `mine` (the heartbeat; writes a new ticket at the end when it is gone), drops tickets of dead pids and
 * tickets whose heartbeat is older than TICKET_STALE_MS (never by queue age), drops a parked ticket `graceMs` after it was parked
 * (`onDrop(reason)` is called for each drop), and returns {mine, first}: first is true when `mine` is the first remaining ticket;
 * position is its 1-based place and total the number of remaining tickets.
 */
function pollQueue(dir, mine, now = Date.now(), { key, graceMs = PARKED_STALE_MS, onDrop } = {}) {
  try {
    const t = new Date(now);
    fs.utimesSync(path.join(dir, mine), t, t);
  } catch (e) {
    if (e.code === "ENOENT") mine = writeTicket(dir, key);
  }
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => TICKET_NAME.test(n)).sort();
  } catch {}
  try {
    for (const n of fs.readdirSync(dir)) {
      if (!n.startsWith(TICKET_TMP)) continue;
      try {
        if (now - fs.statSync(path.join(dir, n)).mtimeMs > TICKET_UNREADABLE_MS * 12) fs.unlinkSync(path.join(dir, n));
      } catch {}
    }
  } catch {}
  for (const n of names) {
    if (n === mine) continue;
    const body = readTicket(dir, n);
    let pid;
    let reason;
    if (!body) {
      // unreadable: another poller may be mid-write, so only an old file is junk
      try {
        if (now - fs.statSync(path.join(dir, n)).mtimeMs > TICKET_UNREADABLE_MS) reason = "its file is unreadable";
      } catch {
        continue;
      }
      if (!reason) continue;
    } else if ((pid = ticketPid(n, body)) === undefined) {
      if (now - body.parkedAt > graceMs) reason = `a parked place was not claimed within ${Math.round(graceMs / 1000)} s`;
    } else if (!pidAlive(pid)) {
      reason = "its run is gone";
    } else {
      try {
        if (now - fs.statSync(path.join(dir, n)).mtimeMs > TICKET_STALE_MS) reason = "its heartbeat stopped";
      } catch {
        continue;
      }
    }
    // a ticket that could not be removed is ignored now and retried at the next poll
    if (reason) {
      if (removeTicket(dir, n)) onDrop?.(reason);
      names = names.filter((x) => x !== n);
    }
  }
  return { mine, first: names[0] === mine, position: names.indexOf(mine) + 1, total: names.length };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Thrown by acquireLock when `maxWaitMs` passed while a live run held the lock; `holder` is {pid, started, cwd} or undefined; `holders` lists the holders of all slots in slot mode. */
export class LockWaitTimeout extends Error {
  constructor(holder, waitedMs, holders) {
    super("timed out waiting for the test lock");
    this.name = "LockWaitTimeout";
    this.holder = holder;
    this.holders = holders;
    this.waitedMs = waitedMs;
  }
}

/** Thrown by acquireLock (with a `key`) when the wait ended early (`parkAt` reached, or no progress for `maxWaitMs`): the ticket is parked, not dropped, so the same command takes the same place again. */
export class LockParked extends Error {
  constructor(position, total, reason, holder, waitedMs) {
    super("parked the test queue ticket");
    this.name = "LockParked";
    this.position = position;
    this.total = total;
    this.reason = reason;
    this.holder = holder;
    this.waitedMs = waitedMs;
  }
}

/** Thrown by acquireLock when `shouldStop()` turned true while waiting; the ticket is dropped. */
export class LockStopped extends Error {
  constructor() {
    super("stopped while waiting for the test lock");
    this.name = "LockStopped";
  }
}

const hhmm = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** The holder's run time is over its usual time when it is more than this many times the median. */
const OVER_USUAL_FACTOR = 1.5;
const USUAL_MIN_RUNS = 3;
const USUAL_DAYS = 7;
const USUAL_CACHE_MS = 60_000;
/** history dir -> {at, byCommand: Map<command, median ms | undefined>}; one history read per dir per minute. */
const usualCache = new Map();

/** The median run time (ms) of `command` over the last 7 days of `dir`'s history (reuse lines skipped, never-acquired runs skipped); undefined below 3 runs, without a dir or without a command. */
export function usualRunMs(dir, command, now = Date.now()) {
  if (!dir || !command) return undefined;
  let c = usualCache.get(dir);
  if (!c || now - c.at >= USUAL_CACHE_MS || now < c.at) {
    const durations = new Map();
    for (const e of readHistory(dir, USUAL_DAYS, now)) {
      if (typeof e.command !== "string" || !e.acquired || e.reusedFrom !== undefined) continue;
      const ms = Date.parse(e.ended) - Date.parse(e.acquired);
      if (!Number.isFinite(ms) || ms < 0) continue;
      (durations.get(e.command) ?? durations.set(e.command, []).get(e.command)).push(ms);
    }
    const byCommand = new Map();
    for (const [cmd, list] of durations) {
      if (list.length < USUAL_MIN_RUNS) continue;
      list.sort((a, b) => a - b);
      const mid = list.length >> 1;
      byCommand.set(cmd, list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2);
    }
    c = { at: now, byCommand };
    usualCache.set(dir, c);
  }
  return c.byCommand.get(command);
}

/** `(h) => usual run time of h's command` for the history in `dir`, the `usualOf` of the wait lines. */
export const usualOfDir = (dir) => (h) => usualRunMs(dir, h?.command);

/**
 * `run <id> (pid N, cwd X), since HH:MM (running M min[, usual U min][, over its usual time]): <command>` for a lock holder (`unknown` for fields an
 * older lock file lacks). `opts.now` (default now) dates the age, `opts.usualMs` is the usual run time of the command; a non-finite `started` shows no age.
 */
export function holderText(h, opts = {}) {
  const now = opts.now ?? Date.now();
  let age = "";
  if (Number.isFinite(h.started)) {
    const run = now - h.started;
    const usual = Number.isFinite(opts.usualMs) && opts.usualMs > 0 ? opts.usualMs : undefined;
    age = ` (running ${minutes(Math.max(0, run))} min${usual === undefined ? "" : `, usual ${minutes(usual)} min`}${usual !== undefined && run > OVER_USUAL_FACTOR * usual ? ", over its usual time" : ""})`;
  }
  return `run ${h.id ?? "unknown"} (pid ${h.pid}, cwd ${h.cwd ?? "unknown"}), since ${hhmm(h.started)}${age}: ${h.command ?? "unknown"}`;
}

/** The text of every holder in `holders`, joined by "; "; `usualOf` maps a holder to its usual run time. */
const holdersText = (holders, usualOf) => holders.map((h) => holderText(h, { usualMs: usualOf?.(h) })).join("; ");

/** The wait line of a targeted run: `waiting for a targeted test slot (B of N busy), <place>; held by: <holder>; <holder>`. */
export function slotWaitLine(holders, slots, place, usualOf) {
  return `waiting for a targeted test slot (${holders.length} of ${slots} busy), ${place}; held by: ${holdersText(holders, usualOf)}`;
}

/** The wait line of a light run: `waiting for a light test slot (B of N busy), <place>; held by: <holder>; <holder>`. */
export function lightSlotWaitLine(holders, slots, place, usualOf) {
  return `waiting for a light test slot (${holders.length} of ${slots} busy), ${place}; held by: ${holdersText(holders, usualOf)}`;
}

const minutes = (ms) => Number((ms / 60_000).toFixed(1));

/**
 * Takes the lock (waiting while another live run holds it) and returns a release function; the holder touches the lock file every
 * `heartbeatMs`, and a lock whose heartbeat is older than `heartbeatStaleMs` (or whose pid is dead) is taken over; a lock without an
 * `id` (old format, no heartbeat) only when its `started` is older than `legacyMaxMs`. A wait line
 * names the holder and the queue position at the start, when the holder changes, and every `announceMs`; `onHolder(holder)` gets
 * each holder waited on. After `maxWaitMs` (unbounded when unset) without progress (the counter restarts whenever the holder
 * changes), or at the absolute `deadlineAt` (epoch ms), it throws LockWaitTimeout. `shouldStop()` is checked every poll: when true
 * the ticket is dropped and LockStopped is thrown. `id` and `command` go into the lock file.
 * Slot mode (`files` given): one queue feeds any free file; the wait line lists all holders (see `slotWaitLine`) and
 * `onHolder` gets the holder list (`light: true` words the wait line for the light lane, see `lightSlotWaitLine`); `file` names the queue (`<file>.queue`) and the takeover mutex.
 * With a `key` (same command = same key) a waiter first adopts a parked ticket of that key (same queue place) and, when the wait ends
 * at `parkAt` (epoch ms) or after `maxWaitMs` without progress, parks its ticket for `graceMs` and throws LockParked; the absolute
 * `deadlineAt` still drops it. `onDrop(reason)` is called for each stale ticket removed.
 */
export async function acquireLock(
  file,
  { files: slotFiles, light = false, pollMs = POLL_MS, stderr = process.stderr, maxWaitMs, deadlineAt, announceMs = 60_000, onHolder, shouldStop, id, command, heartbeatMs = HEARTBEAT_MS, heartbeatStaleMs = HEARTBEAT_STALE_MS, legacyMaxMs = 30 * 60_000, key, parkAt, graceMs = PARKED_STALE_MS, onDrop, historyDir } = {},
) {
  const usualOf = historyDir ? usualOfDir(historyDir) : undefined;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const slotMode = slotFiles !== undefined;
  const files = slotFiles ?? [file];
  // `started` is the moment the lock is taken, not when the wait began (old wrappers age a lock by it).
  const lockBody = () => JSON.stringify({ id, pid: process.pid, started: new Date().toISOString(), cwd: process.cwd(), command, host: os.hostname(), capMs: legacyMaxMs });
  let waitStart;
  let progressStart;
  let holderKey;
  let lastAnnounce = 0;
  let holder;
  let lastHolders = [];
  const queueDir = `${file}.queue`;
  let ticket = (key !== undefined && adoptTicket(queueDir, key, graceMs)) || writeTicket(queueDir, key);
  let parked = false;
  const dropTicket = () => parked || removeTicket(queueDir, ticket);
  const pollOpts = { key, graceMs, onDrop: (reason) => onDrop?.(reason) };
  process.once("exit", dropTicket);
  for (;;) {
    if (shouldStop?.()) {
      dropTicket();
      process.removeListener("exit", dropTicket);
      throw new LockStopped();
    }
    const q = pollQueue(queueDir, ticket, Date.now(), pollOpts);
    ticket = q.mine;
    if (q.first) {
      for (const f of files) {
        try {
          fs.writeFileSync(f, lockBody(), { flag: "wx" });
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
          continue;
        }
        if (dropTicket()) process.removeListener("exit", dropTicket);
        const beat = setInterval(() => {
          try {
            const t = new Date();
            fs.utimesSync(f, t, t);
          } catch {}
        }, heartbeatMs);
        beat.unref();
        let released = false;
        return () => {
          if (released) return; // the file may be a later lock of this process by now
          released = true;
          clearInterval(beat);
          const now = readLock(f);
          if (now?.pid === process.pid && now.id === id) fs.rmSync(f, { force: true });
        };
      }
      const stale = files.filter((f) => staleReason(f, heartbeatStaleMs, legacyMaxMs));
      if (stale.length) {
        // Takeovers are serialised by a short-lived mutex: staleness is re-checked while holding it, so a live lock that
        // another waiter created after our first check is never removed. A mutex older than 10 s counts as abandoned.
        const mutex = `${file}.takeover`;
        let held = false;
        try {
          fs.writeFileSync(mutex, String(process.pid), { flag: "wx" });
          held = true;
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
          try {
            if (Date.now() - fs.statSync(mutex).mtimeMs > 10_000) fs.rmSync(mutex, { force: true });
          } catch {}
        }
        if (held) {
          try {
            for (const f of stale) if (staleReason(f, heartbeatStaleMs, legacyMaxMs)) fs.rmSync(f, { force: true });
          } finally {
            fs.rmSync(mutex, { force: true });
          }
          continue;
        }
        await sleep(Math.min(pollMs, 50));
        continue;
      }
    }
    const now = Date.now();
    waitStart ??= now;
    progressStart ??= now;
    const place = `queue position ${q.position} of ${q.total}`;
    let seen = []; // the holders read in this pass
    if (slotMode) {
      const holders = files.map((f) => readLock(f)).filter(Boolean);
      seen = holders;
      if (holders.length) {
        holder = holders[0];
        onHolder?.(holders);
        const key = holders.map((h) => h.id ?? `pid ${h.pid} ${h.started}`).join(",");
        if (key !== holderKey || now - lastAnnounce >= announceMs) {
          if (holderKey !== undefined && key !== holderKey) progressStart = now;
          holderKey = key;
          stderr.write(`${(light ? lightSlotWaitLine : slotWaitLine)(holders, files.length, place, usualOf)}\n`);
          lastAnnounce = now;
        }
      }
      lastHolders = holders;
    } else {
      const info = readLock(file);
      if (info) {
        seen = [info];
        holder = info;
        onHolder?.(info);
        const key = info.id ?? `pid ${info.pid} ${info.started}`;
        if (key !== holderKey) {
          if (holderKey !== undefined) progressStart = now;
          holderKey = key;
          stderr.write(`waiting for the test lock held by ${holderText(info, { usualMs: usualOf?.(info) })}, ${place}\n`);
          lastAnnounce = now;
        } else if (now - lastAnnounce >= announceMs) {
          stderr.write(`still waiting for the test lock held by ${holderText(info, { usualMs: usualOf?.(info) })}, ${place}; waited ${minutes(now - waitStart)} min\n`);
          lastAnnounce = now;
        }
      }
    }
    // A holder we waited on is gone and a ticket is ahead of us: the queue moved (the head waiter is about to take the lock), which is progress.
    if (!seen.length && holderKey !== undefined && !q.first) progressStart = now;
    // A waiter (head waiter included) with a live holder known waits at least until that holder's legal end: its run cap (recorded in the lock as capMs; the waiter's own cap for a lock without it) plus the
    // heartbeat grace, after which it stops itself or is taken over as stale. Slot mode: the earliest end among the holders.
    // Only a holder with an id counts (it heartbeats, so it is a live run of this wrapper); an old-format lock without an id has no heartbeat and keeps the plain budget.
    const ends = seen.filter((h) => h.id !== undefined).map((h) => h.started + (h.capMs ?? legacyMaxMs) + heartbeatStaleMs);
    const holderLeft = ends.length ? Math.min(...ends) - now : -Infinity;
    const noProgressLeft = maxWaitMs === undefined ? Infinity : Math.max(maxWaitMs - (now - progressStart), holderLeft);
    const parkLeft = parkAt === undefined || key === undefined ? Infinity : parkAt - now;
    const deadlineLeft = deadlineAt === undefined ? Infinity : deadlineAt - now;
    const left = Math.min(noProgressLeft, parkLeft, deadlineLeft);
    if (left <= 0) {
      if (key !== undefined && deadlineLeft > 0 && parkTicket(queueDir, ticket, key)) {
        parked = true;
        process.removeListener("exit", dropTicket);
        throw new LockParked(q.position, q.total, parkLeft <= 0 ? "budget" : "no-progress", holder, now - progressStart);
      }
      dropTicket();
      process.removeListener("exit", dropTicket);
      throw new LockWaitTimeout(holder, now - progressStart, slotMode ? lastHolders : undefined);
    }
    await sleep(Math.min(pollMs, left));
  }
}

/** Positive finite seconds from a string, else undefined. */
function positiveNumber(v) {
  if (typeof v !== "string" || v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** The pid and parent pid of every process, [{pid, ppid}, ...], from `ps -A -o pid= -o ppid=`; undefined when ps fails. */
export function listProcesses(run = spawnSync) {
  try {
    const r = run("ps", ["-A", "-o", "pid=", "-o", "ppid="], { encoding: "utf8" });
    if (r.error || r.status !== 0 || typeof r.stdout !== "string") return undefined;
    const out = [];
    for (const line of r.stdout.split("\n")) {
      const m = line.trim().split(/\s+/).map(Number);
      if (m.length === 2 && Number.isInteger(m[0]) && Number.isInteger(m[1])) out.push({ pid: m[0], ppid: m[1] });
    }
    return out;
  } catch {
    return undefined;
  }
}

/** The pids of `root` and all its descendants in a process listing. */
function treeOf(root, procs) {
  const set = new Set([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const { pid, ppid } of procs) {
      if (set.has(ppid) && !set.has(pid)) {
        set.add(pid);
        grew = true;
      }
    }
  }
  return set;
}

/**
 * Stops `pid` and its descendants without a process group. POSIX: list processes, SIGTERM the tree, wait `graceMs`, list again
 * and SIGKILL the union of both listings unconditionally (a ps failure: the child only, with a note). Windows: taskkill /T /F.
 */
export async function killTree(pid, { platform = process.platform, spawnSync: run = spawnSync, kill = process.kill.bind(process), list = () => listProcesses(run), graceMs = 5000, stderr = process.stderr, env = process.env } = {}) {
  if (platform === "win32") {
    const taskkill = env.SystemRoot ? path.win32.join(env.SystemRoot, "System32", "taskkill.exe") : "taskkill";
    try {
      run(taskkill, ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    } catch {}
    return;
  }
  const signal = (pids, sig) => {
    for (const p of pids) {
      try {
        kill(p, sig);
      } catch {}
    }
  };
  const first = list();
  if (!first) stderr.write("foreman_test_run: could not list processes; stopping the main test process only\n");
  const targets = first ? treeOf(pid, first) : new Set([pid]);
  signal(targets, "SIGTERM");
  await sleep(graceMs);
  const second = list();
  const all = new Set(targets);
  if (second) for (const p of treeOf(pid, second)) all.add(p);
  signal(all, "SIGKILL");
}

const runsDirOf = (env) => path.join(path.dirname(lockPath(env)), "test-runs");
/** History, archives, done and kept dead records, and detached-run logs: next to test-runs, which keeps the live records and stop files. */
const historyDirOf = (env) => path.join(path.dirname(lockPath(env)), "test-history");
const RUN_ID = /^[a-z0-9-]+$/;
/** Generic mode logs: $FOREMAN_OUT/test-runs (readable by a child session), else <tmpdir>/pi-foreman-test-runs. */
const genericLogDirOf = (env) => (env.FOREMAN_OUT ? path.join(env.FOREMAN_OUT, "test-runs") : path.join(os.tmpdir(), "pi-foreman-test-runs"));
/** The log of run `id`: the generic log when it exists, else the one in the history dir. */
const logFileOf = (env, id) => {
  const g = path.join(genericLogDirOf(env), `${id}.log`);
  return fs.existsSync(g) ? g : path.join(historyDirOf(env), `${id}.log`);
};
/** The session variables a `--session-paths` run keeps in its command env. */
const SESSION_PATH_KEYS = ["FOREMAN_OUT", "FOREMAN_SCRATCH"];
const CONTROL_FLAGS = new Set(["--wait", "--stop", "--stop-cwd", "--stop-owner", "--stop-own", "--list", "--history"]);

/** The internal argv for the arguments after `--generic`: `[--detach] [--timeout <s>] [--targeted|--light] [--session-paths] [--node-test] -- <cmd...>` becomes `[--detach] [--timeout <s>] [--targeted|--light] --exec -- <cmd...>` (`--light` needs a command and excludes `--targeted`); `--targeted <node args and files...>` (no `--`) stays the node-mode targeted run; control flags pass through; undefined on a usage error. `--session-paths` is not part of the result: it sets `out.sessionPaths` (the run keeps FOREMAN_OUT and FOREMAN_SCRATCH in the command env; the main function checks the lane). `--node-test` (only with `--targeted` or `--light` and a command after `--`) sets `out.nodeTest`: the command is a node test run and gets the spawn guard; it is not part of the result either. */
export function genericArgs(a, out = {}) {
  if (CONTROL_FLAGS.has(a[0])) return a;
  let detach = false;
  let targeted = false;
  let light = false;
  let timeout;
  let i = 0;
  for (; i < a.length; i++) {
    if (a[i] === "--detach") detach = true;
    else if (a[i] === "--targeted") targeted = true;
    else if (a[i] === "--light") light = true;
    else if (a[i] === "--session-paths") out.sessionPaths = true;
    else if (a[i] === "--node-test") out.nodeTest = true;
    else if (a[i] === "--timeout" && i + 1 < a.length) timeout = a[++i];
    else break;
  }
  const rest = a.slice(i + 1);
  // `--node-test` marks the command as a node test run (spawn guard on): valid only in the targeted or light lane with a command after `--`
  if (out.nodeTest && !((targeted || light) && a[i] === "--" && rest.length)) return undefined;
  const lead = [...(detach ? ["--detach"] : []), ...(timeout !== undefined ? ["--timeout", timeout] : []), ...(targeted ? ["--targeted"] : []), ...(light ? ["--light"] : [])];
  if (light && (targeted || a[i] !== "--")) return undefined;
  if (a[i] === "--") return rest.length ? [...lead, "--exec", "--", ...rest] : undefined;
  return targeted && i < a.length ? [...lead, ...a.slice(i)] : undefined;
}

/** The record ({id, pid, ...}) of the live run with id `outer` that holds the lock or a slot (targeted or light); undefined when there is none, also when acquireLock would take the file over as stale. */
export function outerHolder(outer, env) {
  if (!RUN_ID.test(outer ?? "")) return undefined;
  for (const f of [lockPath(env), ...slotPaths(env), ...lightSlotPaths(env)]) {
    const info = readLock(f);
    if (info?.id === outer && !staleReason(f, HEARTBEAT_STALE_MS, Infinity)) return info;
  }
  return undefined;
}

/** Whether a live run with id `outer` holds the lock or a slot (see outerHolder). */
export function outerHolds(outer, env) {
  return outerHolder(outer, env) !== undefined;
}
const trunc = (t, n = 120) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const commandHashOf = (cmd, args) => createHash("sha256").update(JSON.stringify([cmd, ...args])).digest("hex");

/** Live run records sorted by start. Dead records are left out and cleaned up after keeping their id and log path if needed for wait. */
function liveRuns(env) {
  const dir = runsDirOf(env);
  const hdir = historyDirOf(env);
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json") && !n.endsWith(".done.json"));
  } catch {}
  for (const n of names) {
    const recordFile = path.join(dir, n);
    const rec = readJson(recordFile);
    if (!Number.isInteger(rec?.pid) || typeof rec.id !== "string" || !RUN_ID.test(rec.id)) continue;
    if (!pidAlive(rec.pid)) {
      try {
        const diedFile = path.join(hdir, `${rec.id}.died.json`);
        if (!fs.existsSync(path.join(hdir, `${rec.id}.done.json`)) && !fs.existsSync(diedFile)) {
          fs.mkdirSync(hdir, { recursive: true });
          // Publish a complete record before deleting the live one; each sweeper has its own temp file.
          const tmp = `${diedFile}.${process.pid}.tmp`;
          try {
            fs.writeFileSync(tmp, JSON.stringify({ id: rec.id, log: rec.log }));
            fs.renameSync(tmp, diedFile);
          } finally {
            fs.rmSync(tmp, { force: true });
          }
        }
        fs.rmSync(recordFile, { force: true });
        fs.rmSync(path.join(dir, `${rec.id}.stop`), { force: true });
      } catch {} // Keep the live record if publication failed (e.g. a Windows sharing error); a later sweep can retry.
      continue;
    }
    out.push(rec);
  }
  return out.sort((a, b) => (a.started < b.started ? -1 : a.started > b.started ? 1 : 0));
}

/** sha1 over HEAD, the diff against HEAD, the name and content of every untracked, not ignored file of the whole checkout, and the same for each submodule (its recorded and checked-out commit, diff, untracked files; nested ones too). Every name and content is hashed behind its byte length, so two different lists cannot give the same bytes. "" (never reused) outside a git checkout, on any git failure, after TREE_CAP_MS, and whenever the key cannot vouch for the code: a file marked assume-unchanged or skip-worktree (git hides its edits), an untracked folder (an embedded repository), an untracked file that cannot be read or is not a plain file or link, a submodule that is not initialised but whose folder holds entries. The diff runs without external diff drivers and textconv filters. */
export function treeKey(cwd, capMs = TREE_CAP_MS, co = checkoutOf(cwd)) {
  try {
    const end = Date.now() + capMs;
    const git = (dir, args) => {
      const left = end - Date.now();
      if (left <= 0) throw new Error("tree key timed out");
      const r = spawnSync("git", ["--no-optional-locks", ...args], { cwd: dir, timeout: left, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
      if (r.error || r.status !== 0) throw new Error("git failed");
      return r.stdout;
    };
    if (!co?.head) throw new Error("no HEAD");
    const { top } = co;
    const hash = createHash("sha1");
    /** Adds `data` (string or Buffer) behind its byte length. */
    const put = (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      const len = Buffer.alloc(8);
      len.writeBigUInt64BE(BigInt(buf.length));
      hash.update(len);
      hash.update(buf);
    };
    /** The diff, the untracked files and the submodules of the checkout in `dir`, which is `top` or a submodule below it. */
    const hashCheckout = (dir) => {
      put(git(dir, ["diff", "HEAD", "--binary", "--no-ext-diff", "--no-textconv"]));
      // one listing for the tag (-v: a lower-case letter or S hides edits) and the mode (-s: 160000 is a submodule); a line reads `<tag> <mode> <sha> <stage>\t<path>`
      const listed = git(dir, ["ls-files", "-v", "-s", "-z"]).toString("utf8").split("\0");
      for (const line of listed) {
        if (line && (/^[a-z]/.test(line) || line.startsWith("S "))) throw new Error("hidden edits");
      }
      const untracked = git(dir, ["ls-files", "--others", "--exclude-standard", "-z"]).toString("utf8").split("\0").filter(Boolean);
      for (const f of untracked) {
        const full = path.join(dir, f);
        const st = fs.lstatSync(full);
        put(f);
        // A type tag per entry, so a link to "x" and a file that holds "lx" never give the same bytes.
        if (st.isSymbolicLink()) {
          put("symlink");
          put(fs.readlinkSync(full));
        } else if (st.isFile()) {
          put("file");
          put(fs.readFileSync(full));
        }
        else throw new Error("untracked entry that is not a file");
      }
      const gitlinks = listed.filter((l) => l.slice(2).startsWith("160000 "));
      for (const l of gitlinks) {
        const m = /^. 160000 (\S+) \d\t([\s\S]*)$/.exec(l);
        if (!m) throw new Error("unreadable submodule entry");
        const subDir = path.join(dir, m[2]);
        put(m[2]);
        put(m[1]);
        if (!fs.existsSync(path.join(subDir, ".git"))) {
          let entries = [];
          try {
            entries = fs.readdirSync(subDir);
          } catch (e) {
            if (e?.code !== "ENOENT") throw e;
          }
          if (entries.length) throw new Error("files in a submodule folder that is not initialised");
          put("uninitialised");
          continue;
        }
        put(git(subDir, ["rev-parse", "HEAD"]));
        hashCheckout(subDir);
      }
    };
    put(co.head);
    hashCheckout(top);
    return hash.digest("hex");
  } catch {
    return "";
  }
}

const TOOLCHAIN_ENV_SUFFIXES = ["_HOME", "_OPTS", "_OPTIONS", "FLAGS", "ENV_VERSION"];
const TOOLCHAIN_ENV_PREFIXES = ["NODE_", "NPM_CONFIG_", "CARGO_", "RUSTUP_", "PYTHON", "JAVA"];
const TOOLCHAIN_ENV_NAMES = new Set(["VIRTUAL_ENV", "CONDA_PREFIX", "CONDA_DEFAULT_ENV", "PI_FOREMAN_PYTHON", "GOROOT", "GOPATH", "GOOS", "GOARCH", "GOWORK", "GOEXPERIMENT", "CGO_ENABLED", "DOTNET_ROOT", "RUSTC", "RUSTC_WRAPPER", "MAVEN_ARGS", "BUNDLE_GEMFILE", "UV_PYTHON"]);
/** Install records below node_modules/, in this order: the first that exists is hashed. Each lists the installed package versions: npm's hidden lockfile (.package-lock.json), pnpm's current lockfile (.pnpm/lock.yaml), yarn berry's .yarn-state.yml and yarn classic's .yarn-integrity. */
const INSTALL_RECORDS = [".package-lock.json", ".pnpm/lock.yaml", ".yarn-state.yml", ".yarn-integrity"];
/** Toolchain config files that the tools find by searching upward from the working folder. */
const TOOLCHAIN_FILES = ["go.work", "rust-toolchain", "rust-toolchain.toml", ".cargo/config", ".cargo/config.toml", "global.json", "Directory.Build.props", "Directory.Build.targets", "Directory.Packages.props", "NuGet.Config", "nuget.config", ".python-version", ".tool-versions", "mise.toml", ".mise.toml", "mise.local.toml", ".nvmrc", ".node-version", ".java-version", ".sdkmanrc", ".npmrc"];
const IGNORED_CAP = 50;

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** The toolchain settings of `env` (session variables removed) as sorted [name, value] pairs: names by pattern plus the explicit names. */
function toolchainEnv(env) {
  const clean = withoutSessionEnv(env);
  return Object.keys(clean)
    .filter((k) => TOOLCHAIN_ENV_NAMES.has(k) || k.includes("TOOLCHAIN") || TOOLCHAIN_ENV_SUFFIXES.some((s) => k.endsWith(s)) || TOOLCHAIN_ENV_PREFIXES.some((p) => k.startsWith(p)))
    .sort()
    .map((k) => [k, clean[k]]);
}

/** The file that `spawn(word, [], { cwd, env, shell: false })` starts, or undefined. POSIX (execvp): a word with a "/" is taken against `cwd`, else the first executable file of that name in the PATH folders in order (an empty folder is `cwd`; no PATH means /usr/bin:/bin).
 * Windows (libuv src/win/process.c search_path): PATH is the first env entry named path in any case; a word with a separator (\, / or :) is taken against `cwd`, else `cwd` is tried first and then each PATH folder (separator ;, quotes stripped, empty entries skipped); in each place the name as given only when it has an extension (a dot that is not the last character), then with .com appended, then .exe; PATHEXT is not used, so a .cmd or an extensionless script never resolves. */
export function resolveProgram(word, cwd, env, platform = process.platform) {
  if (typeof word !== "string" || word === "") return undefined;
  const win = platform === "win32";
  const isFile = (p) => {
    try {
      if (!fs.statSync(p).isFile()) return false;
      if (!win) fs.accessSync(p, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (!win) {
    if (word.includes("/")) {
      const p = path.resolve(cwd, word);
      return isFile(p) ? p : undefined;
    }
    for (const dir of (env.PATH ?? "/usr/bin:/bin").split(":")) {
      const p = path.resolve(cwd, dir === "" ? "." : dir, word);
      if (isFile(p)) return p;
    }
    return undefined;
  }
  if (word === ".") return undefined;
  const base = word.slice(Math.max(word.lastIndexOf("\\"), word.lastIndexOf("/"), word.lastIndexOf(":")) + 1);
  const dot = base.indexOf(".");
  const hasExt = dot >= 0 && dot < base.length - 1;
  const tryDir = (dir) => {
    const stem = path.resolve(cwd, dir, word);
    for (const ext of hasExt ? ["", ".com", ".exe"] : [".com", ".exe"]) {
      const p = ext && stem.endsWith(".") ? `${stem}${ext.slice(1)}` : `${stem}${ext}`;
      if (isFile(p)) return p;
    }
    return undefined;
  };
  if (/[\\/:]/.test(word)) return tryDir("");
  if (env.NoDefaultCurrentDirectoryInExePath === undefined) {
    const p = tryDir("");
    if (p) return p;
  }
  const key = Object.keys(env).sort().find((k) => k.toLowerCase() === "path");
  for (let dir of (env[key] ?? process.env.PATH ?? "").split(";")) {
    if (/^["']/.test(dir)) dir = dir.slice(1);
    if (/["']$/.test(dir)) dir = dir.slice(0, -1);
    if (dir === "") continue;
    const p = tryDir(dir);
    if (p) return p;
  }
  return undefined;
}

/** {top, common, prefix, head} of the checkout of `cwd` (git's top, the common git dir, the prefix of `cwd` below the top, HEAD; head is undefined in a checkout without a commit), or undefined outside a checkout. One git call (a second one only when HEAD does not resolve); a start takes it once and hands it to treeKey, runIdentity and ignoredEntries. */
export function checkoutOf(cwd) {
  const ask = (...extra) => spawnSync("git", ["--no-optional-locks", "rev-parse", "--git-common-dir", "--show-prefix", "--show-toplevel", ...extra], { cwd, encoding: "utf8", timeout: 10_000, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  let r = ask("HEAD");
  const withHead = !r.error && r.status === 0;
  if (!withHead) r = ask();
  if (r.error || r.status !== 0) return undefined;
  const [common, prefix, top, head] = r.stdout.split("\n");
  return common && top ? { top, common, prefix: prefix ?? "", head: withHead && head ? head : undefined } : undefined;
}

/** The started program as data for the setup key: [hit path, real path, size, mtime] with paths relative to `top` when inside it (else absolute); size and mtime are left out for a file git tracks and for one under node_modules/ that has an install record (those differ per working copy and are covered elsewhere). Undefined when `word` does not resolve. */
function programRecord(word, cwd, env, top, hasRecord) {
  const hit = resolveProgram(word, cwd, env);
  if (!hit) return undefined;
  const real = fs.realpathSync.native(hit);
  const rel = (p) => {
    const r = path.relative(top, p);
    return r && !r.startsWith("..") && !path.isAbsolute(r) ? r.split(path.sep).join("/") : p;
  };
  const realRel = rel(real);
  const inside = realRel !== real;
  const tracked = inside && spawnSync("git", ["--no-optional-locks", "--literal-pathspecs", "ls-files", "-z", "--", realRel], { cwd: top, encoding: "utf8", timeout: 10_000, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).stdout.length > 0;
  if (tracked || (hasRecord && realRel.startsWith("node_modules/"))) return [rel(hit), realRel];
  const st = fs.statSync(real);
  return [rel(hit), realRel, st.size, Math.floor(st.mtimeMs)];
}

/** The name of the install record in <top>/node_modules, and its sha256 ("" when none exists). */
function installRecord(top) {
  for (const name of INSTALL_RECORDS) {
    try {
      return [name, sha256(fs.readFileSync(path.join(top, "node_modules", name)))];
    } catch {}
  }
  return ["", ""];
}

/** {repo, prefix, envKey} of a run of `program` (default: this Node) in `cwd` (see the header comment); every field "" when git fails or the setup cannot be read, which never matches. */
export function runIdentity(cwd, env = process.env, program = process.execPath, co = checkoutOf(cwd)) {
  const none = { repo: "", prefix: "", envKey: "" };
  try {
    if (!co) return none;
    // git prints the top in its long, real form (on Windows `runneradmin`, never `RUNNER~1`), while `cwd` may be a link or a short name: both go through the same real path, else paths below `cwd` never read as inside `top` and a working copy's own folder lands in the key.
    const { prefix } = co;
    const top = nativeRealPath(co.top);
    cwd = nativeRealPath(cwd);
    const repo = repoKeyPath(path.resolve(cwd, co.common));
    const record = installRecord(top);
    const started = programRecord(program, cwd, env, top, record[0] !== "");
    if (!started) return { repo, prefix, envKey: "" };
    const configs = [];
    for (const dir of new Set([cwd, ...ancestors(top)])) {
      for (const name of TOOLCHAIN_FILES) {
        try {
          const file = path.join(dir, name);
          const rel = path.relative(top, file);
          configs.push([rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.split(path.sep).join("/") : file, sha256(fs.readFileSync(file))]);
        } catch {}
      }
    }
    const envKey = sha256(JSON.stringify([process.version, process.platform, process.arch, toolchainEnv(env), record[0] ? record : "absent", configs, started]));
    return { repo, prefix, envKey };
  } catch {
    return none;
  }
}

/** The real path of `p` as the file system reports it (symlinks resolved, the case stored on disk), or `p` when it cannot be resolved. */
function nativeRealPath(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/** `dir` and every folder above it up to the file system root. */
function ancestors(dir) {
  const out = [];
  for (let d = dir; ; d = path.dirname(d)) {
    out.push(d);
    if (path.dirname(d) === d) return out;
  }
}

/** The ignored entries of the checkout of `cwd`, as `git ls-files --others --ignored --exclude-standard --directory` prints them (sorted; an ignored folder is one path such as `target/`, a symlink has no slash), at most IGNORED_CAP then `+N more`; `node_modules` carries its install record: `node_modules/ (record: <file>)` or `(no record)`. null on any failure. */
export function ignoredEntries(cwd, co = checkoutOf(cwd)) {
  try {
    if (!co) return null;
    const r = spawnSync("git", ["--no-optional-locks", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], { cwd: co.top, encoding: "utf8", timeout: 20_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
    if (r.error || r.status !== 0) return null;
    const label = installRecord(co.top)[0];
    const all = r.stdout
      .split("\0")
      .filter(Boolean)
      .sort()
      .map((p) => (p === "node_modules/" || p === "node_modules" ? `${p} (${label ? `record: ${label}` : "no record"})` : p));
    return all.length > IGNORED_CAP ? [...all.slice(0, IGNORED_CAP), `+${all.length - IGNORED_CAP} more`] : all;
  } catch {
    return null;
  }
}

/** The second reuse line and the history fields for a pass found in the folder `from` whose ignored list was `there`, requested with `here`: {line, onlyThere, onlyHere, inBoth, capped} (`+N more` markers are never compared; the three arrays null when either list is unknown). */
export function ignoredComparison(from, there, here) {
  const known = Array.isArray(there) && Array.isArray(here);
  const marker = /^\+\d+ more$/;
  const real = (l) => l.filter((p) => !marker.test(p));
  const capped = known && (real(there).length !== there.length || real(here).length !== here.length);
  const t = known ? real(there) : null;
  const h = known ? real(here) : null;
  const onlyThere = known ? t.filter((p) => !h.includes(p)) : null;
  const onlyHere = known ? h.filter((p) => !t.includes(p)) : null;
  const inBoth = known ? h.filter((p) => t.includes(p)) : null;
  const part = (l) => (l === null ? "unknown" : l.length === 0 ? "none" : l.length > 10 ? `${l.slice(0, 10).join(", ")}, +${l.length - 10} more` : l.join(", "));
  const line = `from ${from}; ignored only there: ${part(onlyThere)}; only here: ${part(onlyHere)}; in both: ${part(inBoth)}${capped ? "; lists capped, comparison incomplete" : ""}`;
  return { line, onlyThere, onlyHere, inBoth, capped };
}

const HISTORY_FILE = "history.jsonl";
// Groups: the base-36 time, the pid, the rotation counter (absent for the first archive of a millisecond).
const ARCHIVE_NAME = /^history-([a-z0-9]+)-\d+(?:-(\d+))?\.jsonl$/;

/** Appends one JSON line to <dir>/history.jsonl (foreman_test_groups.mjs appendLine: one write per line; over `maxBytes` the file is first renamed to a unique archive name and archives beyond the newest `keep` are deleted). Never throws. */
export function appendHistory(dir, entry, { maxBytes = HISTORY_MAX_BYTES, keep = HISTORY_ARCHIVES } = {}) {
  appendLine(path.join(dir, HISTORY_FILE), entry, { maxBytes, archives: keep, stem: "history" });
}

/** The history entries of the last `days` days (by `ended`) from history.jsonl and the archives in `dir`; unreadable files and lines are skipped. */
export function readHistory(dir, days, now = Date.now()) {
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n === HISTORY_FILE || ARCHIVE_NAME.test(n));
  } catch {}
  for (const n of names) {
    let text;
    try {
      text = fs.readFileSync(path.join(dir, n), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      try {
        const e = JSON.parse(line);
        if (e && Date.parse(e.ended) >= now - days * 86_400_000) out.push(e);
      } catch {}
    }
  }
  return out;
}

const percentile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : undefined);
const secs = (ms) => (ms === undefined ? "-" : `${(ms / 1000).toFixed(1)} s`);

/** Whether an earlier passing run may be reused: FOREMAN_TEST_REUSE=0 never, =1 always, else not under a truthy CI. */
export function reuseEnabled(env = process.env) {
  if (env.FOREMAN_TEST_REUSE === "0") return false;
  if (env.FOREMAN_TEST_REUSE === "1") return true;
  const ci = (env.CI ?? "").toLowerCase();
  return ci === "" || ci === "0" || ci === "false";
}

/** The newest history entry of `dir` that a run with `want` {commandHash, repo, prefix, envKey, mode, kind, tree} may reuse (see the header comment), or undefined. */
export function findReusable(dir, want, { hours = 24, now = Date.now() } = {}) {
  if (!want.tree || !want.repo || !want.envKey) return undefined;
  const hit = readHistory(dir, hours / 24, now).filter(
    (e) =>
      e.commandHash === want.commandHash &&
      e.mode === want.mode &&
      e.kind === want.kind &&
      e.exit === 0 &&
      e.reusedFrom === undefined &&
      e.repo === want.repo &&
      e.prefix === want.prefix &&
      e.envKey === want.envKey &&
      typeof e.id === "string" &&
      RUN_ID.test(e.id) &&
      e.treeStart === want.tree &&
      e.tree === want.tree,
  );
  return hit.sort((a, b) => Date.parse(b.ended) - Date.parse(a.ended))[0];
}

/** The `--history` lines for `entries`, one per mode and kind; reuse lines (reusedFrom) are counted in an extra `reused` line and kept out of the figures. */
export function historyLines(entries) {
  const groups = new Map();
  const reused = new Map();
  for (const e of entries) {
    const key = `${e.mode} ${e.kind}`;
    if (e.reusedFrom !== undefined) {
      reused.set(key, (reused.get(key) ?? 0) + 1);
      if (!groups.has(key)) groups.set(key, []);
      continue;
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const lines = [];
  for (const [key, es] of [...groups].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (!es.length) {
      lines.push(`${key}: reused ${reused.get(key)}`);
      continue;
    }
    const waits = [];
    const runs = [];
    let queued124 = 0;
    for (const e of es) {
      const enq = Date.parse(e.enqueued);
      const acq = e.acquired ? Date.parse(e.acquired) : undefined;
      const end = Date.parse(e.ended);
      const wait = (acq ?? end) - enq;
      if (wait > WAITED_MS) waits.push(wait);
      if (acq !== undefined) runs.push(end - acq);
      if (e.exit === 124 && acq === undefined) queued124++;
    }
    waits.sort((a, b) => a - b);
    runs.sort((a, b) => a - b);
    const n = (code) => es.filter((e) => e.exit === code).length;
    const running124 = n(124) - queued124;
    const changedDuring = es.filter((e) => e.changedDuringRun === true).length;
    lines.push(
      `${key}: runs ${es.length}; waited ${waits.length} (wait median ${secs(percentile(waits, 50))}, p90 ${secs(percentile(waits, 90))}, max ${secs(waits[waits.length - 1])}); exit 75 ${n(75)}; exit 124 queued ${queued124}, running ${running124}; exit 130 ${n(130)}; run median ${secs(percentile(runs, 50))}, p90 ${secs(percentile(runs, 90))}${changedDuring ? `; changed during run ${changedDuring}` : ""}`,
    );
    if (reused.get(key)) lines.push(`${key}: reused ${reused.get(key)}`);
  }
  return lines;
}

/** Prints the reuse line of the run `src`, appends the reuse history line `entry` and returns 0. */
function reportReuse(historyDir, src, entry, env = process.env) {
  const log = logFileOf(env, src.id);
  process.stdout.write(`foreman_test_run: reused run ${src.id} (passed, same code, ended ${src.ended})\n`);
  // a pass from another folder: the reviewer judges the ignored entries of both (see ignoredComparison); the same folder prints nothing more
  const there = typeof src.cwd === "string" ? src.cwd : undefined;
  let more = {};
  if (there === undefined || repoKeyPath(there) !== repoKeyPath(entry.cwd)) {
    const c = ignoredComparison(there ?? "unknown", src.ignored, entry.ignored);
    process.stdout.write(`${c.line}\n`);
    more = { from: there ?? "unknown", onlyThere: c.onlyThere, onlyHere: c.onlyHere, inBoth: c.inBoth, capped: c.capped };
  }
  if (fs.existsSync(log)) process.stdout.write(`foreman_test_run: log ${log}\n`);
  appendHistory(historyDir, { ...entry, ...more, ended: new Date().toISOString(), exit: 0, reusedFrom: src.id });
  return 0;
}

const CHANGES_FILE = "changes.jsonl";
const CHANGES_MAX_BYTES = 4 * 1024 * 1024;
const CHANGES_ARCHIVES = 2;

/**
 * The test-group facts of a full-suite run (foreman_test_groups.mjs): {fields, row}. `fields` go into the history line (head, dirty, base, mergeBase, changedTotal, wouldSelect, selectAllReason,
 * group, mapError, changedError); `row` (null outside a checkout) is the changes.jsonl row without id and ended. The changed paths come from git only, at the checkout top, within one shared
 * 10 s budget; the base branch is the handoff FOREMAN_TEST_BASE_BRANCH of test_run (safety.ops.baseBranch), else the remote default branch. `procs` holds the running git children with their budget timers, for the caller's abort. Never throws; never changes the run.
 */
async function groupFacts(checkout, env, command, procs = new Map(), aborted = () => false) {
  if (!checkout) return { fields: { changedError: "not a git checkout" }, row: null };
  const fields = {};
  try {
    if (checkout.head) fields.head = checkout.head;
    const m = readMapFile(checkout.top);
    if (m.error) {
      fields.mapError = m.error.slice(0, 200);
      process.stderr.write(`foreman_test_run: test group map ${MAP_FILE} ignored: ${fields.mapError}\n`);
    }
    const map = m.map ?? null;
    const group = groupOfCommand(map, command);
    if (group) fields.group = group;
    const deadline = Date.now() + GIT_BUDGET_MS;
    let failure = "";
    const git = async (args) => {
      const left = deadline - Date.now();
      if (left <= 0) {
        failure ||= "timed out";
        return null;
      }
      if (aborted()) return null;
      return await new Promise((resolve) => {
        let out = "";
        let over = false;
        let child;
        const timer = setTimeout(() => {
          failure ||= "timed out";
          child?.kill();
          child?.stdout.destroy();
          resolve(null);
        }, left);
        try {
          child = spawn("git", ["--no-optional-locks", "-c", "core.quotepath=off", ...args], { cwd: checkout.top, stdio: ["ignore", "pipe", "ignore"], windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
        } catch (e) {
          clearTimeout(timer);
          failure ||= String(e?.code ?? e?.message).slice(0, 60);
          resolve(null);
          return;
        }
        procs.set(child, timer);
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (d) => {
          out += d;
          if (out.length > GIT_MAX_BUFFER && !over) {
            over = true;
            failure ||= "ENOBUFS";
            child.kill();
          }
        });
        child.on("error", (e) => {
          failure ||= String(e.code ?? e.message).slice(0, 60);
          clearTimeout(timer);
          procs.delete(child);
          resolve(null);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          procs.delete(child);
          resolve(!over && code === 0 ? out : null);
        });
      });
    };
    const r = await changedFromBase(git, env.FOREMAN_TEST_BASE_BRANCH || null);
    if ("error" in r) {
      fields.changedError = failure ? `git ${failure} (budget ${GIT_BUDGET_MS / 1000} s)` : r.error;
      return { fields, row: { changedPaths: null, changedTotal: null, selectAllBy: [] } };
    }
    const rec = pathsRecord(r.paths);
    const sel = selectGroups(map, r.paths, deadline);
    Object.assign(fields, { dirty: r.dirty, base: r.base, mergeBase: r.mergeBase, changedTotal: rec.changedTotal, wouldSelect: sel.wouldSelect });
    if (sel.selectAllReason) fields.selectAllReason = sel.selectAllReason;
    if (sel.selectError) fields.selectError = sel.selectError;
    return { fields, row: { ...rec, selectAllBy: sel.selectAllBy } };
  } catch (e) {
    fields.changedError = String(e?.message ?? e).slice(0, 200);
    return { fields, row: null };
  }
}

/** The program a run of `argv` (leading --timeout <s> and lane flag allowed) starts: the first word of an --exec command, else this Node. */
function programOf(argv) {
  let a = argv[0] === "--timeout" ? argv.slice(2) : argv;
  if (a[0] === "--targeted" || a[0] === "--light") a = a.slice(1);
  if (a[0] !== "--exec") return process.execPath;
  return (a[1] === "--" ? a[2] : a[1]) ?? process.execPath;
}

const NO_IDENTITY = { repo: "", prefix: "", envKey: "" };
/** The identity a detached launcher handed over in FOREMAN_TEST_IDENTITY: undefined when absent, NO_IDENTITY when it does not parse strictly. */
function handedIdentity(v) {
  if (v === undefined) return undefined;
  try {
    const o = JSON.parse(v);
    if (o && typeof o === "object" && !Array.isArray(o) && typeof o.repo === "string" && typeof o.prefix === "string" && typeof o.envKey === "string" && (o.envKey === "" || /^[0-9a-f]{64}$/.test(o.envKey))) return { repo: o.repo, prefix: o.prefix, envKey: o.envKey };
  } catch {}
  return NO_IDENTITY;
}
/** The ignored list handed over in FOREMAN_TEST_IGNORED: undefined when absent, null when it does not parse strictly (or the launcher's listing failed). */
function handedIgnored(v) {
  if (v === undefined) return undefined;
  try {
    const l = JSON.parse(v);
    if (Array.isArray(l) && l.length <= IGNORED_CAP + 1 && l.every((p) => typeof p === "string")) return l;
  } catch {}
  return null;
}

const reuseHours = (env) => (Number(env.FOREMAN_TEST_REUSE_HOURS) > 0 ? Number(env.FOREMAN_TEST_REUSE_HOURS) : 24);

/** Removes done files, kept dead records and logs older than SWEEP_MS from `dir`. */
function sweepRunsDir(dir, now = Date.now()) {
  try {
    for (const n of fs.readdirSync(dir)) {
      if (!n.endsWith(".done.json") && !n.endsWith(".died.json") && !n.endsWith(".log")) continue;
      try {
        if (now - fs.statSync(path.join(dir, n)).mtimeMs > SWEEP_MS) fs.rmSync(path.join(dir, n), { force: true });
      } catch {}
    }
  } catch {}
}

const tailLines = (file, n = LOG_TAIL_LINES) => {
  try {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-n);
  } catch {
    return [];
  }
};

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** The queue place and lock holder of a waiting run's record: "position X of Y, lock held by <holder>" (pieces missing when unknown). */
function queueText(env, rec) {
  const lock = lockPath(env);
  const dirs = rec.mode === "light" ? [path.join(path.dirname(lock), "test-light-slots.queue")] : rec.mode === "targeted" ? [path.join(path.dirname(lock), "test-slots.queue")] : [`${lock}.queue`];
  const parts = [];
  try {
    const names = fs.readdirSync(dirs[0]).filter((n) => TICKET_NAME.test(n)).sort();
    const mine = names.findIndex((n) => ticketPid(n, readTicket(dirs[0], n) ?? {}) === rec.pid);
    if (mine >= 0) parts.push(`position ${mine + 1} of ${names.length}`);
  } catch {}
  const holders = (rec.mode === "light" ? lightSlotPaths(env) : rec.mode === "targeted" ? slotPaths(env) : [lock]).map((f) => readLock(f)).filter(Boolean);
  if (holders.length) parts.push(`${rec.mode === "light" ? "light slots" : rec.mode === "targeted" ? "slots" : "lock"} held by ${holdersText(holders, usualOfDir(historyDirOf(env)))}`);
  return parts.length ? `, ${parts.join(", ")}` : "";
}

/** `--wait <id> [--max <s>]`: polls the run and prints its state line; returns the exit code (the run's exit when done, else 3 pending, 1 died, 2 unknown or bad arguments). */
async function waitRun(argv, env) {
  const id = argv[1];
  const usage = "usage: foreman_test_run.mjs --wait <id> [--max <s>]\n";
  if (!id || !RUN_ID.test(id)) {
    process.stderr.write(usage);
    return 2;
  }
  let maxS = WAIT_DEFAULT_S;
  if (argv.length > 2) {
    const m = argv[2] === "--max" && argv.length === 4 ? positiveNumber(argv[3]) : undefined;
    if (m === undefined) {
      process.stderr.write(usage);
      return 2;
    }
    maxS = Math.min(m, WAIT_CAP_S);
  }
  const hdir = historyDirOf(env);
  const doneFile = path.join(hdir, `${id}.done.json`);
  const diedFile = path.join(hdir, `${id}.died.json`);
  const recFile = path.join(runsDirOf(env), `${id}.json`);
  // The recorded path works across sessions; the usual places cover older records and logs without a record yet.
  const logOf = (...records) => {
    for (const rec of records) {
      if (typeof rec?.log === "string" && fs.existsSync(rec.log)) return rec.log;
    }
    const log = logFileOf(env, id);
    return fs.existsSync(log) ? log : undefined;
  };
  const showLog = (log, tail = false) => {
    const lines = log && tail ? tailLines(log) : [];
    if (!log || !fs.existsSync(log)) {
      process.stdout.write("foreman_test_run: no log file for this run\n");
      return false;
    }
    process.stdout.write(`foreman_test_run: log ${log}\n`);
    for (const l of lines) process.stdout.write(`${l}\n`);
    return true;
  };
  const say = (state) => process.stdout.write(`foreman_test_run: run ${id} ${state}\n`);
  const end = Date.now() + maxS * 1000;
  for (;;) {
    // Both the worker and the sweeper publish the successor before removing the live record.
    const rec = readJson(recFile);
    const dead = readJson(diedFile);
    const done = readJson(doneFile);
    if (done && Number.isInteger(done.exit)) {
      showLog(logOf(done, rec, dead), true);
      say(`done, exit ${done.exit}, waited ${minutes(done.waitedMs ?? 0)} min, ran ${Math.round((done.ranMs ?? 0) / 1000)} s${done.changedDuringRun === true ? ", files changed during the run (not reused)" : ""}`);
      return done.exit;
    }
    let state;
    let died = Boolean(dead);
    if (!died && rec && Number.isInteger(rec.pid)) {
      if (pidAlive(rec.pid)) {
        state =
          rec.state === "waiting"
            ? `queued${queueText(env, rec)}`
            : Number.isFinite(Date.parse(rec.acquired))
              ? `running for ${minutes(Date.now() - Date.parse(rec.acquired))} min (queued ${minutes(Date.parse(rec.acquired) - Date.parse(rec.started))} min)`
              : `running for ${minutes(Date.now() - Date.parse(rec.started))} min`;
      } else died = !fs.existsSync(doneFile);
    } else if (!died && !fs.existsSync(doneFile)) {
      const log = logOf(rec);
      let logAge;
      try {
        if (log) logAge = Date.now() - fs.statSync(log).mtimeMs;
      } catch {}
      if (logAge === undefined) {
        say("unknown run");
        return 2;
      }
      if (logAge < LOG_FRESH_MS) state = "starting";
      else died = true;
    }
    if (died && !fs.existsSync(doneFile)) {
      const hasLog = showLog(logOf(dead, rec), true);
      say(`died: no done file and the run is gone${hasLog ? "; see the log above" : ""}`);
      return 1;
    }
    if (Date.now() >= end) {
      // the deadline holds on every pass: with no settled state (no valid done file, a record that is gone or its pid dead) the answer is "ask again"
      showLog(logOf(rec, dead, done));
      say(state ?? `unsettled (no valid done file, record ${fs.existsSync(recFile) ? "present" : "gone"})`);
      return 3;
    }
    await sleep(Math.min(WAIT_POLL_MS, Math.max(0, end - Date.now())) || WAIT_POLL_MS);
  }
}

/** `--history [--days N]`: prints the figures of the last N days (default 7). */
function historyCommand(argv, env) {
  let days = 7;
  if (argv.length > 1) {
    const d = argv[1] === "--days" && argv.length === 3 ? positiveNumber(argv[2]) : undefined;
    if (d === undefined) {
      process.stderr.write("usage: foreman_test_run.mjs --history [--days N]\n");
      return 2;
    }
    days = d;
  }
  const lines = historyLines(readHistory(historyDirOf(env), days));
  process.stdout.write(lines.length ? `${lines.join("\n")}\n` : `no runs in the last ${days} days\n`);
  return 0;
}

const runLine = (r) => `run ${r.id} (pid ${r.pid}, cwd ${r.cwd}), ${r.state}, since ${hhmm(Date.parse(r.started))}: ${r.command}`;

/** Writes the stop file of each run and waits up to STOP_WAIT_MS for their records to vanish; prints one line per run unless `quiet`; returns {stopped, still} (run ids). A run whose done file says it ended otherwise before it saw the request is in neither list. */
async function stopRuns(env, recs, { quiet = false } = {}) {
  const dir = runsDirOf(env);
  for (const r of recs) fs.writeFileSync(path.join(dir, `${r.id}.stop`), "");
  const end = Date.now() + STOP_WAIT_MS;
  let left = recs;
  while (left.length && Date.now() < end) {
    await sleep(100);
    left = left.filter((r) => fs.existsSync(path.join(dir, `${r.id}.json`)) && pidAlive(r.pid));
  }
  const endedBefore = new Map(); // id -> exit code; a run without a readable done file (a crash) counts as stopped
  for (const r of recs) {
    if (left.includes(r)) continue;
    fs.rmSync(path.join(dir, `${r.id}.stop`), { force: true });
    const done = readJson(path.join(historyDirOf(env), `${r.id}.done.json`));
    if (Number.isInteger(done?.exit) && done.stopped !== true) endedBefore.set(r.id, done.exit);
  }
  if (!quiet) {
    for (const r of recs) {
      if (left.includes(r)) process.stderr.write(`foreman_test_run: run ${r.id} (pid ${r.pid}) is still running ${STOP_WAIT_MS / 1000} s after the stop request\n`);
      else if (endedBefore.has(r.id)) process.stdout.write(`foreman_test_run: run ${r.id} ended before the stop request took effect, exit ${endedBefore.get(r.id)}\n`);
      else process.stdout.write(`foreman_test_run: run ${r.id} stopped\n`);
    }
  }
  return { stopped: recs.filter((r) => !left.includes(r) && !endedBefore.has(r.id)).map((r) => r.id), still: left.map((r) => r.id) };
}

/** The ids of runs of `owner` that ended through a stop request at or after `since` (epoch ms): done files with owner, stopped true and ended. */
function stoppedBefore(env, owner, since) {
  const dir = historyDirOf(env);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".done.json"));
  } catch {}
  const ids = [];
  for (const n of names.sort()) {
    const d = readJson(path.join(dir, n));
    if (d && d.owner === owner && d.stopped === true && typeof d.id === "string" && Date.parse(d.ended) >= since) ids.push(d.id);
  }
  return ids;
}

/** `--stop-owner <tag> [--since <epoch ms>] [--json]`: stops the live runs whose record owner is exactly <tag>. With --json one line {stopped, still, before} replaces the text lines (before: runs of that owner that ended on a stop request since --since). Exit 0 when nothing is still running, 1 otherwise, 2 on a usage error. */
async function stopOwner(argv, env) {
  const own = argv[0] === "--stop-own";
  const usage = `usage: foreman_test_run.mjs ${own ? "--stop-own (requires FOREMAN_TEST_OWNER)" : "--stop-owner <tag> [--since <epoch ms>] [--json]"}\n`;
  const tag = own ? ownerOf(env) : argv[1];
  if (own && argv.length !== 1) {
    process.stderr.write(usage);
    return 2;
  }
  let since;
  let json = false;
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--json") json = true;
    else if (argv[i] === "--since" && i + 1 < argv.length) since = Number(argv[++i]);
    else {
      process.stderr.write(usage);
      return 2;
    }
  }
  if (!tag || (!own && tag.startsWith("--")) || (since !== undefined && !Number.isFinite(since))) {
    process.stderr.write(usage);
    return 2;
  }
  const recs = liveRuns(env).filter((r) => r.owner === tag);
  const { stopped, still } = recs.length ? await stopRuns(env, recs, { quiet: json }) : { stopped: [], still: [] };
  if (json) {
    const before = since === undefined ? [] : stoppedBefore(env, tag, since).filter((id) => !stopped.includes(id));
    process.stdout.write(`${JSON.stringify({ stopped, still, before })}\n`);
  } else if (!recs.length) process.stdout.write(`foreman_test_run: no runs of owner ${tag}\n`);
  return still.length ? 1 : 0;
}

/** `--stop <id>`, `--stop-cwd`, `--stop-owner`, `--stop-own`, `--list`, `--history` and `--wait`; undefined when argv[0] is none of them. */
async function control(argv, env) {
  const dir = runsDirOf(env);
  if (argv[0] === "--list") {
    const h = readLock(lockPath(env));
    const usualOf = usualOfDir(historyDirOf(env));
    const text = (x) => holderText(x, { usualMs: usualOf(x) });
    process.stdout.write(`holder: ${h ? text(h) : "none"}\n`);
    slotPaths(env).forEach((f, k) => {
      const sh = readLock(f);
      if (sh) process.stdout.write(`slot ${k}: ${text(sh)}\n`);
    });
    lightSlotPaths(env).forEach((f, k) => {
      const sh = readLock(f);
      if (sh) process.stdout.write(`light slot ${k}: ${text(sh)}\n`);
    });
    for (const r of liveRuns(env)) process.stdout.write(`${runLine(r)}\n`);
    return 0;
  }
  if (argv[0] === "--history") return historyCommand(argv, env);
  if (argv[0] === "--wait") return waitRun(argv, env);
  if (argv[0] === "--stop") {
    const id = argv[1];
    if (!id || !RUN_ID.test(id)) {
      process.stderr.write("usage: foreman_test_run.mjs --stop <id>\n");
      return 1;
    }
    const rec = liveRuns(env).find((r) => r.id === id);
    if (!rec) {
      process.stderr.write(`foreman_test_run: no running run ${id}\n`);
      return 1;
    }
    return (await stopRuns(env, [rec])).still.length ? 1 : 0;
  }
  if (argv[0] === "--stop-owner" || argv[0] === "--stop-own") return stopOwner(argv, env);
  if (argv[0] === "--stop-cwd") {
    const cwd = repoKeyPath(process.cwd());
    const recs = liveRuns(env).filter((r) => typeof r.cwd === "string" && repoKeyPath(r.cwd) === cwd);
    if (!recs.length) {
      process.stdout.write(`foreman_test_run: no runs in ${cwd}\n`);
      return 0;
    }
    return (await stopRuns(env, recs)).still.length ? 1 : 0;
  }
  return undefined;
}

/** For a full-suite run (not targeted, not light) of `argv` (leading `--timeout <s>` allowed) with reuse on: {src (the reusable run or undefined), want, kind, command}; undefined when reuse does not apply. */
function reuseCheck(argv, env, identity, co) {
  if (!reuseEnabled(env)) return undefined;
  const a = argv[0] === "--timeout" ? argv.slice(2) : argv;
  if (a[0] === "--targeted" || a[0] === "--light") return undefined;
  let cmd;
  let args;
  if (a[0] === "--exec") {
    const rest = a[1] === "--" ? a.slice(2) : a.slice(1);
    if (!rest.length) return undefined;
    [cmd, ...args] = rest;
  } else {
    cmd = process.execPath;
    args = nodeTestArgs(a, testConcurrency({ env }));
  }
  const kind = a[0] === "--exec" ? "exec" : "node";
  const want = { commandHash: commandHashOf(cmd, args), ...identity, mode: "suite", kind, tree: treeKey(process.cwd(), undefined, co) };
  return { src: findReusable(historyDirOf(env), want, { hours: reuseHours(env) }), want, kind, command: trunc(kind === "exec" ? [cmd, ...args].join(" ") : ["node", ...args].join(" ")) };
}

/** The queue key of a run: the same command in the same directory, lane, output folder and toolchain settings (sha256 of [real-path cwd, mode, commandHash, FOREMAN_OUT, toolchainEnv(env), the node-test flag]); a guarded run (`--node-test`) and an unguarded run of the same argv have different keys; a changed NODE_OPTIONS or the like is another run, so a dedupe or an adopted ticket never starts the command under other settings. */
function queueKeyOf(mode, commandHash, env) {
  return createHash("sha256").update(JSON.stringify([fs.realpathSync(process.cwd()), mode, commandHash, env.FOREMAN_OUT ?? "", toolchainEnv(env), env.FOREMAN_TEST_NODE_TEST === "1"])).digest("hex");
}

/** The queue key of the run `argv` (leading `--timeout <s>` allowed) would start; undefined when argv names no command. */
function detachKeyOf(argv, env) {
  const a = argv[0] === "--timeout" ? argv.slice(2) : argv;
  const targeted = a[0] === "--targeted";
  const light = a[0] === "--light";
  const rest = targeted || light ? a.slice(1) : a;
  let cmd;
  let args;
  if (rest[0] === "--exec") {
    const r = rest[1] === "--" ? rest.slice(2) : rest.slice(1);
    if (!r.length) return undefined;
    [cmd, ...args] = r;
  } else {
    if (!rest.length) return undefined;
    cmd = process.execPath;
    args = nodeTestArgs(rest, targeted ? targetedSettings({ env }).concurrency : testConcurrency({ env }));
  }
  return queueKeyOf(light ? "light" : targeted ? "targeted" : "suite", commandHashOf(cmd, args), env);
}

/** The id of a live detached run of this key that still waits in the queue (state `waiting`, pid alive), else undefined. A running or finished run is never matched. */
function queuedDetachedRun(key, env) {
  const dir = runsDirOf(env);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json") && !n.endsWith(".done.json"));
  } catch {}
  for (const n of names.sort()) {
    const r = readJson(path.join(dir, n));
    if (r && r.key === key && r.state === "waiting" && Number.isInteger(r.pid) && pidAlive(r.pid) && RUN_ID.test(r.id ?? "")) return r.id;
  }
  return undefined;
}

/** Publishes the done file `<id>.done.json` of a run. Errors are ignored. */
function writeDoneFile(historyDir, done) {
  try {
    fs.mkdirSync(historyDir, { recursive: true });
    const tmp = path.join(historyDir, `.${done.id}.done.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(done));
    fs.renameSync(tmp, path.join(historyDir, `${done.id}.done.json`));
  } catch {}
}

/** The record of a detached run written by its parent right after the spawn (worker pid, no key), so a stop request right after the detach call finds the run. Created only when absent (flag wx): a record the worker already wrote, with its key, stays; the worker overwrites this one. Errors are ignored. */
function preWriteRecord(argv, env, id, pid, logFile, started) {
  if (!Number.isInteger(pid)) return;
  const dir = runsDirOf(env);
  const a = argv[0] === "--timeout" ? argv.slice(2) : argv;
  const owner = ownerOf(env);
  const record = { id, pid, cwd: process.cwd(), command: trunc(a.join(" ")), started: new Date(started).toISOString(), mode: a[0] === "--light" ? "light" : a[0] === "--targeted" ? "targeted" : "suite", state: lockDisabled(env) ? "running" : "waiting", log: logFile, ...(owner ? { owner } : {}) };
  try {
    if (fs.existsSync(path.join(historyDirOf(env), `${id}.done.json`))) return;
    fs.mkdirSync(dir, { recursive: true });
    const recordFile = path.join(dir, `${id}.json`);
    fs.writeFileSync(recordFile, JSON.stringify(record), { flag: "wx" });
    // The worker may finish between the first done check and our exclusive write.
    if (fs.existsSync(path.join(historyDirOf(env), `${id}.done.json`))) fs.rmSync(recordFile, { force: true });
  } catch {}
}

/** Starts this script again in the background with the same arguments (argv without the detach flag); prints the run id, the log path and the --wait command. A start of the same command while that run still waits in the queue returns the waiting run (it keeps its place). */
function detachRun(argv, env, started, generic = false) {
  const id = `${started.toString(36)}-${process.pid}`;
  const dir = historyDirOf(env);
  const key = lockDisabled(env) ? undefined : detachKeyOf(argv, env);
  const queued = key && queuedDetachedRun(key, env);
  if (queued) {
    process.stdout.write(`foreman_test_run: same command already queued as run ${queued}; collect it with --wait ${queued}\n`);
    return 0;
  }
  // the setup and the ignored entries are taken here, at enqueue, and handed to the detached child
  const co = checkoutOf(process.cwd());
  const identity = runIdentity(process.cwd(), env, programOf(argv), co);
  const ignored = ignoredEntries(process.cwd(), co);
  const reuse = reuseCheck(argv, env, identity, co);
  if (reuse?.src && fs.existsSync(path.join(dir, `${reuse.src.id}.done.json`))) {
    const code = reportReuse(dir, reuse.src, { id, mode: "suite", kind: reuse.kind, detached: true, command: reuse.command, commandHash: reuse.want.commandHash, cwd: process.cwd(), repo: reuse.want.repo, prefix: reuse.want.prefix, envKey: reuse.want.envKey, ignored, treeStart: reuse.want.tree, tree: reuse.want.tree, enqueued: new Date(started).toISOString(), acquired: null }, env);
    process.stdout.write(`foreman_test_run: collect with: ${generic ? "foreman test-run" : "node scripts/foreman_test_run.mjs"} --wait ${reuse.src.id}\n`);
    return code;
  }
  // a child session's own output folder holds the log (readable by it); else the generic dir or the history dir
  const logDir = generic || env.FOREMAN_OUT ? genericLogDirOf(env) : dir;
  const logFile = path.resolve(logDir, `${id}.log`);
  try {
    fs.mkdirSync(logDir, { recursive: true });
    sweepRunsDir(dir);
    if (path.resolve(logDir) !== path.resolve(dir)) sweepRunsDir(logDir);
    const fd = fs.openSync(logFile, "a");
    const childEnv = { ...env, FOREMAN_TEST_RUN_ID: id, FOREMAN_TEST_DETACHED: "1", FOREMAN_TEST_LOG_FILE: logFile, FOREMAN_TEST_IDENTITY: JSON.stringify(identity), FOREMAN_TEST_IGNORED: JSON.stringify(ignored) };
    if (generic) childEnv.FOREMAN_TEST_GENERIC = "1";
    delete childEnv.FOREMAN_TEST_DETACH;
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...argv], { detached: true, stdio: ["ignore", fd, fd], windowsHide: true, env: childEnv, cwd: process.cwd() });
    child.unref();
    fs.closeSync(fd);
    preWriteRecord(argv, env, id, child.pid, logFile, started);
  } catch (e) {
    process.stderr.write(`foreman_test_run: could not start the detached run: ${e.message}\n`);
    return 1;
  }
  const runner = generic ? "foreman test-run" : "node scripts/foreman_test_run.mjs";
  process.stdout.write(`foreman_test_run: run ${id} detached; log ${logFile}; collect with: ${runner} --wait ${id}; stop with: ${runner} --stop ${id}, or stop all own runs with: ${runner} --stop-own\n`);
  return 0;
}

/** Report the same spawn-guard results for a locked run and a run under its lock, then discard the counts. */
function finishSpawnGuard(code, countDir, stopped = false) {
  if (!countDir) return code;
  try {
    if (stopped) return code;
    const records = readSpawnCounts(countDir);
    const totals = sumSpawnCounts(records);
    process.stdout.write(`${spawnSummaryLine(totals)}\n`);
    const failures = spawnGuardFailures(code, totals, npmCountsByFile(records), titledFiles(records), records);
    for (const f of failures) process.stderr.write(`foreman_test_run: ${f}\n`);
    for (const l of leftoverLines(records)) process.stderr.write(`foreman_test_run: ${l}\n`);
    return failures.length ? 1 : code;
  } finally {
    fs.rmSync(countDir, { recursive: true, force: true });
  }
}

function commandEnv(env) {
  const childEnv = { ...env };
  for (const k of ["FOREMAN_TEST_RUN_ID", "FOREMAN_TEST_DETACHED", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_GENERIC", "FOREMAN_TEST_LOG_FILE", "FOREMAN_TEST_IDENTITY", "FOREMAN_TEST_IGNORED", "FOREMAN_TEST_OWNER", "FOREMAN_TEST_SESSION_PATHS", "FOREMAN_TEST_NODE_TEST", "FOREMAN_TEST_BASE_BRANCH", "FOREMAN_TEST_TIMEOUT"]) delete childEnv[k];
  return childEnv;
}

const callerGone = (pid) => process.platform === "win32" ? !pidAlive(pid) : process.ppid !== pid;
const callerGoneLine = (name, pid) => `foreman_test_run: ${name} caller gone (parent pid ${pid} ended); stopped the run\n`;

const signalExitCode = (sig) => 128 + os.constants.signals[sig];

/**
 * One listener per stop signal from this call to `off()`, so none of them has its default action, which would end the wrapper with its lock, record and temp root left behind.
 * `handler(signal)` is what a signal does now; assign another one at a switch. Node calls a listener only when the event loop turns, so a signal that arrives in synchronous code meets the handler set by the end of that code.
 */
function onStopSignals(handler) {
  const signals = { handler };
  const listeners = ["SIGINT", "SIGTERM", "SIGHUP"].map((s) => [s, () => signals.handler(s)]);
  for (const [s, h] of listeners) process.on(s, h);
  signals.off = () => {
    for (const [s, h] of listeners) process.off(s, h);
  };
  return signals;
}

/** A run under the live lock or slot holder `outerRun` (its record): no own queue, record or history. Keep its marker for deeper runs. */
async function runInner(argv, env, started, outerRun) {
  const parentPid = process.ppid;
  const parsed = parseRunArgs(argv, env);
  if (!parsed) return 2;
  const signals = onStopSignals((s) => process.exit(signalExitCode(s)));
  try {
    return await runInnerCommand(parsed, env, started, parentPid, outerRun, signals);
  } finally {
    signals.off();
  }
}

async function runInnerCommand({ cmd, args, kind, limitS, nodeTestGuard, sessionPaths }, env, started, parentPid, outerRun, signals) {
  let countDir;
  try {
    if (kind === "node" || nodeTestGuard) countDir = fs.mkdtempSync(path.join(env.FOREMAN_TEST_TMP_ROOT ?? os.tmpdir(), "pf-spawn-count-"));
  } catch (e) {
    process.stderr.write(`foreman_test_run: no spawn count dir (${e.message})\n`);
    return 1;
  }
  process.stderr.write(`foreman_test_run: inside run ${outerRun.id}, which holds the lock; running without the lock\n`);
  return superviseCommand({
    cmd, args, runEnv: commandEnv(env), countDir, keepKeys: sessionPaths ? SESSION_PATH_KEYS : [], name: "inner run",
    started, limitMs: limitS === undefined ? undefined : limitS * 1000,
    limitLine: () => `foreman_test_run: time limit of ${limitS} s reached after ${((Date.now() - started) / 1000).toFixed(1)} s; stopped the run\n`,
    orphaned: () => callerGone(parentPid) || !pidAlive(outerRun.pid),
    orphanLine: () => (callerGone(parentPid) ? callerGoneLine("inner run", parentPid) : `foreman_test_run: outer run ${outerRun.id} ended (pid ${outerRun.pid} is gone); stopped the inner run\n`),
    signals,
  });
}

function parseRunArgs(argv, env, detachedRun = false) {
  let limitS;
  if (argv[0] === "--timeout") {
    limitS = detachedRun ? undefined : positiveNumber(argv[1]);
    if (limitS === undefined && !detachedRun) {
      process.stderr.write("foreman_test_run: --timeout needs a positive number of seconds\n");
      return undefined;
    }
    argv = argv.slice(2);
  } else if (!detachedRun && env.FOREMAN_TEST_TIMEOUT !== undefined && env.FOREMAN_TEST_TIMEOUT.trim() !== "") {
    limitS = positiveNumber(env.FOREMAN_TEST_TIMEOUT);
    if (limitS === undefined) {
      process.stderr.write("foreman_test_run: FOREMAN_TEST_TIMEOUT needs a positive number of seconds\n");
      return undefined;
    }
  }
  let cmd;
  let args;
  const targeted = argv[0] === "--targeted";
  const light = argv[0] === "--light";
  if (targeted || light) argv = argv.slice(1);
  const sessionPaths = env.FOREMAN_TEST_SESSION_PATHS === "1" && (targeted || light);
  // a node test run given as an exec command (the `tests` form): the spawn guard applies like in node mode, in the shared lanes only
  const nodeTestGuard = env.FOREMAN_TEST_NODE_TEST === "1" && (targeted || light);
  if (env.FOREMAN_TEST_SESSION_PATHS === "1" && !sessionPaths) process.stderr.write("foreman_test_run: --session-paths counts only with --targeted or --light; ignored in the exclusive lane\n");
  if ((targeted || light) && argv[0] === "--timeout") {
    process.stderr.write(`foreman_test_run: --timeout goes before ${light ? "--light" : "--targeted"}\n`);
    return undefined;
  }
  if (light && argv[0] !== "--exec") {
    process.stderr.write("foreman_test_run: --light needs a command after --\n");
    return undefined;
  }
  if (targeted && !argv.length) {
    process.stderr.write("usage: foreman_test_run.mjs [--timeout <s>] --targeted <node args and globs/files...>\n");
    return undefined;
  }
  const targetedCfg = targetedSettings({ env });
  if (argv[0] === "--exec") {
    const rest = argv[1] === "--" ? argv.slice(2) : argv.slice(1);
    if (!rest.length) {
      process.stderr.write("usage: foreman_test_run.mjs [--timeout <s>] --exec -- <command> [args...]\n");
      return undefined;
    }
    [cmd, ...args] = rest;
  } else {
    for (let i = 0; i < argv.length && argv[i] !== "--" && argv[i].startsWith("-"); i += OPTIONS_WITH_VALUE.has(argv[i]) ? 2 : 1) {
      if (WRAPPER_OPTIONS.has(argv[i])) {
        process.stderr.write(`foreman_test_run: ${argv[i]} goes at the start, before the node options and files\n`);
        return undefined;
      }
    }
    cmd = process.execPath;
    args = nodeTestArgs(argv, targeted ? targetedCfg.concurrency : testConcurrency({ env }));
  }
  return { cmd, args, kind: argv[0] === "--exec" ? "exec" : "node", targeted, light, targetedCfg, limitS, sessionPaths, nodeTestGuard };
}

const GENERIC_USAGE = "usage: foreman test-run [--detach] [--targeted|--light [--session-paths] [--node-test]] [--timeout <s>] -- <cmd> [args...] | --wait <id> [--max <s>] | --stop <id> | --stop-own\n";

function wantsHelp(argv) {
  const options = ["--generic", "--detach", "--targeted", "--light", "--session-paths", "--node-test", "--exec"];
  let timeoutValue = false;
  for (const word of argv) {
    if (word === "--help" || word === "-h") return true;
    if (word === "--" || CONTROL_FLAGS.has(word)) return false;
    if (timeoutValue) timeoutValue = false;
    else if (word === "--timeout") timeoutValue = true;
    else if (!options.includes(word)) return false;
  }
  return false;
}

async function main(rawArgv, env = process.env) {
  const started = Date.now();
  let argv = rawArgv;
  if (wantsHelp(argv)) {
    process.stdout.write(GENERIC_USAGE);
    if (argv[0] !== "--generic") process.stdout.write("   or: node scripts/foreman_test_run.mjs [--detach] [--timeout <s>] [--targeted] <node args and files...>\n   or: node scripts/foreman_test_run.mjs [--detach] [--timeout <s>] [--targeted|--light] --exec -- <cmd> [args...]\n");
    return 0;
  }
  let generic = env.FOREMAN_TEST_GENERIC === "1";
  if (argv[0] === "--generic") {
    generic = true;
    const flags = {};
    const g = genericArgs(argv.slice(1), flags);
    env = flags.sessionPaths ? { ...env, FOREMAN_TEST_SESSION_PATHS: "1" } : "FOREMAN_TEST_SESSION_PATHS" in env ? Object.fromEntries(Object.entries(env).filter(([k]) => k !== "FOREMAN_TEST_SESSION_PATHS")) : env;
    // the node-test flag is the wrapper's own: set by the flag only, never by the caller's env; the detached worker inherits it
    env = flags.nodeTest ? { ...env, FOREMAN_TEST_NODE_TEST: "1" } : "FOREMAN_TEST_NODE_TEST" in env ? Object.fromEntries(Object.entries(env).filter(([k]) => k !== "FOREMAN_TEST_NODE_TEST")) : env;
    if (!g) {
      if (argv.includes("--light")) process.stderr.write("foreman_test_run: --light needs a command after --, and not with --targeted\n");
      process.stderr.write(GENERIC_USAGE);
      return 2;
    }
    argv = g;
  }
  const controlled = await control(argv, env);
  if (controlled !== undefined) return controlled;
  const outerRun = outerHolder(env.FOREMAN_TEST_OUTER_RUN, env);
  const detach = argv[0] === "--detach" || env.FOREMAN_TEST_DETACH === "1";
  if (argv[0] === "--detach") argv = argv.slice(1);
  if (!outerRun && detach) return detachRun(argv, env, started, generic);
  // A caller that is gone can close our stdout/stderr pipes. An asynchronous EPIPE must not interrupt the stop path.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
  if (outerRun) {
    if (detach) {
      process.stderr.write("foreman_test_run: a run inside another run cannot be detached; drop --detach or detach the outer run\n");
      return 2;
    }
    return runInner(argv, env, started, outerRun);
  }
  // A detached worker ignores the time limit; its caller returned long ago.
  const detachedRun = env.FOREMAN_TEST_DETACHED === "1";
  const id = detachedRun && RUN_ID.test(env.FOREMAN_TEST_RUN_ID ?? "") ? env.FOREMAN_TEST_RUN_ID : `${started.toString(36)}-${process.pid}`;
  const runsDir = runsDirOf(env);
  const historyDir = historyDirOf(env);
  const recordFile = path.join(runsDir, `${id}.json`);
  const stopFile = path.join(runsDir, `${id}.stop`);
  const removeRecord = () => {
    for (const f of [recordFile, stopFile]) {
      try {
        fs.rmSync(f, { force: true });
      } catch {}
    }
  };
  // The launcher of a detached worker wrote its record right after the spawn, so the worker handles the stop signals before its first git call: those calls are synchronous and take up to 10 s each. Until the exit
  // handler of the run is set below, `endEarly` closes the record after a throw or an early return. A foreground run has no record yet: a signal keeps its default action and ends it without waiting for git.
  let signals;
  const endEarly = (exit) => {
    const owner = ownerOf(env);
    const ended = Date.now();
    writeDoneFile(historyDir, { id, exit, ended: new Date(ended).toISOString(), waitedMs: ended - started, ranMs: 0, ...(env.FOREMAN_TEST_LOG_FILE ? { log: env.FOREMAN_TEST_LOG_FILE } : {}), ...(owner ? { owner } : {}) });
    removeRecord();
    signals.off();
  };
  if (detachedRun) {
    signals = onStopSignals((s) => process.exit(signalExitCode(s)));
    process.on("exit", endEarly);
  }
  const parsed = parseRunArgs(argv, env, detachedRun);
  if (!parsed) return 2;
  const { cmd, args, kind, targeted, light, targetedCfg, limitS, sessionPaths, nodeTestGuard } = parsed;
  const limitMs = limitS === undefined ? undefined : limitS * 1000;
  let skewMs = 0; // time spent awaiting the facts after the lock was taken: not part of the time limit
  const elapsedS = () => ((Date.now() - started - skewMs) / 1000).toFixed(1);
  // a detached child skips the check: its launcher made it just before
  const checkout = checkoutOf(process.cwd());
  const treeStart = treeKey(process.cwd(), undefined, checkout);
  // a detached child records what its launcher took at enqueue (read only here, strictly); a start without them takes them now
  const identity = (detachedRun ? handedIdentity(env.FOREMAN_TEST_IDENTITY) : undefined) ?? runIdentity(process.cwd(), env, cmd, checkout);
  const handedList = detachedRun ? handedIgnored(env.FOREMAN_TEST_IGNORED) : undefined;
  const ignored = handedList === undefined ? ignoredEntries(process.cwd(), checkout) : handedList;
  const commandHash = commandHashOf(cmd, args);
  if (!targeted && !light && !detachedRun && reuseEnabled(env)) {
    const src = findReusable(historyDirOf(env), { commandHash, ...identity, mode: "suite", kind, tree: treeStart }, { hours: reuseHours(env) });
    if (src) {
      const shown = trunc(kind === "exec" ? [cmd, ...args].join(" ") : ["node", ...args].join(" "));
      return reportReuse(historyDirOf(env), src, { id: `${started.toString(36)}-${process.pid}`, mode: "suite", kind, detached: false, command: shown, commandHash, cwd: process.cwd(), ...identity, ignored, treeStart, tree: treeStart, enqueued: new Date(started).toISOString(), acquired: null }, env);
    }
  }
  // A full-suite run records what git says it changes (and, with a map, what a smaller run would pick); a reused run made no such call.
  // The git calls start here and overlap the queue wait; they are awaited once the lock is taken, so they never delay the enqueue or count against the time limit.
  const factProcs = new Map();
  let factsAborted = false;
  const abortFacts = () => {
    factsAborted = true;
    for (const [c, timer] of factProcs) {
      clearTimeout(timer);
      try {
        c.kill();
        c.stdout?.destroy(); // a descendant of the killed process may hold the pipe open and keep this process alive
      } catch {}
    }
  };
  let release = () => {}; // gives the lock back once it is taken
  // From here on a signal always ends the run through the exit handler, which removes the record, the stop file, the ticket and the temp root. This handler serves the wait and the
  // short time after the command; while a command runs, superviseCommand sets its own. The lock may be taken already while the facts are awaited: release it and kill the git children first.
  const endOnSignal = (s) => {
    abortFacts();
    release();
    process.exit(signalExitCode(s));
  };
  if (signals) signals.handler = endOnSignal;
  else signals = onStopSignals(endOnSignal);
  const factsPromise =
    !targeted && !light
      ? groupFacts(checkout, env, kind === "exec" ? [cmd, ...args].join(" ") : ["node", ...args].join(" "), factProcs, () => factsAborted).catch((e) => ({ fields: { changedError: String(e?.message ?? e).slice(0, 200) }, row: null }))
      : undefined;
  if (factsPromise) process.once("exit", abortFacts);
  let facts;
  let runEnv = commandEnv(env);
  if (generic || kind === "exec") {
    runEnv.FOREMAN_TEST_OUTER_RUN = id;
    runEnv.FOREMAN_TEST_LOCK_DIR = path.resolve(testStateDir(env));
  } else delete runEnv.FOREMAN_TEST_OUTER_RUN;
  const logFile = detachedRun ? env.FOREMAN_TEST_LOG_FILE : generic ? path.resolve(genericLogDirOf(env), `${id}.log`) : undefined;
  const record = {
    id,
    pid: process.pid,
    cwd: process.cwd(),
    command: trunc(kind === "exec" ? [cmd, ...args].join(" ") : ["node", ...args].join(" ")),
    started: new Date(started).toISOString(),
    mode: light ? "light" : targeted ? "targeted" : "suite",
    state: lockDisabled(env) ? "running" : "waiting",
    ...(ownerOf(env) ? { owner: ownerOf(env) } : {}),
    ...(logFile ? { log: logFile } : {}),
    ...(detachedRun && !lockDisabled(env) ? { key: queueKeyOf(light ? "light" : targeted ? "targeted" : "suite", commandHash, env) } : {}),
  };
  const writeRecord = () => {
    try {
      fs.mkdirSync(runsDir, { recursive: true });
      const tmp = path.join(runsDir, `.${id}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(record));
      // On Windows the rename fails (EPERM/EBUSY) while a reader has the target open: retry, then write in place.
      for (let attempt = 0; ; attempt++) {
        try {
          fs.renameSync(tmp, recordFile);
          break;
        } catch (e) {
          if (attempt >= 5) {
            fs.writeFileSync(recordFile, JSON.stringify(record));
            fs.rmSync(tmp, { force: true });
            break;
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
      }
    } catch {}
  };
  writeRecord();
  // The run root is made after the lock path above resolved against the real temp dir; only the child's env carries it.
  let runRoot;
  let rootError;
  if (!env.FOREMAN_TEST_TMP_ROOT) {
    try {
      const made = createRunRoot();
      runRoot = made.root;
      runEnv = { ...runEnv, ...made.env };
    } catch (e) {
      rootError = e;
    }
  }
  // what really happened: the command's process was started; the run was ended by a stop request (a stop file nobody acted on does not count)
  const outcome = { commandStarted: false, stopped: false };
  let acquiredAt = lockDisabled(env) ? started : undefined; // epoch ms the lock was taken; with the lock off the enqueue time
  // The test marker $FOREMAN_OUT/test-queue/<id>.json {id, pid, enqueued, acquired, ended}: the child's harness reads it so the
  // time waited here and the time the run takes do not count against the child's run limit; it is touched until the run ends. Written only for a run that really queues; errors never change the run.
  const queueMarker = env.FOREMAN_OUT && env.PI_SUBAGENT_CHILD === "1" && !lockDisabled(env) ? path.join(env.FOREMAN_OUT, "test-queue", `${id}.json`) : undefined;
  let markerEnded = null;
  const writeMarker = () => {
    if (!queueMarker) return;
    try {
      fs.mkdirSync(path.dirname(queueMarker), { recursive: true });
      const tmp = path.join(path.dirname(queueMarker), `.${id}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify({ id, pid: process.pid, enqueued: started, acquired: acquiredAt ?? null, ended: markerEnded }));
      fs.renameSync(tmp, queueMarker);
    } catch {}
  };
  writeMarker();
  // a fresh mtime tells the reader the wait or the run is still live; the reader treats a marker not touched for 90 s as dead.
  // FOREMAN_TEST_MARKER_TOUCH_MS is a test-only override of the 20 s interval.
  const markerTouchMs = Number(env.FOREMAN_TEST_MARKER_TOUCH_MS) > 0 ? Number(env.FOREMAN_TEST_MARKER_TOUCH_MS) : 20_000;
  const markerTouch = queueMarker ? setInterval(writeMarker, markerTouchMs) : undefined;
  markerTouch?.unref();
  process.on("exit", (exitCode) => {
    const ended = Date.now();
    clearInterval(markerTouch);
    markerEnded = ended;
    writeMarker();
    if (runRoot) {
      const left = leftovers(runRoot);
      const gone = removeRunRoot(runRoot);
      if (left.length) process.stderr.write(`test-run: ${left.length} temp entries left by this run: ${left.slice(0, 5).join(", ")}; ${gone.removed ? "removed" : "NOT removed"}\n`);
      if (!gone.removed) process.stderr.write(`test-run: could not remove ${runRoot}: ${gone.code}\n`);
    }
    // the checkout as it is now: the end tree key and the setup recheck share one git call. A run that ends before its command starts has
    // no result to vouch for, so it asks git nothing and records no facts: these calls block for up to 10 s each, and a stop would wait for them.
    const { commandStarted } = outcome;
    const endCheckout = commandStarted ? checkoutOf(record.cwd) : undefined;
    const treeEnd = commandStarted ? treeKey(record.cwd, undefined, endCheckout) : "";
    // display only: the key at the start and at the end both known and different; the run is still not reused (findReusable compares them)
    const changedDuringRun = treeStart !== "" && treeEnd !== "" && treeStart !== treeEnd;
    appendHistory(historyDir, {
      id,
      mode: record.mode,
      kind,
      detached: detachedRun,
      command: record.command,
      commandHash,
      cwd: record.cwd,
      ...identity,
      // a setup that changed during the queue wait or the run (an install, a toolchain file) never matches
      envKey: commandStarted && identity.envKey !== "" && runIdentity(record.cwd, env, cmd, endCheckout).envKey === identity.envKey ? identity.envKey : "",
      ignored,
      treeStart,
      tree: treeEnd,
      enqueued: record.started,
      acquired: acquiredAt === undefined ? null : new Date(acquiredAt).toISOString(),
      ended: new Date(ended).toISOString(),
      exit: exitCode,
      ...(commandStarted ? facts?.fields : {}),
      ...(changedDuringRun ? { changedDuringRun: true } : {}),
    });
    if (commandStarted && facts?.row) appendLine(path.join(historyDir, CHANGES_FILE), { id, ended: new Date(ended).toISOString(), head: facts.fields.head ?? null, ...facts.row }, { maxBytes: CHANGES_MAX_BYTES, archives: CHANGES_ARCHIVES, stem: "changes" });
    if (changedDuringRun) process.stderr.write("foreman_test_run: files changed during the run; this result is not reused\n");
    writeDoneFile(historyDir, { id, exit: exitCode, ended: new Date(ended).toISOString(), waitedMs: (acquiredAt ?? ended) - started, ranMs: acquiredAt === undefined ? 0 : ended - acquiredAt, ...(record.log ? { log: record.log } : {}), ...(record.owner ? { owner: record.owner } : {}), ...(outcome.stopped ? { stopped: true } : {}), ...(changedDuringRun ? { changedDuringRun: true } : {}) });
    removeRecord();
    signals.off(); // only now: a signal during the calls above must not leave a finished run without its history line and done file
  });
  process.off("exit", endEarly);
  // A signal that came during the synchronous start is seen when the event loop polls: once before the second of two immediates. Without this turn a free slot would let the command start first.
  if (detachedRun) await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  if (rootError) {
    abortFacts(); // else their git calls keep this process alive for up to their 10 s budget
    process.stderr.write(`foreman_test_run: no run temp root (${rootError.message})\n`);
    return 1;
  }
  const parentPid = process.ppid;
  const orphaned = () => !detachedRun && callerGone(parentPid);
  const orphanLine = () => callerGoneLine(`run ${id}`, parentPid);
  const stopRequested = () => fs.existsSync(stopFile);
  const stoppedLine = `foreman_test_run: run ${id} stopped on request\n`;
  process.stderr.write(`foreman_test_run: run ${id} (pid ${process.pid}, cwd ${process.cwd()}); stop it with: ${generic ? "foreman test-run" : "node scripts/foreman_test_run.mjs"} --stop ${id} (agents: the test_run tool, action stop)${generic ? "; stop all own runs with: foreman test-run --stop-own" : ""}\n`);
  // generic foreground run: the output is tee'd to one log per run. The file is made here, so a path that cannot be written shows before the wait; superviseCommand opens the stream.
  let teeFile;
  if (logFile && !detachedRun) {
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.closeSync(fs.openSync(logFile, "a"));
      teeFile = logFile;
      process.stderr.write(`foreman_test_run: log ${logFile}\n`);
    } catch (e) {
      process.stderr.write(`foreman_test_run: no log file (${e.message})\n`);
    }
  }
  const slotted = targeted || light;
  const waitWhat = light ? "light test slot" : targeted ? "targeted test slot" : "test lock";
  let holder; // the holder waited on, or the list of slot holders in targeted mode
  const maxMinutes = light ? lightSettings({ env }).maxMinutes : runCapMinutes({ env, cmd, args, targeted });
  const limitLine = () =>
    `foreman_test_run: time limit of ${limitS} s reached after ${elapsedS()} s; stopped the run${holder ? `; waited for the ${targeted || light ? "slots held by" : "lock held by"} ${holdersText([holder].flat(), usualOfDir(historyDirOf(env)))}` : ""}\n`;
  // a run that ends before its child starts: the facts are aborted and never assigned, so no history field or changes row comes from them
  const endBeforeStart = () => {
    abortFacts();
    release();
    if (!stopRequested() && orphaned()) {
      process.stderr.write(orphanLine());
      return ORPHAN_EXIT;
    }
    outcome.stopped = true;
    process.stderr.write(stoppedLine);
    return 130;
  };
  const mustEnd = () => stopRequested() || orphaned();
  let factsPoll;
  try {
    if (!lockDisabled(env)) {
      const waitMin = Number(env.FOREMAN_TEST_LOCK_WAIT_MINUTES) > 0 ? Number(env.FOREMAN_TEST_LOCK_WAIT_MINUTES) : 20;
      // A caller with a per-call limit (FOREMAN_CALL_LIMIT_SECONDS, set by the harness for a child) must get an answer before the limit
      // ends the call: the wait stops with margin max(60 s, limit/6) and the ticket stays parked for the same command to take again.
      // A detached run outlives the call and never parks. Without the variable the wait is as before.
      const callLimitS = detachedRun ? undefined : positiveNumber(env.FOREMAN_CALL_LIMIT_SECONDS);
      const marginS = Math.max(positiveNumber(env.FOREMAN_TEST_CALL_MARGIN_SECONDS) ?? CALL_MARGIN_MIN_S, (callLimitS ?? 0) / 6);
      const queueKey = callLimitS === undefined ? undefined : queueKeyOf(record.mode, commandHash, env);
      const graceMs = positiveNumber(env.FOREMAN_TEST_PARKED_GRACE_MS) ?? PARKED_STALE_MS;
      try {
        release = await acquireLock(light ? path.join(path.dirname(lockPath(env)), "test-light-slots") : targeted ? path.join(path.dirname(lockPath(env)), "test-slots") : lockPath(env), {
          files: light ? lightSlotPaths(env) : targeted ? slotPaths(env, targetedCfg.slots) : undefined,
          light,
          maxWaitMs: waitMin * 60_000,
          deadlineAt: limitMs === undefined ? undefined : started + limitMs,
          onHolder: (h) => (holder = h),
          shouldStop: mustEnd,
          legacyMaxMs: maxMinutes * 60_000,
          key: queueKey,
          parkAt: callLimitS === undefined ? undefined : started + Math.max(0, callLimitS - marginS) * 1000,
          graceMs,
          onDrop: (reason) => process.stderr.write(`foreman_test_run: dropped a test-queue ticket: ${reason}\n`),
          id,
          command: record.command,
          historyDir: historyDirOf(env),
        });
      } catch (e) {
        abortFacts();
        if (e instanceof LockStopped) return endBeforeStart();
        if (e instanceof LockParked) {
          if (e.reason === "no-progress") process.stderr.write(`foreman_test_run: gave up waiting for the ${waitWhat} after ${minutes(e.waitedMs)} min${e.holder && !slotted ? `; held by ${holderText(e.holder, { usualMs: usualOfDir(historyDirOf(env))(e.holder) })}` : ""}\n`);
          process.stderr.write(`foreman_test_run: still waiting for the ${waitWhat} (queue position ${e.position} of ${e.total}); your place is kept, run the same command again\n`);
          return 75;
        }
        if (!(e instanceof LockWaitTimeout)) throw e;
        if (limitMs !== undefined && Date.now() - started >= limitMs) {
          process.stderr.write(limitLine());
          return 124;
        }
        const heldBy = slotted ? e.holders && holdersText(e.holders, usualOfDir(historyDirOf(env))) : e.holder && holderText(e.holder, { usualMs: usualOfDir(historyDirOf(env))(e.holder) });
        process.stderr.write(`foreman_test_run: gave up waiting for the ${waitWhat} after ${minutes(e.waitedMs)} min; held by ${heldBy || "an unknown run"}\n`);
        return 75;
      }
    }
    if (factsPromise) {
      const t0 = Date.now();
      const ended = new Promise((resolve) => {
        factsPoll = setInterval(() => mustEnd() && resolve(), STOP_POLL_MS);
      });
      const awaited = mustEnd() ? undefined : await Promise.race([factsPromise, ended]);
      if (mustEnd()) return endBeforeStart();
      facts = awaited;
      skewMs = Date.now() - t0;
    } else if (mustEnd()) return endBeforeStart();
  } finally {
    clearInterval(factsPoll);
  }
  acquiredAt ??= Date.now() - skewMs;
  writeMarker(); // the touch interval keeps running through the run; the exit handler clears it
  record.state = "running";
  record.acquired = new Date(acquiredAt).toISOString();
  writeRecord();
  let countDir;
  try {
    countDir = kind === "exec" && !nodeTestGuard ? undefined : fs.mkdtempSync(path.join(runRoot ?? os.tmpdir(), "pf-spawn-count-"));
  } catch (e) {
    release();
    process.stderr.write(`foreman_test_run: no spawn count dir (${e.message})\n`);
    return 1;
  }
  return superviseCommand({
    cmd, args, runEnv, countDir, keepKeys: sessionPaths ? SESSION_PATH_KEYS : [], name: `run ${id}`,
    started, skewMs, limitMs, limitLine, orphaned, orphanLine, stopRequested, stoppedLine, release, teeFile, signals, outcome,
    // On Windows Git Bash cannot write to an inherited append-only log handle (exit 1, empty log); a write handle works.
    // Pipe to the detached worker, whose stdout and stderr already write synchronously to the log.
    pipeOutput: detachedRun && process.platform === "win32",
    capMs: lockDisabled(env) ? undefined : maxMinutes * 60_000,
    capLine: `foreman_test_run: run ${id} passed the ${light ? "light run cap" : "run cap"} of ${maxMinutes} min; stopped the run${light ? "; run it without --light" : ""}\n`,
  });
}

/**
 * Start the command and supervise its lifetime. Only the outer run has a stop file, a lane cap or a log tee. `signals` (see onStopSignals) gets this function's handler while the command runs and its old one back once the
 * lock is released; `outcome` learns whether the command started and whether a stop request ended the run.
 */
async function superviseCommand({
  cmd, args, runEnv, countDir, keepKeys, name, started, skewMs = 0, limitMs, limitLine, orphaned, orphanLine,
  stopRequested, stoppedLine, release, teeFile, pipeOutput, capMs, capLine, signals, outcome = {},
}) {
  const pipedOutput = Boolean(teeFile) || pipeOutput;
  const endUnstarted = (line, exit) => {
    release?.();
    process.stderr.write(line);
    return finishSpawnGuard(exit, countDir, true);
  };
  // The last look before the start: no command starts after a stop that is already on disk or without a caller.
  if (stopRequested?.()) {
    outcome.stopped = true;
    return endUnstarted(stoppedLine, 130);
  }
  if (orphaned()) return endUnstarted(orphanLine(), ORPHAN_EXIT);
  let child;
  try {
    child = spawn(cmd, args, { stdio: pipedOutput ? ["inherit", "pipe", "pipe"] : "inherit", env: countDir ? nodeRunEnv(runEnv, countDir, process.pid, keepKeys) : withoutSessionEnv(runEnv, keepKeys), shell: false, windowsHide: true });
  } catch (e) {
    // spawn throws for some commands (an empty word, an argument list that is too long) and reports the others (not found) with an error event: both end with 127
    return endUnstarted(`foreman_test_run: ${e.message}\n`, 127);
  }
  outcome.commandStarted = child.pid !== undefined; // no pid: an error event follows
  const idleHandler = signals.handler;
  let signalExit; // 128+signo of the signal that stopped the run, or ORPHAN_EXIT
  const code = await new Promise((resolve) => {
    let teeLog;
    if (teeFile && child.pid !== undefined) {
      teeLog = fs.createWriteStream(teeFile, { flags: "a" });
      // A log that fails costs the log, never the run or its exit code.
      teeLog.on("error", (e) => {
        process.stderr.write(`foreman_test_run: the log file cannot be written (${e.message})\n`);
        teeLog = undefined;
        if (finished) void done(finalExit);
      });
    }
    if (pipedOutput) {
      for (const [src, dst] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
        src.on("data", (d) => {
          dst.write(d);
          teeLog?.write(d);
        });
      }
    }
    signals.handler = (sig) => {
      if (!reason) signalExit = signalExitCode(sig);
      stopRun("signal", `foreman_test_run: ${name} got ${sig}; stopped the run\n`);
    };
    let timer;
    let capTimer;
    let reason; // why the run is being stopped: limit, cap or stop (the first wins)
    let killing; // the kill step of a stop; the lock is released only after it
    let ended = false; // the command ended (or never started); only its last output and the log are still awaited
    const stopRun = (why, line) => {
      if (reason) return;
      reason = why;
      outcome.stopped = why === "stop";
      process.stderr.write(line);
      if (ended) return; // a signal after the end: nothing is left to kill, and the pid may belong to another process
      if (child.pid === undefined) return; // the command never started: its error event ends the run
      killing = killTree(child.pid);
      // A detached descendant may hold the pipes open: end the run after the kill step.
      if (pipedOutput) void killing.then(() => drainThenFinish(1), () => drainThenFinish(1));
    };
    // A command that ended by itself keeps its exit code: a stop request, a gone caller or a limit after that changes nothing.
    const commandEnded = () => {
      ended = true;
      clearTimeout(timer);
      clearTimeout(capTimer);
      clearInterval(stopPoll);
    };
    let finished = false;
    let finalExit; // the exit code finish() got
    let drainTimer;
    const finish = (exit) => {
      if (finished) return;
      finished = true;
      finalExit = exit;
      commandEnded();
      clearTimeout(drainTimer);
      for (const s of [child.stdout, child.stderr]) s?.destroy();
      if (teeLog) teeLog.end(() => done(exit));
      else done(exit);
    };
    // The child exited but the pipes may stay open (detached descendant): give buffered output a short moment, then end.
    const drainThenFinish = (exit) => {
      if (finished || drainTimer) return;
      drainTimer = setTimeout(() => finish(exit), TEE_DRAIN_MS);
    };
    const stopPoll = setInterval(() => {
      if (stopRequested?.()) stopRun("stop", stoppedLine);
      else if (orphaned()) {
        if (!reason) signalExit = ORPHAN_EXIT;
        stopRun("orphan", orphanLine());
      }
    }, STOP_POLL_MS);
    let doneCalled = false; // the end of the log and an error at that end both call done
    const done = async (code) => {
      if (doneCalled) return;
      doneCalled = true;
      if (killing) await killing;
      release?.();
      signals.handler = idleHandler;
      resolve(reason === "signal" || reason === "orphan" ? signalExit : reason === "stop" ? 130 : reason ? 124 : code);
    };
    if (limitMs !== undefined) {
      timer = setTimeout(() => stopRun("limit", limitLine()), Math.max(0, limitMs - (Date.now() - started - skewMs)));
    }
    if (capMs !== undefined) capTimer = setTimeout(() => stopRun("cap", capLine), capMs);
    child.on("error", (e) => {
      process.stderr.write(`foreman_test_run: ${e.message}\n`);
      finish(127);
    });
    const exitOf = (code, signal) => (signal ? 128 + (os.constants.signals[signal] ?? 0) : (code ?? 1));
    child.on("exit", (code, signal) => {
      commandEnded();
      if (pipedOutput) drainThenFinish(exitOf(code, signal));
    });
    child.on("close", (code, signal) => finish(exitOf(code, signal)));
  });
  return finishSpawnGuard(code, countDir, signalExit !== undefined);
}

const TEE_DRAIN_MS = 300;

if (process.argv[1] && repoKeyPath(process.argv[1]) === repoKeyPath(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
