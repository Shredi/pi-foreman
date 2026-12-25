// The `test_run` tool (deferred): the test queue's wrapper (scripts/foreman_test_run.mjs, generic mode) driven by fields instead of a shell line.
// Why: the shell form `foreman test-run ... -- <command>` goes to the permission judge as one opaque line; here the gate reads the fields. A `run` call
// is gated as a bash call whose command is the POSIX-quoted join of the inner argv (string building, no parsing); wait, stop, list and history only read
// or stop test runs and pass with the rule `test_run-control`. Pure functions plus one spawn; no Pi imports.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export const TEST_RUN_TOOL = "test_run";
export const TEST_RUN_CONTROL_RULE = "test_run-control";
/** The tool text keeps this many last lines (the wrapper prints the full log path itself). */
export const TEST_RUN_TAIL_LINES = 200;
export const WAIT_DEFAULT_S = 240;
/** The wrapper's own cap of one `--wait` call. */
export const WAIT_CAP_S = 540;
/** A child session's one call waits at most this long (a longer call risks the 180 s tool limit of bridged providers); the run keeps its place and the caller asks again. */
export const CHILD_WAIT_S = 150;
/** The checks before `execute` (judge, protected check, child ask) of a child call share the call's deadline minus this, so the call still answers in time. */
export const CHILD_CHECK_MARGIN_MS = 10_000;
/** The deadline of a child `test_run` call that starts at `startMs` (the tool_call hook), and the deadline its checks share. */
export const callDeadlines = (startMs: number): { deadlineAt: number; checksAt: number } => ({ deadlineAt: startMs + CHILD_WAIT_S * 1000, checksAt: startMs + CHILD_WAIT_S * 1000 - CHILD_CHECK_MARGIN_MS });

export const TEST_RUN_DESCRIPTION = "Runs tests or another long command through the machine-wide test queue (the same script as `foreman test-run`, in your working folder). action run (default): give `command` (the argv as a list of words, no shell) or `tests` (node test files or globs, with optional `nodeArgs` before them; pass the test preload named in the repository's development doc there; this is a targeted node run, or a light one with `lane: \"light\"`); `lane` exclusive (default for command), targeted or light (short checks); a `command` without `lane` waits for the exclusive lock behind full suites, so give short checks (lint, typecheck, a few files) `lane: \"light\"`; `detach: true` starts a background run; collect it with `action: \"wait\"` and the returned `id`; `timeout` seconds for a foreground run (main session only). In a child session a `run` without `detach` starts the run in the background and waits for it at most 150 seconds in the same call: a result that says `not finished` carries the run id; call `action: wait` with that id again, as often as needed (the run keeps its place in the queue). action wait: `id` (and `max` seconds, default 240, at most 540; in a child session at most 150) collects a run; read the state line (done, queued, running, starting, unsettled: ask again with exit 3). action stop: `id`; to stop all of this session's runs, use `foreman test-run --stop-own`. action list: the holders and queued runs. action history: `days` (default 7). The tool text starts with `exit <n>` and holds the last 200 lines of output; the full log path is in it. In a child session a finished run returns the log path and the last 200 lines of its log. `$FOREMAN_OUT` and `$FOREMAN_SCRATCH` are set inside a run in the targeted or light lane (a `command` run and a `tests` run); a full suite does not get them, and a test preload that scrubs the session env, as this repository's installer hermetic preload does, removes them for its tests, so pass literal paths there. A `tests` run also gets the spawn guard: it fails when a test file starts npm (where the tests load the counting preload) or changes a process title. Keep a reusable probe under `$FOREMAN_OUT`. The queue wait and the run time of a child's test run do not count against its work-time limit; a hard limit on the total run time (work limit plus the cap) still counts both.";

