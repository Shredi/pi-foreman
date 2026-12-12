// `main(argv, io)` of the TypeScript twin of core/scripts/ledger_guard_spawn.py (step 06 of the ts move): the PreToolUse gate on Agent / Task / Workflow / TaskCreate that
// keeps multi-phase work on the ledger. Same stdin JSON, stdout bytes, stderr, exit code (always 0: a guard fails open), reason texts and env handling
// (LEDGER_GUARD_THRESHOLD, LEDGER_GUARD_TASKS, FABLE_ORCH_MODE, FABLE_ORCH_METRICS*, CLAUDE_PLUGIN_ROOT / FABLE_ORCH_SESSION_BINDING) as the Python. Every branch is ported,
// including those Pi never reaches today (TaskCreate, Workflow, fork, plain mode: see .workflow/scratch/guards-coverage.md). Not wired yet (step 07).
// The one deliberate difference in mechanism: the task-count bump holds `<sidecar>.lock` (ledgerlockfs.takeLedgerLock) where the Python holds flock; see guards-lock.md.
// Temporary migration code (removed with ledger_guard_spawn.py).
import type { PortIo, PortMain, PortOutput } from "./paritykit.ts";
import { Guard, type GuardCtx, type GuardResult } from "./guardcommon.ts";
import { isFile, mtime, openAppendPlus } from "./guardfs.ts";
import { takeLedgerLock } from "./ledgerlockfs.ts";
import { openItemFindAll } from "./ledgerrules.ts";
import { dict, isDict, pyDumps, pyFloat, pyIntOf, pyJsonModel, pyStr, pyTruthy, type PyDict, type PyVal } from "./pyjson.ts";
import { pyIntParse, pyLen, pyStrip } from "./pytext.ts";

const DEFAULT_THRESHOLD = 1500n;
const DEFAULT_TASK_LIMIT = 3n;

/** `threshold()`: LEDGER_GUARD_THRESHOLD as an int (negatives clamp to 0; unparseable falls back to the default). */
function threshold(g: Guard): bigint {
  const raw = g.env("LEDGER_GUARD_THRESHOLD");
  if (raw !== undefined) {
    const v = pyIntParse(raw);
    if (v !== null) return v < 0n ? 0n : v;
  }
  return DEFAULT_THRESHOLD;
}

/** `task_limit()`: LEDGER_GUARD_TASKS as an int (unparseable falls back to the default). */
function taskLimit(g: Guard): bigint {
  const raw = g.env("LEDGER_GUARD_TASKS");
  if (raw !== undefined) {
    const v = pyIntParse(raw);
    if (v !== null) return v;
  }
  return DEFAULT_TASK_LIMIT;
}

const taskSidecar = (g: Guard, sessionId: PyVal | undefined): string | null => g.tmpJson("fable-orch-tasks", sessionId);

/**
 * `_bump_task_count`: read, increment and write the sidecar under a lock. Returns [count, denied_before], or null when the file cannot be used.
 * Python holds flock on the open file; the port holds `<sidecar>.lock` (takeLedgerLock, bounded wait). When the lock cannot be taken (held past the wait, or any error, among them a Windows create error that stayed busy to the deadline) the bump runs
 * unlocked, like Python's `except OSError: pass` around flock. The lock is always released.
 */
function bumpTaskCount(g: Guard, file: string): [bigint, boolean] | null {
  try {
    // open(path, "a+"): creates a missing file, fails exactly where the real open fails (read-only file, directory, missing parent)
    openAppendPlus(g.fs, file);
  } catch {
    return null;
  }
  let release = (): void => {};
  try {
    release = takeLedgerLock(file);
  } catch {
    // unlocked
  }
  try {
    let state: PyVal;
    try {
      state = g.readJson(file);
    } catch {
      state = new Map();
    }
    const doc: PyDict = isDict(state) ? state : new Map();
    const rawCount = doc.get("count");
    const parsed = pyTruthy(rawCount) ? pyIntOf(rawCount!, pyIntParse) : 0n;
    const count = (parsed ?? 0n) + 1n;
    const deniedBefore = pyTruthy(doc.get("denied"));
    const denyNow = count >= taskLimit(g) && !deniedBefore;
    try {
      g.fs.writeFile(file, pyDumps(dict([["count", count], ["denied", deniedBefore || denyNow]])));
    } catch {
      // OSError / ValueError: the count is still returned
    }
    return [count, deniedBefore];
  } finally {
    release();
  }
}

const staleNote = (ledger: string | null, stale: boolean): string =>
  stale
    ? ` (a fully-closed ledger from a previous session was found at ${ledger} ` + "and ignored — archive it as LEDGER-<topic>-archive.md or write a " + "fresh one)"
    : "";

