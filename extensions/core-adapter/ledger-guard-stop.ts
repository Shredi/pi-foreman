// `main(argv, io)` of the TypeScript twin of core/scripts/ledger_guard_stop.py (step 06 of the ts move): the Stop hook that holds a turn-end while the session's own
// ledger has open items. Same stdin JSON, stdout bytes, stderr, exit code (always 0: a guard fails open), reason text and env handling (LEDGER_GUARD_STOP_MODE,
// FABLE_ORCH_MODE, FABLE_ORCH_METRICS*, CLAUDE_PLUGIN_ROOT / FABLE_ORCH_SESSION_BINDING) as the Python; the finally block keeps its order (flush, touch the session
// files, stamp the marker, sweep). Plain mode and the every-turn mode are ported although Pi never reaches them (see .workflow/scratch/guards-coverage.md).
//
// Not ported (dead under Pi, evidence in .workflow/scratch/guards-coverage.md):
//  - the tmux pane sweep `reap_idle_teammates` (ledger_guard_stop.py:413-521) and its helpers (:319-320, :326, :329-353, :368-394): env.ts:45 (buildGuardEnv) sets
//    FABLE_ORCH_SWARM_CLEANUP=0, so the Python returns at :411-412 before any of it. Here the sweep is a no-op, whatever the env.
//  - the teammate walk `_is_teammate_session` (:599-643) and its call (:675-676): env.ts:46 sets FABLE_ORCH_TEAMMATE_STOP=1, so :673 skips the branch. Here the check is
//    "not a teammate", whatever the env (the walk spawns `ps`, and a port starts no process).
//  - `session_model_cache_path` (:50) and `_bind_ledger` (:195-202): no caller anywhere in the repo.
// Temporary migration code (removed with ledger_guard_stop.py).
import type { PortIo, PortMain, PortOutput } from "./paritykit.ts";
import { Guard, type GuardCtx, type GuardResult } from "./guardcommon.ts";
import { isFile, utime } from "./guardfs.ts";
import { outsideFences, openItemFindAll } from "./ledgerrules.ts";
import { dict, isDict, pyDumps, pyJsonModel, pyTruthy, type PyDict, type PyVal } from "./pyjson.ts";
import { pyStrip } from "./pytext.ts";

/** Cap on the session_crons prompts mirrored into the marker. */
const WAKE_PROMPTS_MAX = 20;

/** `_wake_prompts`: the prompt texts of the pending wakeups, or null when the payload has no list (the marker's list stays). */
function wakePrompts(crons: PyVal | undefined): PyVal[] | null {
  if (!Array.isArray(crons)) return null;
  const out: string[] = [];
  for (const cron of crons) {
    if (isDict(cron)) {
      const prompt = cron.get("prompt");
      if (typeof prompt === "string") {
        const text = pyStrip(prompt);
        if (text && !out.includes(text)) out.push(text);
      }
    }
  }
  return out.slice(0, WAKE_PROMPTS_MAX);
}

/** `stamp_last_stop`: record this turn-end in the marker (never creates one). */
function stampLastStop(g: Guard, sessionId: PyVal | undefined, crons: PyVal | undefined): void {
  const marker = g.markerDict(sessionId);
  if (marker === null) return;
  marker.set("last_stop", g.stamp());
  const wakes = wakePrompts(crons);
  if (wakes !== null) marker.set("wake_prompts", wakes);
  g.writeMarkerDict(sessionId, marker);
}

/** `touch_session_files`: keep the session's temp files warm (mtime only). */
function touchSessionFiles(g: Guard, sessionId: PyVal | undefined): void {
  for (const prefix of ["fable-orch-model", "fable-orch-stop", "fable-orch-tasks", "fable-orch-reads"]) {
    const file = g.tmpJson(prefix, sessionId);
    if (file !== null && isFile(g.fs, file)) {
      try {
        utime(g.fs, file, g.nowSec());
      } catch {
        // OSError: skipped
      }
    }
  }
}

/** `_read_blocked`: the sidecar's blocked map; empty for a missing, corrupt or wrong-typed file. */
function readBlocked(g: Guard, file: string): PyDict {
  try {
    const doc = g.readJson(file);
    if (!isDict(doc)) return new Map();
    const blocked = doc.get("blocked");
    return isDict(blocked) ? blocked : new Map();
  } catch {
    return new Map();
  }
}

function alreadyReminded(g: Guard, sessionId: PyVal | undefined, ledger: string): boolean {
  const file = g.tmpJson("fable-orch-stop", sessionId);
  if (!file || !isFile(g.fs, file)) return false;
  return readBlocked(g, file).has(ledger);
}

function recordReminder(g: Guard, sessionId: PyVal | undefined, ledger: string): void {
  const file = g.tmpJson("fable-orch-stop", sessionId);
  if (!file) return;
  const blocked = readBlocked(g, file);
  try {
    blocked.set(ledger, g.stamp());
    g.fs.writeFile(file, pyDumps(dict([["blocked", blocked]])));
  } catch {
    // best effort
  }
}