export const TEST_RUN_PARAMS = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["run", "wait", "stop", "list", "history"], description: "run (default), wait, stop, list or history." },
    command: { type: "array", items: { type: "string" }, description: "run: the command as an argv list (no shell). Not with `tests`." },
    tests: { type: "array", items: { type: "string" }, description: "run: node test files or globs (a node test run in the targeted lane with the spawn guard, light with `lane: light`). Not with `command`." },
    nodeArgs: { type: "array", items: { type: "string" }, description: "run with `tests`: node options placed before the files, including the test preload named in the repository's development doc (e.g. [\"--import\", \"./setup.mjs\"])." },
    lane: { type: "string", enum: ["exclusive", "targeted", "light"], description: "run with `command`: exclusive (default: waits behind full suites), targeted (shared slot) or light (short checks such as lint, typecheck or a few files, 10 minute cap). `tests` runs targeted (with $FOREMAN_OUT, $FOREMAN_SCRATCH and the spawn guard), or light for a failing-first run of a few test files (not exclusive)." },
    detach: { type: "boolean", description: "run: start in the background and return the run id. Collect it with `action: \"wait\"` and that `id`." },
    timeout: { type: "number", description: "run, foreground only (main session; ignored in a child session, which waits at most 150 s per call): seconds for the lock wait plus the run." },
    id: { type: "string", description: "wait, stop: the run id." },
    max: { type: "number", description: "wait: seconds to wait, default 240, at most 540; a child session waits at most 150." },
    days: { type: "number", description: "history: how many days, default 7." },
  },
  additionalProperties: false,
};

export type TestRunAction = "run" | "wait" | "stop" | "list" | "history";
export type TestRunLane = "exclusive" | "targeted" | "light";

export interface TestRunCall {
  action: TestRunAction;
  command?: string[];
  tests?: string[];
  nodeArgs?: string[];
  lane?: TestRunLane;
  detach?: boolean;
  timeout?: number;
  id?: string;
  max?: number;
  days?: number;
}

const ACTIONS: readonly string[] = ["run", "wait", "stop", "list", "history"];
const LANES: readonly string[] = ["exclusive", "targeted", "light"];
const FIELDS: Readonly<Record<TestRunAction, readonly string[]>> = {
  run: ["action", "command", "tests", "nodeArgs", "lane", "detach", "timeout"],
  wait: ["action", "id", "max"],
  stop: ["action", "id"],
  list: ["action"],
  history: ["action", "days"],
};

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/** The tool's own field validation: the call, or one line naming the field (nothing is spawned for a refused call). */
export function parseTestRun(input: unknown): { ok: true; call: TestRunCall } | { ok: false; error: string } {
  const bad = (error: string): { ok: false; error: string } => ({ ok: false, error: `test_run: ${error}` });
  if (!input || typeof input !== "object" || Array.isArray(input)) return bad("the arguments must be an object");
  const raw = input as Record<string, unknown>;
  const action = raw.action === undefined ? "run" : raw.action;
  if (typeof action !== "string" || !ACTIONS.includes(action)) return bad(`field action must be one of ${ACTIONS.join(", ")}`);
  const a = action as TestRunAction;
  for (const k of Object.keys(raw)) if (raw[k] !== undefined && !FIELDS[a].includes(k)) return bad(`field ${k} does not belong to action ${a}`);
  if (a === "run") {
    const hasCommand = raw.command !== undefined;
    const hasTests = raw.tests !== undefined;
    if (hasCommand === hasTests) return bad("give exactly one of the fields command and tests");
    if (hasCommand && (!strings(raw.command) || raw.command.length === 0 || raw.command[0] === "")) return bad("field command must be a non-empty list of strings whose first word is the program");
    if (hasTests && (!strings(raw.tests) || raw.tests.length === 0 || raw.tests.some((t) => t === "" || t.startsWith("-")))) return bad("field tests must be a non-empty list of file names or globs");
    if (raw.nodeArgs !== undefined && (!hasTests || !strings(raw.nodeArgs))) return bad("field nodeArgs is a list of strings and only goes with tests");
    if (raw.lane !== undefined && (typeof raw.lane !== "string" || !LANES.includes(raw.lane))) return bad(`field lane must be one of ${LANES.join(", ")}`);
    if (hasTests && raw.lane !== undefined && raw.lane !== "targeted" && raw.lane !== "light") return bad("field lane must be targeted, light (or left out) with tests");
    if (raw.detach !== undefined && typeof raw.detach !== "boolean") return bad("field detach must be true or false");
    if (raw.timeout !== undefined && !positive(raw.timeout)) return bad("field timeout must be a positive number of seconds");
    if (raw.timeout !== undefined && raw.detach === true) return bad("field timeout does not apply to a detached run");
    return { ok: true, call: { action: a, ...(hasCommand ? { command: raw.command as string[] } : { tests: raw.tests as string[] }), ...(raw.nodeArgs !== undefined ? { nodeArgs: raw.nodeArgs as string[] } : {}), ...(raw.lane !== undefined ? { lane: raw.lane as TestRunLane } : {}), ...(raw.detach !== undefined ? { detach: raw.detach as boolean } : {}), ...(raw.timeout !== undefined ? { timeout: raw.timeout as number } : {}) } };
  }
  if (a === "wait" || a === "stop") {
    if (typeof raw.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(raw.id)) return bad("field id must be the run id");
    if (a === "wait" && raw.max !== undefined && (!positive(raw.max) || raw.max > WAIT_CAP_S)) return bad(`field max must be a number of seconds between 1 and ${WAIT_CAP_S}`);
    return { ok: true, call: { action: a, id: raw.id, ...(raw.max !== undefined ? { max: raw.max as number } : {}) } };
  }
  if (a === "history" && raw.days !== undefined && !positive(raw.days)) return bad("field days must be a positive number");
  return { ok: true, call: { action: a, ...(raw.days !== undefined ? { days: raw.days as number } : {}) } };
}