const hookDeny = (reason: string): string => `${pyDumps(dict([["hookSpecificOutput", dict([["hookEventName", "PreToolUse"], ["permissionDecision", "deny"], ["permissionDecisionReason", reason]])]]))}\n`;

/** `_session_started`: the session start from the marker (`started`, else the marker's mtime), or null. */
function sessionStarted(g: Guard, sessionId: PyVal | undefined): number | null {
  const file = g.markerFile(sessionId);
  if (file === null) return null;
  if (!isFile(g.fs, file)) return null;
  try {
    const doc = g.readJson(file);
    if (!isDict(doc)) throw new Error("AttributeError: not a dict");
    const raw = doc.get("started");
    if (raw !== null && raw !== undefined) return pyFloat(raw);
  } catch {
    // fall through to the mtime
  }
  return mtime(g.fs, file);
}

/** `ledger_satisfies`: false only for a stale-complete ledger (all items closed and untouched since before this session started). */
function ledgerSatisfies(g: Guard, ledger: string, sessionId: PyVal | undefined): boolean {
  let text: string;
  try {
    text = g.readText(ledger, "replace");
  } catch {
    return true;
  }
  if (openItemFindAll(text).length > 0) return true;
  const started = sessionStarted(g, sessionId);
  if (started === null) return true;
  const m = mtime(g.fs, ledger);
  if (m === null) return true;
  const now = g.nowSec();
  // min(started, time.time()): the first argument wins unless the second is smaller (nan stays)
  const lower = now < started ? now : started;
  return m >= lower - 5.0;
}

/** `_session_ledger`: the ledger that counts for this session's gates (see the Python docstring: marker present = only the bound one; plugin without marker = none; else discovery). */
function sessionLedger(g: Guard, data: PyDict): string | null {
  const sessionId = data.get("session_id");
  if (g.markerDict(sessionId) !== null) return g.boundLedger(sessionId);
  if (pyTruthy(sessionId) && g.pluginInstall()) return null;
  return g.findLedger(data.get("cwd"));
}

/** `guard_task_create`: deny the Nth ledgerless tracker task of a session, once. Returns the stdout text or "". */
function guardTaskCreate(g: Guard, data: PyDict): string {
  const limit = taskLimit(g);
  if (limit <= 0n) return "";
  const sessionId = data.get("session_id");
  const badPath = g.loneSurrogateReason(data); // stricter than Python (ledger item 10)
  if (badPath !== null) return hookDeny(badPath);
  const ledger = sessionLedger(g, data);
  const stale = ledger !== null && ledger !== "" && !ledgerSatisfies(g, ledger, sessionId);
  if (ledger && !stale) return "";

  const file = taskSidecar(g, sessionId);
  if (file === null) return "";
  const bumped = bumpTaskCount(g, file);
  if (bumped === null) return "";
  const [count, deniedBefore] = bumped;

  if (count < limit) return "";
  if (deniedBefore) {
    g.metric("tasks_suppressed", sessionId, [["count", count]]);
    return "";
  }
  g.metric("tasks_deny", sessionId, [["count", count], ["threshold", limit], ["stale", stale]]);
  const reason =
    `LEDGER GUARD: this is tracker task #${count} this session — ` +
    "multi-phase work — but this session has no ledger of its " +
    `own${staleNote(ledger, stale)}; another session's ledger in .workflow/ ` +
    "never counts. " +
    "Rule 0's hard cap: work that needs a task list of 3+ items is " +
    "OVER the orchestration threshold, and an approved plan is NOT " +
    "an exemption. Write the numbered Requirements Ledger to " +
    "a topic-named ./.workflow/LEDGER-<topic>.md (pick a fresh " +
    "topic name — NEVER overwrite an existing ledger file) now, " +
    "then delegate implementation to " +
    "sonnet workers citing ledger items instead of implementing " +
    "the phases yourself. Writing it binds THIS session to that " +
    "ledger. To continue an existing ledger on purpose (resumed " +
    "session, after /clear, /spawn child), Edit it once instead " +
    "— that binds it. Re-issue this task afterwards — this " +
    "reminder fires once per session.";
  return hookDeny(reason);
}

/** `x or ""` of a JSON value. */
const orEmpty = (v: PyVal | undefined): PyVal => (v !== undefined && pyTruthy(v) ? v : "");