/** `run_guard`: the block decision as the text it prints, or "". */
function runGuard(g: Guard, data: PyDict): string {
  // Loop guard: we already blocked this stop once; let it through now.
  if (pyTruthy(data.get("stop_hook_active"))) return "";

  // Teammate check (ledger_guard_stop.py:673-676): dead under Pi (env.ts:46 sets FABLE_ORCH_TEAMMATE_STOP=1, so the Python skips it); here always "not a teammate".

  const sessionId = data.get("session_id");
  const badPath = g.loneSurrogateReason(data); // stricter than Python (ledger item 10)
  if (badPath !== null) return `${pyDumps(dict([["decision", "block"], ["reason", badPath]]))}\n`;
  const marker = g.markerDict(sessionId);
  let ledger: string | null;
  if (marker !== null) {
    // bound -> hold only that ledger; marker present but unbound -> never block
    ledger = g.boundLedger(sessionId);
    if (!ledger) {
      if (g.findLedger(data.get("cwd"))) g.metric("stop_suppressed", sessionId, [["reason", "unbound"]]);
      return "";
    }
  } else if (pyTruthy(sessionId) && g.pluginInstall()) {
    // plugin session whose marker is gone: unbound, never legacy discovery
    if (g.findLedger(data.get("cwd"))) g.metric("stop_suppressed", sessionId, [["reason", "no-marker"]]);
    return "";
  } else {
    // manual install, or no session id: legacy, session-agnostic discovery
    ledger = g.findLedger(data.get("cwd"));
    if (!ledger) return "";
  }

  let text: string;
  try {
    text = g.readText(ledger, "replace");
  } catch {
    return "";
  }

  const openItems = openItemFindAll(outsideFences(text));
  if (openItems.length === 0) return "";

  const mode = pyStrip(g.env("LEDGER_GUARD_STOP_MODE") || "once-per-session").toLowerCase();
  if (mode !== "every-turn") {
    if (alreadyReminded(g, sessionId, ledger)) {
      g.metric("stop_suppressed", sessionId, [["reason", "already-reminded"], ["ledger", ledger]]);
      return "";
    }
    recordReminder(g, sessionId, ledger);
  }

  g.metric("stop_block", sessionId, [["open", BigInt(openItems.length)], ["ledger", ledger]]);
  const preview = openItems
    .slice(0, 10)
    .map((line) => Array.from(pyStrip(line)).slice(0, 200).join(""))
    .join("\n");
  const more = openItems.length > 10 ? `\n(+${openItems.length - 10} more)` : "";
  const reason =
    `LEDGER GUARD: ${ledger} still has ${openItems.length} ` +
    `open item(s):\n${preview}${more}\n\n` +
    "If you are CLOSING a workflow: address each item and mark it '- [x]' " +
    "(only after verification confirms it) with `ledger mark N`, or " +
    "'- [~] deferred: <reason>' with user approval via " +
    '`ledger defer N "<reason>"`, and run the fresh-agent verification phase if you ' +
    "haven't. If you are NOT closing a workflow, acknowledge the open-item " +
    "count in one short line and stop — this reminder fires once per " +
    "session. Archive the ledger (rename to LEDGER-<topic>-archive.md) " +
    "if the task is truly abandoned — doing so also unbinds this " +
    "session from it.";
  return `${pyDumps(dict([["decision", "block"], ["reason", reason]]))}\n`;
}

/** Python's stdout on Windows: text mode turns "\n" into "\r\n". */
const wire = (s: string, platform: string): string => (platform === "win32" ? s.replace(/\n/g, "\r\n") : s);

/** The program, synchronously (the fuzz target and the live tests call it; `main` wraps it). */
export function runStopGuard(ctx: GuardCtx, stdin: string): GuardResult {
  const g = new Guard(ctx);
  let data: PyDict | null = null;
  try {
    const v = pyJsonModel(stdin);
    data = isDict(v) ? v : null;
  } catch {
    data = null;
  }
  // before the try: the finally block's marker stamps and teammate sweep belong to the orchestration layer and are skipped too
  if (g.plainMode()) return { exit: 0, stdout: "", stderr: "" };
  let stdout = "";
  try {
    if (data !== null) stdout = runGuard(g, data);
  } catch {
    stdout = ""; // the guard fails open; it never crashes the hook pipeline
  }
  // finally (after the decision was flushed): the marker's mtime is read by the ownership check above, so touch and stamp only now
  const sessionId = data === null ? undefined : data.get("session_id");
  try {
    touchSessionFiles(g, sessionId);
  } catch {
    // ignored
  }
  try {
    stampLastStop(g, sessionId, data === null ? undefined : data.get("session_crons"));
  } catch {
    // ignored
  }
  // reap_idle_teammates: a no-op (see the header: env.ts:45 sets FABLE_ORCH_SWARM_CLEANUP=0)
  return { exit: 0, stdout: wire(stdout, g.platform), stderr: "" };
}

export const main: PortMain = async (_argv: string[], io: PortIo): Promise<PortOutput> =>
  runStopGuard({ fs: io.fs, env: io.env, cwd: io.cwd, now: () => io.now() }, io.stdin);