/** The argv a run call executes (and the gate judges): the command, or `node <nodeArgs> --test <tests>`. */
export function innerArgv(call: TestRunCall): string[] {
  return call.tests ? ["node", ...(call.nodeArgs ?? []), "--test", ...call.tests] : (call.command as string[]);
}

/** The words after `--generic` for the wrapper script. */
export function wrapperArgs(call: TestRunCall): string[] {
  switch (call.action) {
    case "wait": return ["--wait", call.id as string, ...(call.max !== undefined ? ["--max", String(call.max)] : [])];
    case "stop": return ["--stop", call.id as string];
    case "list": return ["--list"];
    case "history": return ["--history", ...(call.days !== undefined ? ["--days", String(call.days)] : [])];
    case "run":
    default: {
      const lead = [...(call.detach ? ["--detach"] : []), ...(call.timeout !== undefined ? ["--timeout", String(call.timeout)] : [])];
      // one path for every form. The user argv always follows the wrapper's `--`: no word of command, tests or nodeArgs is read as a wrapper flag, and it is exactly the argv gateCommand quotes.
      // targeted and light runs keep the session's working folders ($FOREMAN_OUT, $FOREMAN_SCRATCH); `tests` is a node test run and also gets the spawn guard (`--node-test`); `tests` without a lane runs targeted
      const lane = call.lane ?? (call.tests ? "targeted" : undefined);
      return [...lead, ...(lane === "targeted" ? ["--targeted", "--session-paths"] : lane === "light" ? ["--light", "--session-paths"] : []), ...(call.tests ? ["--node-test"] : []), "--", ...innerArgv(call)];
    }
  }
}

/** Words the shell reads as grammar when they head a command; quoted they are plain program names. */
const RESERVED_HEADS = new Set(["if", "then", "else", "elif", "fi", "case", "esac", "for", "select", "while", "until", "do", "done", "in", "function", "time", "coproc"]);