/** `_guard`: the gate's decision as the text it prints (stdout, stderr). */
function guard(g: Guard, data: PyDict): { stdout: string; stderr: string } {
  const toolName = orEmpty(data.get("tool_name"));
  if (toolName === "TaskCreate") return { stdout: guardTaskCreate(g, data), stderr: "" };

  const rawInput = data.get("tool_input");
  const toolInput: PyDict = isDict(rawInput) ? rawInput : new Map();

  // Forks inherit the full conversation context: the ledger is already visible
  if (pyStrip(pyStr(orEmpty(toolInput.get("subagent_type")))).toLowerCase() === "fork") return { stdout: "", stderr: "" };

  let text: PyVal | undefined;
  let what: string;
  if (toolName === "Workflow") {
    text = toolInput.get("script");
    what = "orchestration script";
  } else {
    text = toolInput.get("prompt");
    what = "spawn prompt";
  }
  if (typeof text !== "string") text = "";

  const limit = threshold(g);
  const chars = BigInt(pyLen(text));
  if (chars <= limit) return { stdout: "", stderr: "" };

  const sessionId = data.get("session_id");
  const badPath = g.loneSurrogateReason(data); // stricter than Python (ledger item 10)
  if (badPath !== null) {
    g.metric("spawn_deny", sessionId, [["chars", chars], ["threshold", limit], ["tool", toolName], ["stale", false]]);
    return { stdout: hookDeny(badPath), stderr: "" };
  }
  const ledger = sessionLedger(g, data);
  const stale = ledger !== null && ledger !== "" && !ledgerSatisfies(g, ledger, sessionId);
  if (ledger && !stale) {
    g.metric("spawn_pass_over_threshold", sessionId, [["chars", chars], ["threshold", limit], ["tool", toolName]]);
    return { stdout: "", stderr: "" };
  }

  // plan mode writes only the plan file, so no ledger can be written: pass with a notice
  if (pyStrip(pyStr(orEmpty(data.get("permission_mode")))) === "plan") {
    g.metric("spawn_pass_plan_mode", sessionId, [["chars", chars], ["threshold", limit], ["tool", toolName], ["stale", stale]]);
    return { stdout: "", stderr: "ledger guard: plan mode, no ledger required for research spawns — write the ledger after ExitPlanMode\n" };
  }

  g.metric("spawn_deny", sessionId, [["chars", chars], ["threshold", limit], ["tool", toolName], ["stale", stale]]);
  const reason =
    "LEDGER GUARD: this looks like a detailed delegation " +
    `(${what} > ${limit} chars) but this session has no ledger ` +
    `of its own${staleNote(ledger, stale)}; another session's ledger in ` +
    ".workflow/ never counts. Per Dynamic Workflow Rule 1, first write a new " +
    "numbered Requirements Ledger to a topic-named " +
    "./.workflow/LEDGER-<topic>.md (pick a fresh topic name — " +
    "NEVER overwrite an existing ledger file; checkbox format: " +
    "'- [ ] N. <item>'), then re-spawn citing " +
    "which ledger items each agent covers. Writing it binds THIS " +
    "session to that ledger. To continue an existing ledger on " +
    "purpose (resumed session, after /clear, /spawn child), Edit " +
    "it once instead — that binds it. If this is genuinely a " +
    "small single-phase task, do it directly; if it is " +
    "multi-phase, write the ledger and delegate — never keep " +
    "multi-phase work solo.";
  return { stdout: hookDeny(reason), stderr: "" };
}

/** Python's stdout/stderr on Windows: text mode turns "\n" into "\r\n". */
const wire = (s: string, platform: string): string => (platform === "win32" ? s.replace(/\n/g, "\r\n") : s);

/** The program, synchronously (the fuzz target and the live tests call it; `main` wraps it). */
export function runSpawnGuard(ctx: GuardCtx, stdin: string): GuardResult {
  const g = new Guard(ctx);
  let data: PyVal;
  try {
    data = pyJsonModel(stdin);
  } catch {
    return { exit: 0, stdout: "", stderr: "" }; // malformed input -> never block
  }
  if (!isDict(data)) return { exit: 0, stdout: "", stderr: "" };
  if (g.plainMode()) return { exit: 0, stdout: "", stderr: "" }; // plain mode: no ledger gate on spawns/tasks
  let out = { stdout: "", stderr: "" };
  try {
    out = guard(g, data);
  } catch {
    out = { stdout: "", stderr: "" }; // a guard fails open; it never crashes the hook pipeline
  }
  return { exit: 0, stdout: wire(out.stdout, g.platform), stderr: wire(out.stderr, g.platform) };
}

export const main: PortMain = async (_argv: string[], io: PortIo): Promise<PortOutput> =>
  runSpawnGuard({ fs: io.fs, env: io.env, cwd: io.cwd, now: () => io.now() }, io.stdin);