/** One word as POSIX shell text: bare when it only holds safe characters (no `=`: `A=x` would read as an assignment), else single-quoted with `'` written as `'\''`. A command head that is a reserved word is quoted too. Building text, not parsing it. */
export function quoteWord(word: string, head = false): string {
  return /^[A-Za-z0-9_./:@%+-]+$/.test(word) && !(head && RESERVED_HEADS.has(word)) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

/** The shell line a `run` call stands for: the inner argv (for tests `node <nodeArgs> --test <tests>`), each word quoted, so the gate's program is the program the wrapper spawns. */
export function gateCommand(call: TestRunCall): string {
  return innerArgv(call).map((w, i) => quoteWord(w, i === 0)).join(" ");
}

/** What the gate looks at: a valid `run` call as a bash call holding the inner command; every other call as it is. */
export function gateView(toolName: string, input: unknown): { toolName: string; input: unknown } {
  if (toolName !== TEST_RUN_TOOL) return { toolName, input };
  const p = parseTestRun(input);
  if (!p.ok || p.call.action !== "run") return { toolName, input };
  return { toolName: "bash", input: { command: gateCommand(p.call) } };
}

/** Is this a valid wait, stop, list or history call (allowed without a check)? */
export function isTestRunControl(toolName: string, input: unknown): boolean {
  if (toolName !== TEST_RUN_TOOL) return false;
  const p = parseTestRun(input);
  return p.ok && p.call.action !== "run";
}

/** `exit <n>` plus the last TEST_RUN_TAIL_LINES lines of `output`. */
export function shapeOutput(exit: number, output: string): string {
  const lines = output.replace(/\n+$/, "").split("\n");
  const cut = lines.length > TEST_RUN_TAIL_LINES;
  const tail = cut ? lines.slice(-TEST_RUN_TAIL_LINES) : lines;
  return [`exit ${exit}`, ...(cut ? [`(first ${lines.length - TEST_RUN_TAIL_LINES} lines cut; the log path is in the output)`] : []), ...(output.length ? tail : [])].join("\n");
}

export interface TestRunExec {
  /** The wrapper script to start: `<pkgRoot>/scripts/foreman_test_run.mjs`. */
  script: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** A child session (`s.isChild`): a `run` starts detached and waits at most CHILD_WAIT_S in the same call; the main session runs and waits as before. */
  child?: boolean;
  /** A child call's deadline (epoch ms; `callDeadlines`): the call waits at most until then. Reaching it stops no run. Absent: CHILD_WAIT_S from the start of the wait. */
  deadlineAt?: number;
}

export interface TestRunResult {
  text: string;
  exit: number;
  id?: string;
}

/** The environment handoff of the base branch (`safety.ops.baseBranch`) to the wrapper's changed-path record: the whole process env plus FOREMAN_TEST_BASE_BRANCH, or nothing when the setting is empty (`TestRunExec.env` replaces the environment, so none keeps it as it is). */
export const baseBranchExec = (base: unknown): { env?: NodeJS.ProcessEnv } => (typeof base === "string" && base.trim() ? { env: { ...process.env, FOREMAN_TEST_BASE_BRANCH: base.trim() } } : {});

/** The wrapper script of a pi-foreman package root. */
export const wrapperScript = (pkgRoot: string): string => path.join(pkgRoot, "scripts", "foreman_test_run.mjs");

const ID = "[A-Za-z0-9][A-Za-z0-9_.-]*";
// the wrapper's own id lines (our output format, not command text): the start line `run <id> (pid ...` or `run <id> detached`, the dedupe line and the reuse line
const START_LINE = new RegExp(`foreman_test_run: run (${ID}) `);
const SEEN_LINE = new RegExp(`foreman_test_run: (reused run|same command already queued as run) (${ID})[ ;]`);
const LOG_LINE = /^foreman_test_run: log (.+)$/m;
const NO_LOG_LINE = "foreman_test_run: no log file for this run";
const STATE_LINE = /^foreman_test_run: run \S+ (.+)$/gm;

function startWrapper(exec: TestRunExec, args: string[]): { child: ReturnType<typeof spawn>; done: Promise<{ exit: number; output: string }>; id: () => string | undefined; seen: () => { id: string; reused: boolean } | undefined } {
  const child = spawn(process.execPath, [exec.script, "--generic", ...args], { cwd: exec.cwd, env: exec.env ?? process.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = "";
  let id: string | undefined;
  let seen: { id: string; reused: boolean } | undefined;
  const take = (b: Buffer): void => {
    const t = b.toString("utf8");
    output += t;
    if (!id) id = START_LINE.exec(output)?.[1];
    if (!seen) {
      const m = SEEN_LINE.exec(output);
      if (m) seen = { id: m[2] as string, reused: m[1] === "reused run" };
    }
  };
  child.stdout?.on("data", take);
  child.stderr?.on("data", take);
  const done = new Promise<{ exit: number; output: string }>((resolve) => {
    child.on("error", (e) => resolve({ exit: 127, output: `${output}test_run: could not start the wrapper: ${e.message}\n` }));
    child.on("close", (code, sig) => resolve({ exit: code ?? (sig ? 128 : 1), output }));
  });
  return { child, done, id: () => id, seen: () => seen };
}

/** The last `n` lines of the file at `file` (reads at most the last 1 MiB), or undefined when it cannot be read. */
export function tailOfFile(file: string, n = TEST_RUN_TAIL_LINES): { lines: string[]; cut: boolean } | undefined {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 1024 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      let lines = buf.toString("utf8").replace(/\n+$/, "").split("\n");
      let cut = len < size;
      if (cut) lines = lines.slice(1);
      if (lines.length > n) {
        lines = lines.slice(-n);
        cut = true;
      }
      return { lines: size === 0 ? [] : lines, cut };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** How long a stop of `stopRun` is waited for: the wrapper's own `--stop` waits up to 15 s itself, a hung helper must not hold the call. */
const STOP_WAIT_MS = 10_000;

/** Starts the wrapper's own `--stop <id>`; the promise settles when the stop process exits or fails to start, at the latest after STOP_WAIT_MS. */
function stopRun(exec: TestRunExec, id: string): Promise<void> {
  return new Promise((resolve) => {
    const cap = setTimeout(resolve, STOP_WAIT_MS);
    const end = (): void => {
      clearTimeout(cap);
      resolve();
    };
    try {
      const s = spawn(process.execPath, [exec.script, "--generic", "--stop", id], { cwd: exec.cwd, env: exec.env ?? process.env, stdio: "ignore", windowsHide: true });
      s.on("error", end);
      s.on("close", end);
    } catch { /* the SIGTERM of the caller still ends the wrapper */ end(); }
  });
}

/** Runs one wrapper call; an abort stops the run it names (`stopId`, else the id it printed when `stopOnAbort`), then ends the wrapper; the call returns once the stop process has ended (10 s at most), so a caller that removes the run's folders afterwards does not race it. */
async function runWrapper(exec: TestRunExec, args: string[], stopOnAbort: boolean, stopId?: string, untilMs?: number): Promise<{ exit: number; output: string; id?: string; seen?: { id: string; reused: boolean }; timedOut?: true; stopNote?: string }> {
  const w = startWrapper(exec, args);
  let stopped: Promise<void> | undefined;
  const onAbort = (): void => {
    const id = stopId ?? w.id();
    if (id && stopOnAbort) stopped = stopRun(exec, id);
    w.child.kill("SIGTERM");
  };
  if (exec.signal) {
    if (exec.signal.aborted) onAbort();
    else exec.signal.addEventListener("abort", onAbort, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // `untilMs` (the call's deadline): the call goes on without the wrapper; it is not stopped (only an abort stops what the call started)
    const late = untilMs === undefined ? undefined : new Promise<"late">((resolve) => void (timer = setTimeout(() => resolve("late"), Math.max(0, untilMs - Date.now()))));
    const r = await (late ? Promise.race([w.done, late]) : w.done);
    const id = w.id();
    const seen = w.seen();
    // the call's deadline also bounds the wait for the stop helper: past it the call returns and the stop goes on in the background
    if (stopped && late) {
      const s = await Promise.race([stopped.then(() => "stopped" as const), late]);
      if (s === "late") return { exit: r === "late" ? 3 : r.exit, output: r === "late" ? "" : r.output, ...(id ? { id } : {}), ...(seen ? { seen } : {}), stopNote: `test_run: the stop of run ${stopId ?? id} is not finished at the end of this call and goes on in the background; check it with action list` };
    } else await stopped;
    if (r === "late") return { exit: 3, output: "", ...(id ? { id } : {}), ...(seen ? { seen } : {}), timedOut: true };
    return { ...r, ...(id ? { id } : {}), ...(seen ? { seen } : {}) };
  } finally {
    if (timer) clearTimeout(timer);
    exec.signal?.removeEventListener("abort", onAbort);
  }
}

/** `exit <n>`, then the notes, then the lines (the same cut rule as shapeOutput for a long `lines`). */
function withNotes(text: string, notes: string[]): string {
  if (!notes.length) return text;
  const [first, ...rest] = text.split("\n");
  return [first, ...notes, ...rest].join("\n");
}

/** The answer of a `run` whose setup did not end by the call's deadline: the id when known (the run may still be going), else the way to find it. Nothing is stopped. */
function unfinishedRun(id: string | undefined): string {
  return id
    ? [`exit 3`, `foreman_test_run: run ${id} has no answer in the time of this call`, "not finished; call test_run with action wait and this id again"].join("\n")
    : `exit 3\ntest_run: setup did not finish in ${CHILD_WAIT_S} s; the run may still start: list with action list`;
}

/** A child's wait on run `id` (`--wait <id> --max <s>`; an abort stops the run only when `stopOnAbort`, i.e. the same `run` call started it, not when it joined a run queued earlier): done gives the log path and the last lines of that log; anything else gives the id, the state line, the log path when known and the call-again line. */
async function childWait(id: string, maxS: number, exec: TestRunExec, notes0: string[], stopOnAbort: boolean, logHint?: string): Promise<TestRunResult> {
  let notes = notes0;
  // a child's call ends at its deadline and never later: a wrapper that is slower than the time left does not hold the call (the run keeps its place; the caller asks again);
  // with less than a second left the wrapper is not asked at all
  if (exec.child && exec.deadlineAt !== undefined && exec.deadlineAt - Date.now() < 1000) {
    return { text: [`exit 3`, ...notes, `foreman_test_run: run ${id} has no answer in the time of this call`, ...(logHint ? [`foreman_test_run: log ${logHint}`] : []), "not finished; call test_run with action wait and this id again"].join("\n"), exit: 3, id };
  }
  const r = await runWrapper(exec, ["--wait", id, "--max", String(maxS)], stopOnAbort, id, exec.child ? exec.deadlineAt : undefined);
  if (r.stopNote) notes = [...notes, r.stopNote];
  const state = [...r.output.matchAll(STATE_LINE)].pop()?.[1] ?? (r.timedOut ? "has no answer in the time of this call" : "");
  // A wait that explicitly has no log supersedes the path from the detach start line.
  const noLog = r.output.startsWith(`${NO_LOG_LINE}\n`);
  const log = noLog ? undefined : LOG_LINE.exec(r.output)?.[1]?.trim() ?? logHint;
  if (state.startsWith("done,")) {
    if (noLog) return { text: withNotes(shapeOutput(r.exit, r.output), notes), exit: r.exit, id };
    const tail = log ? tailOfFile(log) : undefined;
    if (log && tail) {
      const text = [`exit ${r.exit}`, ...notes, `foreman_test_run: log ${log}`, ...(tail.cut ? [`(only the last ${TEST_RUN_TAIL_LINES} lines of the log; the log path is above)`] : []), ...tail.lines, `foreman_test_run: run ${id} ${state}`].join("\n");
      return { text, exit: r.exit, id };
    }
    return { text: withNotes(shapeOutput(r.exit, r.output), [...notes, "test_run: the log could not be read; this is the wrapper's own output"]), exit: r.exit, id };
  }
  if (r.exit === 3) {
    const text = [`exit 3`, ...notes, `foreman_test_run: run ${id} ${state}`, ...(log ? [`foreman_test_run: log ${log}`] : noLog ? [NO_LOG_LINE] : []), "not finished; call test_run with action wait and this id again"].join("\n");
    return { text, exit: 3, id };
  }
  return { text: withNotes(shapeOutput(r.exit, r.output), notes), exit: r.exit, id };
}

/** Seconds a child call may still wait: the time left to its deadline (at least 1), at most CHILD_WAIT_S; CHILD_WAIT_S without a deadline. */
function leftS(exec: TestRunExec): number {
  return exec.deadlineAt === undefined ? CHILD_WAIT_S : Math.min(CHILD_WAIT_S, Math.max(1, Math.ceil((exec.deadlineAt - Date.now()) / 1000)));
}

/** Runs one valid call: spawns the wrapper in `exec.cwd` and returns `exit <n>` plus the last lines of its output. An abort stops the run with the wrapper's own `--stop <id>` first, then ends the wrapper.
 * In a child session (`exec.child`) a `run` without `detach` starts detached and waits CHILD_WAIT_S at most; a `wait` is capped at CHILD_WAIT_S. */
export async function execTestRun(call: TestRunCall, exec: TestRunExec): Promise<TestRunResult> {
  if (exec.child && call.action === "wait") {
    const asked = call.max ?? CHILD_WAIT_S;
    const notes = asked > CHILD_WAIT_S ? [`test_run: max lowered from ${asked} to ${CHILD_WAIT_S} seconds (a child session waits at most ${CHILD_WAIT_S} s per call)`] : [];
    return childWait(call.id as string, Math.min(asked, CHILD_WAIT_S, leftS(exec)), exec, notes, false);
  }
  if (exec.child && call.action === "run" && !call.detach) {
    const notes = call.timeout !== undefined ? [`test_run: timeout ignored (a child session starts the run in the background and waits at most ${CHILD_WAIT_S} s per call)`] : [];
    const { timeout: _t, ...rest } = call;
    const started = await runWrapper(exec, wrapperArgs({ ...rest, detach: true }), true, undefined, exec.deadlineAt);
    const id = started.seen?.id ?? started.id;
    if (started.stopNote) notes.push(started.stopNote);
    // the setup did not end by the deadline: the run is not stopped (it may still start); without an id the call says how to find it
    if (started.timedOut && !id) return { text: withNotes(unfinishedRun(undefined), notes), exit: 3 };
    // a reuse is a finished pass: returned at once with its `reused run` line; no id line at all is a wrapper error, returned as it is
    if (!id || (started.seen?.reused && !started.timedOut) || exec.signal?.aborted) return { text: withNotes(shapeOutput(started.exit, started.output), notes), exit: started.exit, ...(id ? { id } : {}) };
    return childWait(id, leftS(exec), exec, notes, !started.seen, /; log (.+?); collect with/.exec(started.output)?.[1]);
  }
  const r = await runWrapper(exec, wrapperArgs(call), call.action === "run", undefined, exec.child ? exec.deadlineAt : undefined);
  const id = r.id ?? (call.action === "wait" || call.action === "stop" ? call.id : undefined);
  const note = r.stopNote ? [r.stopNote] : [];
  // a detached run (or any run) whose setup did not end by the deadline may have started: not "nothing was changed"
  if (r.timedOut && call.action === "run") return { text: withNotes(unfinishedRun(r.seen?.id ?? r.id), note), exit: 3, ...((r.seen?.id ?? r.id) ? { id: (r.seen?.id ?? r.id) as string } : {}) };
  if (r.timedOut) return { text: `exit 3\ntest_run: no answer in the time of this call (${call.action}); nothing was changed by waiting; ask again`, exit: 3, ...(id ? { id } : {}) };
  return { text: withNotes(shapeOutput(r.exit, r.output), note), exit: r.exit, ...(id ? { id } : {}) };
}
