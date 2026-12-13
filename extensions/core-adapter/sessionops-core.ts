// Session restart tool (plan session-ops), pure decisions. No fs, no spawn, no clock, no hc: the caller (sessionops.ts) reads the live files,
// the registry, the test-run and share stores and `hc get`, and passes everything in. Every function returns data; none throws.
//
// API (round 2 builds the tool on these):
//   sessionKind(i)            -> { kind: "shell" | "round" | "hand", why }          Decision 4
//   olderCode(live, installed)-> { older, why[] }                                    Decision 5
//   checkSession(i)           -> { ok, failures[], notes[] }                         Decision 6 (run twice; `lastHcCheck` right before the key)
//   roundRestartable(f, id, now) -> Reason[]                                         Decision 6, round facts
//   quitOutcome(i)            -> { outcome, hint? }                                  Decision 7 (poll up to QUIT_WAIT_MS; `final` on the last read)
//   startAgain(i)             -> keys | restart target | hand                        Decision 8 (`resumeKeys`, `LINE_CLEAR_KEYS`)
//   verifyStart(i)            -> { ok, why }                                         Decision 9
//   lostWaits(waits) / dialogEntry(e) / dialogText(entries, skipped)                 Decision 10
//   orderEntries(entries, back)                                                      Decision 11
//   makeQuitEntry / pruneQuit / parseQuitList / resumeDecision                       Decision 15
//   remoteTerminalOk(id) / remoteAddress(machine, id)                                Decision 14
// The key template types only fixed text and a UUID-validated session id: no field text reaches the keys.
import type { LiveFile } from "./livestate.ts";
import { TERMINAL_ID_RE } from "./remotewatch.ts";

export type SessionKind = "shell" | "round" | "hand";
/** A failed check or refused step: a fixed code (trace) and a one-line text (report). */
export interface Reason {
  code: string;
  text: string;
}
const reason = (code: string, text: string): Reason => ({ code, text });

/** A live file as read from disk; the fields the tool needs. */
export type LiveRec = Pick<LiveFile, "sessionId" | "pid" | "cwd"> & Partial<Omit<LiveFile, "sessionId" | "pid" | "cwd">>;

/** `hc get <terminal> --json` (hc 0.1.23); every field optional so a missing one is a failed check. */
export interface HcGet {
  address?: string;
  pid?: number;
  state?: string;
  foreground?: { pid?: number; cwd?: string };
  status?: { app?: string; state?: string };
  records?: Record<string, { state?: string }>;
}

/** The registry entry of a round as read from `sessions.json` (shape from a real entry); `liveJsonSessionId` is the session id in the handoff's `live.json`. */
export interface RegEntry {
  backend?: string;
  hc?: { address?: string } | null;
  child?: string;
  label?: string;
  parent?: string | null;
  status?: string;
  machine?: string | null;
  liveJsonSessionId?: string | null;
}

/** Facts for "can Python restart this round" (foreman_session.py:3580-3595, :3770-3788), read by the caller. */
export interface RoundFacts {
  status?: string;
  backend?: string;
  /** Registry `restartedEpoch` in seconds. */
  restartedEpoch?: number | null;
  /** A fresh `panes/<sid>.lock` exists. */
  lockFresh: boolean;
  /** The parent as the registry or the handoff's `parent` file gives it. */
  parent?: string | null;
  handoffParentFile: boolean;
  liveJsonSessionId?: string | null;
  cwd?: string | null;
}

export interface TestRunRec {
  state?: string;
  pid?: number;
  owner?: string;
}
export interface ShareRec {
  sessionId: string;
  closed?: boolean;
  expiresAt: number;
}

/** The three terms of the code stamps the installed side has; `piVersion` is null where unknown (a Bun binary, no package.json). */
export interface Installed {
  harness: { version: string | null; commit: string | null };
  piVersion: string | null;
}

export const DEAD_MS = 90_000;
export const QUIT_WAIT_MS = 15_000;
export const VERIFY_WAIT_MS = 30_000;
export const QUIT_LIST_TTL_MS = 7 * 24 * 3600 * 1000;
export const RESTART_GRACE_S = 60;
/** The live `waits` list is capped at 20 entries (livestate.ts MAX_WAITS). */
export const WAITS_CAP = 20;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** POSIX: bash's Ctrl+U deletes only before the cursor, so Ctrl+E (end of line) comes first. Windows PowerShell: Escape clears the line. */
export const LINE_CLEAR_KEYS = { posix: ["ctrl+e", "ctrl+u"], win32: ["escape"] } as const;

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** Live file with a fresh heartbeat and a living pid (and not done). */
export function isRunning(live: LiveRec | null | undefined, now: number, pidAlive: (pid: number) => boolean): boolean {
  if (!live || !num(live.pid) || live.state === "done") return false;
  const beat = typeof live.heartbeatAt === "string" ? Date.parse(live.heartbeatAt) : NaN;
  return Number.isFinite(beat) && now - beat <= DEAD_MS && pidAlive(live.pid);
}

// ---- Decision 4: kinds ------------------------------------------------------------------------------------------------------------------

export interface KindInput {
  live: LiveRec;
  registry: RegEntry[];
  hc: HcGet | null;
  /** The agent dir is the default `<home>/.pi/agent`. */
  defaultAgentDir: boolean;
}
/** From structured facts only. `hand`: the caller prints the existing restart line. The registry decides `round`, not pid equality. */
export function sessionKind(i: KindInput): { kind: SessionKind; why: string } {
  const l = i.live;
  const hand = (why: string) => ({ kind: "hand" as const, why });
  if (!UUID_RE.test(l.sessionId)) return hand("the session id is not a UUID");
  if (!i.defaultAgentDir) return hand("a custom settings folder");
  if (str(l.paneId)) return hand("an Herdr pane, not an hc terminal");
  if (!str(l.hcTerminal)) return hand("no hc terminal");
  const reg = i.registry.find((e) => e.backend === "hc" && str(e.child) && (e.child === l.intercomId || e.liveJsonSessionId === l.sessionId) && e.hc?.address === l.hcTerminal);
  if (reg) return { kind: "round", why: "a round of the registry" };
  if (i.registry.some((e) => e.backend === "hc" && e.hc?.address === l.hcTerminal)) return hand("the registry names another session for this terminal");
  const h = i.hc;
  if (!h || !num(h.pid) || !num(h.foreground?.pid)) return hand("the terminal cannot be read");
  if (h.pid === l.pid) return hand("Pi is the root program of its terminal");
  if (h.foreground!.pid === l.pid) return { kind: "shell", why: "Pi runs in front of a shell" };
  return hand("the terminal's foreground is not this Pi");
}

// ---- Decision 5: older code -------------------------------------------------------------------------------------------------------------

const sameStamp = (a: unknown, b: Installed["harness"]): boolean => !!a && typeof a === "object" && (a as { version?: unknown }).version === b.version && (a as { commit?: unknown }).commit === b.commit;

/** Harness stamp differs or is missing, or the Pi stamp is missing (always older) or differs from a known installed Pi version. */
export function olderCode(live: LiveRec, installed: Installed): { older: boolean; why: string[] } {
  const why: string[] = [];
  if (!sameStamp(live.harness, installed.harness)) why.push("pi-foreman code differs");
  const pv = live.pi?.version;
  if (!str(pv)) why.push("no Pi version stamp");
  else if (installed.piVersion !== null && pv !== installed.piVersion) why.push(`Pi ${pv} runs, ${installed.piVersion} is installed`);
  return { older: why.length > 0, why };
}

// ---- Decision 6: checks -----------------------------------------------------------------------------------------------------------------

/** The registry records a parent on another machine (`<id>@<machine>`): the restart command does not handle that round from here. */
export const roundParentRemote = (parent: string | null | undefined): boolean => typeof parent === "string" && /^[^@]+@[^@]+$/.test(parent);

/** Round facts missing for a Python restart; empty = restartable. */
export function roundRestartable(f: RoundFacts | null | undefined, sessionId: string, nowMs: number): Reason[] {
  if (!f) return [reason("round-facts", "the round's registry entry could not be read")];
  const out: Reason[] = [];
  if (f.status !== "open") out.push(reason("round-not-open", "the registry entry is not open"));
  if (f.backend !== "hc") out.push(reason("round-backend", "the round does not run in an hc terminal"));
  if (num(f.restartedEpoch) && nowMs / 1000 - f.restartedEpoch >= 0 && nowMs / 1000 - f.restartedEpoch < RESTART_GRACE_S) out.push(reason("round-starting", "it was restarted less than 60 s ago"));
  if (f.lockFresh) out.push(reason("round-locked", "another run holds the session lock"));
  if (!str(f.parent) || roundParentRemote(f.parent)) out.push(reason("round-parent", "no usable local parent id"));
  if (!f.handoffParentFile) out.push(reason("round-handoff", "the handoff folder has no parent file"));
  if (f.liveJsonSessionId !== sessionId) out.push(reason("round-live-json", "the handoff's live.json does not name this session"));
  if (!str(f.cwd)) out.push(reason("round-cwd", "the registry entry has no folder"));
  return out;
}

export interface CheckInput {
  live: LiveRec;
  now: number;
  pidAlive: (pid: number) => boolean;
  kind: SessionKind;
  /** The fresh `hc get`; null when hc failed or is absent. */
  hc: HcGet | null;
  /** Live records of the test-run store (`.done` files already skipped). */
  testRuns: TestRunRec[];
  shares: ShareRec[];
  round?: RoundFacts | null;
  /** The session file exists (false: no turn yet, nothing to resume); absent: unknown, no check. */
  hasHistory?: boolean;
}

/** All checks of Decision 6 at once: each failure is its own reason; `notes` are the dialog lines for fields older code cannot report. */
export function checkSession(i: CheckInput): { ok: boolean; failures: Reason[]; notes: string[] } {
  const l = i.live;
  const f: Reason[] = [];
  const notes: string[] = [];
  if (i.kind === "hand") f.push(reason("hand", "this session gets a printed command, not a restart"));
  const beat = typeof l.heartbeatAt === "string" ? Date.parse(l.heartbeatAt) : NaN;
  if (!Number.isFinite(beat) || i.now - beat > DEAD_MS) f.push(reason("heartbeat", "its live file is stale"));
  if (!num(l.pid) || !i.pidAlive(l.pid)) f.push(reason("pid-dead", "its process is gone"));
  if (l.presence !== "idle" && l.presence !== "waiting-external") f.push(reason("not-idle", `it is not idle (${l.presence ?? "unknown"})`));
  if (l.blockedOn) f.push(reason("blocked", l.blockedOn === "owner" ? "a dialog or question waits for the owner" : "it waits for its parent's answer"));
  if ((l.runs ?? []).some((r) => r.endedAt === null)) f.push(reason("run-open", "a helper (subagent) runs"));
  if ((l.tasks ?? []).length > 0) f.push(reason("task-running", "a background task runs"));
  const tag = `session:${l.pid}:`;
  if (i.testRuns.some((r) => (r.state === "waiting" || r.state === "running") && num(r.pid) && i.pidAlive(r.pid) && typeof r.owner === "string" && r.owner.startsWith(tag))) f.push(reason("test-run", "its own test run is queued or running (a quit stops it)"));
  if (i.shares.some((s) => s.sessionId === l.sessionId && !s.closed && s.expiresAt > i.now)) f.push(reason("share-open", "it has an open share (a quit closes it)"));
  // new fields: written together with the `pi` stamp, so a stamp with a missing boolean is a failed check, not older code
  const stamped = l.pi !== undefined;
  const flagMissing = (v: unknown, note: string): boolean => {
    if (typeof v === "boolean") return false;
    if (stamped) return true;
    notes.push(note);
    return false;
  };
  let incomplete = false;
  if (flagMissing(l.editorEmpty, "this session runs older code and cannot report an unsent draft: one character of it can be lost")) incomplete = true;
  if (flagMissing(l.scriptJob, "this session runs older code: a running owner script would stop")) incomplete = true;
  if (flagMissing(l.shareJoined, "this session runs older code: a joined shared plan would end")) incomplete = true;
  if (incomplete) f.push(reason("live-fields", "its live file has a Pi stamp but not all new fields"));
  if (l.editorEmpty === false) f.push(reason("draft", "the input line holds an unsent draft"));
  if (l.scriptJob === true) f.push(reason("script-job", "an owner script runs or its dialog is open (a quit stops it)"));
  if (l.shareJoined === true) f.push(reason("share-joined", "it joined a shared plan (a quit ends it)"));
  if (i.hasHistory === false) f.push(reason("no-history", "it has no saved history yet (no message sent), so it cannot be resumed"));
  f.push(...hcFailures(i.hc, l));
  if (i.kind === "shell" && i.hc && num(i.hc.pid) && num(i.hc.foreground?.pid) && !(i.hc.pid !== l.pid && i.hc.foreground!.pid === l.pid)) f.push(reason("kind-shell", "the terminal no longer shows Pi in front of a shell"));
  if (i.kind === "round" && i.hc && num(i.hc.foreground?.pid) && i.hc.foreground!.pid !== l.pid) f.push(reason("kind-round", "Pi is not the program in front in the round's terminal"));
  if (i.kind === "round") f.push(...roundRestartable(i.round, l.sessionId, i.now));
  return { ok: f.length === 0, failures: f, notes };
}

function hcFailures(h: HcGet | null, l: LiveRec): Reason[] {
  if (!h) return [reason("hc-missing", "hc did not answer for its terminal")];
  const out: Reason[] = [];
  if (!str(h.state) || !str(h.status?.app) || !str(h.status?.state) || !num(h.pid) || !num(h.foreground?.pid) || !str(h.address) || (h.records !== undefined && (typeof h.records !== "object" || h.records === null))) return [reason("hc-field", "an hc field is missing (the hc version may have changed)")];
  if (h.state !== "live") out.push(reason("hc-state", `the terminal is ${h.state}`));
  if (h.status!.app !== "pi") out.push(reason("hc-app", `the terminal runs ${h.status!.app}, not Pi`));
  out.push(...lastHcCheck(h));
  if (Object.values(h.records ?? {}).some((r) => r?.state === "working")) out.push(reason("hc-record", "a record of the terminal says working"));
  if (h.address !== l.hcTerminal) out.push(reason("hc-terminal", "the terminal id differs from the live file's"));
  return out;
}

/** The last step before the key: `status.state` is neither working nor blocked (and is there). */
export function lastHcCheck(h: HcGet | null): Reason[] {
  const s = h?.status?.state;
  if (!str(s)) return [reason("hc-field", "an hc field is missing (the hc version may have changed)")];
  return s === "working" || s === "blocked" ? [reason("hc-working", `the terminal reads ${s}`)] : [];
}

// ---- Decision 7: quit ------------------------------------------------------------------------------------------------------------------

export type QuitOutcome = "quit" | "terminal-closed" | "shell-not-in-front" | "did-not-quit" | "not-verified" | "pending";
export const ESC_HINT = "press Esc in that terminal";

export interface QuitInput {
  kind: SessionKind;
  /** The terminal's root program pid before the key and Pi's pid. */
  rootPid: number;
  piPid: number;
  /** `hc get` after the key; null when hc failed. */
  hc: HcGet | null;
  /** Pi's process lives: true or false when known, null when it cannot be told (another machine, terminal unreadable). */
  piAlive: boolean | null;
  /** The last read of the 15 s wait: no outcome is `pending` any more. */
  final: boolean;
}
/**
 * Shell: done when `foreground.pid` equals the root pid and Pi is gone. Round: done when the terminal is `finished` or Pi is gone.
 * `piAlive` null (the caller cannot tell: another machine, a terminal that cannot be read) at the end is `not-verified` (Pi may have exited), never `quit` and never `did-not-quit`.
 */
export function quitOutcome(i: QuitInput): { outcome: QuitOutcome; hint?: string } {
  const h = i.hc;
  const finished = h?.state === "finished";
  const end = (outcome: QuitOutcome, hint?: string) => (i.final ? { outcome, ...(hint ? { hint } : {}) } : { outcome: "pending" as const });
  if (i.kind === "round") {
    if (finished || i.piAlive === false) return { outcome: "quit" };
  } else {
    if (finished) return { outcome: "terminal-closed" };
    if (i.piAlive === false && h && num(h.foreground?.pid)) return h.foreground!.pid === i.rootPid ? { outcome: "quit" } : end("shell-not-in-front");
    // Pi is gone but the terminal does not say what stands in front: the quit is real, its state is not proven
    if (i.piAlive === false && h) return end("not-verified");
  }
  if (i.piAlive === null) return end("not-verified");
  return end("did-not-quit", ESC_HINT);
}

// ---- Decision 8: start again -----------------------------------------------------------------------------------------------------------

/** `p i space - - s e s s i o n space <uuid chars> enter`, preceded by the line-clear keys. Null when the id is not a lower-case UUID. */
export function resumeKeys(sessionId: string, platform: string): string[] | null {
  if (!UUID_RE.test(sessionId)) return null;
  const clear = platform === "win32" ? LINE_CLEAR_KEYS.win32 : LINE_CLEAR_KEYS.posix;
  return [...clear, ...Array.from("pi"), "space", "-", "-", ...Array.from("session"), "space", ...Array.from(sessionId), "enter"];
}

/** The same keys in the groups the tool types between two reads of the terminal: line clear, the fixed command words, the id, Enter. Null when the id is not a lower-case UUID. */
export function resumeKeyGroups(sessionId: string, platform: string): string[][] | null {
  if (!UUID_RE.test(sessionId)) return null;
  const clear = platform === "win32" ? LINE_CLEAR_KEYS.win32 : LINE_CLEAR_KEYS.posix;
  return [[...clear], [...Array.from("pi"), "space", "-", "-", ...Array.from("session"), "space"], Array.from(sessionId), ["enter"]];
}

/** The terminal still shows the shell the quit left in front: same terminal state, root and foreground pid and program as `base`, folder unchanged. */
export function shellFront(h: HcGet | null, base: { pid: number; foregroundPid: number; app: string | undefined; address?: string }, cwd: string, sameDir: (a: string, b: string) => boolean): boolean {
  return !!h && h.state === "live" && (base.address === undefined || h.address === base.address) && h.pid === base.pid && h.foreground?.pid === base.foregroundPid && h.status?.app === base.app && str(h.foreground?.cwd) && sameDir(h.foreground!.cwd!, cwd);
}

/** A word that may stand in a printed command: a label, child id or machine name (the registry's label form, dots allowed in names). */
export const SAFE_WORD_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const noControls = (v: string): string => v.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");

export interface HandInput {
  kind: SessionKind;
  sessionId: string;
  label?: string | null;
  child?: string | null;
  machine?: string | null;
  /** Absent or empty (a remote record without a folder): the line names no folder. */
  cwd?: string;
  /** ` --agent-dir '<dir>'` for a custom settings folder, else "". */
  agentFlag?: string;
  /** The session has quit already (a resume line): the line is only the start command. */
  alreadyQuit?: boolean;
}
/**
 * The line the owner can run by hand. No untrusted text becomes a command word: a round names its registry label (or child id) only when it
 * has the safe word form; a session names only a session id with the UUID form; the folder is shown quoted as text, not as a command word.
 * What fails validation gets a sentence with no command.
 */
export function handCommand(i: HandInput): string {
  const machineOk = !i.machine || SAFE_WORD_RE.test(i.machine);
  const prefix = i.machine ? (machineOk ? `on ${i.machine}: ` : "on its machine: ") : "";
  if (i.kind === "round") {
    const word = [i.label, i.child].find((w): w is string => typeof w === "string" && SAFE_WORD_RE.test(w));
    if (word && machineOk) return `foreman session restart ${word}${i.machine ? `@${i.machine}` : ""}`;
    return `${prefix}restart it from the session that opened it (its name or machine has no safe form, so no command is printed)`;
  }
  if (!UUID_RE.test(i.sessionId)) return `${prefix}resume it from its own terminal (its session id is not a valid UUID, so no command is printed)`;
  const start = `${str(i.cwd) ? `in the folder ${JSON.stringify(noControls(i.cwd))}` : "in its folder"}: pi --session ${i.sessionId}${i.agentFlag ?? ""}`;
  return `${prefix}${i.alreadyQuit ? "" : "quit it (/quit), then "}${start}`;
}

export interface StartInput {
  kind: SessionKind;
  sessionId: string;
  cwd: string;
  /** The label for a round, `<label>@<machine>` for a remote round, else the child id. */
  roundTarget?: string;
  /** `hc get` after the quit. */
  hc: HcGet | null;
  /** Local: realpath compare; remote: exact string compare. */
  sameDir: (a: string, b: string) => boolean;
  platform: string;
  /** Resume of a recorded quit: the terminal's root pid from the quit list. */
  expectRootPid?: number;
}
export type StartDecision = { action: "keys"; keys: string[] } | { action: "restart"; target: string } | { action: "hand"; reason: Reason };

export function startAgain(i: StartInput): StartDecision {
  const hand = (code: string, text: string): StartDecision => ({ action: "hand", reason: reason(code, text) });
  if (i.kind === "round") return str(i.roundTarget) ? { action: "restart", target: i.roundTarget } : hand("round-target", "the round has no restart target");
  if (i.kind !== "shell") return hand("hand", "this session gets a printed command");
  const h = i.hc;
  if (!h || h.state !== "live" || !num(h.pid) || !num(h.foreground?.pid) || !str(h.foreground?.cwd)) return hand("hc-field", "the terminal cannot be read");
  if (i.expectRootPid !== undefined && h.pid !== i.expectRootPid) return hand("terminal-reused", "the terminal id was reused by another shell");
  if (h.foreground!.pid !== h.pid) return hand("shell-not-in-front", "the shell is not in front");
  if (!i.sameDir(h.foreground!.cwd!, i.cwd)) return hand("other-folder", "the shell is in another folder than the session");
  const keys = resumeKeys(i.sessionId, i.platform);
  return keys ? { action: "keys", keys } : hand("session-id", "the session id is not a UUID");
}

// ---- Decision 9: verify ----------------------------------------------------------------------------------------------------------------

/** A live file for the same session id with a new live pid, a fresh heartbeat and the installed stamps (`stamps` false for a round, which the restart verb reports itself). */
export function verifyStart(i: { sessionId: string; oldPid: number; live: LiveRec | null; now: number; pidAlive: (pid: number) => boolean; installed: Installed; stamps: boolean }): { ok: boolean; why: string } {
  const l = i.live;
  if (!l || l.sessionId !== i.sessionId) return { ok: false, why: "no live file for the session yet" };
  if (l.pid === i.oldPid) return { ok: false, why: "the live file still shows the old process" };
  if (!isRunning(l, i.now, i.pidAlive)) return { ok: false, why: "the new process has no fresh heartbeat" };
  if (i.stamps && olderCode(l, i.installed).older) return { ok: false, why: "it runs, but not on the installed code" };
  return { ok: true, why: "running on a new process" };
}

// ---- Decision 10: dialog ----------------------------------------------------------------------------------------------------------------

/** The waits a quit loses: every kind except timers (survive) and `pr` (PR watches resume); at the list cap the dialog adds "and possibly more". */
export function lostWaits(waits: { kind: string; note?: string }[] | undefined): string[] {
  const all = waits ?? [];
  const out = all.filter((w) => w.kind !== "timer" && w.kind !== "pr").map((w) => (w.note ? `${w.kind}: ${w.note}` : w.kind));
  if (all.length >= WAITS_CAP) out.push("and possibly more");
  return out;
}

export interface DialogEntry {
  name: string;
  machine?: string | null;
  cwd: string;
  kind: SessionKind;
  losses: string[];
  notes: string[];
}
export function dialogEntry(e: DialogEntry): string[] {
  const head = `${e.name}${e.machine ? `@${e.machine}` : ""} (${e.kind}) in ${e.cwd}`;
  return [head, ...e.losses.map((w) => `  loses the wait ${w}`), ...e.notes.map((n) => `  ${n}`)];
}
export function dialogText(entries: DialogEntry[], skipped: { name: string; reasons: Reason[] }[], verb = "restart"): string {
  const lines = [`${verb} ${entries.length} session${entries.length === 1 ? "" : "s"}:`];
  for (const e of entries) lines.push(...dialogEntry(e));
  if (skipped.length > 0) {
    lines.push("skipped:");
    for (const s of skipped) lines.push(`${s.name}: ${s.reasons.map((r) => r.text).join("; ")}`);
  }
  return lines.join("\n");
}

// ---- Decision 11: order ----------------------------------------------------------------------------------------------------------------

export interface OrderEntry {
  kind: SessionKind;
  /** This session's intercom id and its parent's. */
  id: string | null;
  parent: string | null;
}
/** Shell sessions first, then rounds whose parent is not in the list or is already back (`back`), then the rest; stable inside each group. */
export function orderEntries<T extends OrderEntry>(entries: T[], back: ReadonlySet<string> = new Set()): T[] {
  const ids = new Set(entries.map((e) => e.id).filter(str));
  const rank = (e: T): number => (e.kind === "shell" ? 0 : e.parent === null || !ids.has(e.parent) || back.has(e.parent) ? 1 : 2);
  return entries.map((e, n) => ({ e, n })).sort((a, b) => rank(a.e) - rank(b.e) || a.n - b.n).map((x) => x.e);
}

// ---- Decision 15: quit list ------------------------------------------------------------------------------------------------------------

export interface QuitEntry {
  machine: string | null;
  terminal: string;
  sessionId: string;
  label: string | null;
  child: string | null;
  kind: SessionKind;
  cwd: string;
  rootPid: number;
  quitAt: number;
}
export const makeQuitEntry = (e: QuitEntry): QuitEntry => ({ machine: e.machine, terminal: e.terminal, sessionId: e.sessionId, label: e.label, child: e.child, kind: e.kind, cwd: e.cwd, rootPid: e.rootPid, quitAt: e.quitAt });

/** Entries older than 7 days are dropped. */
export function pruneQuit(list: QuitEntry[], now: number): QuitEntry[] {
  return list.filter((e) => now - e.quitAt <= QUIT_LIST_TTL_MS);
}

/** The file's content as a list; anything that is not a well-formed entry is dropped. */
export function parseQuitList(raw: unknown): QuitEntry[] {
  const arr = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray((raw as { entries?: unknown }).entries) ? (raw as { entries: unknown[] }).entries : [];
  const out: QuitEntry[] = [];
  for (const x of arr) {
    const e = x as Partial<QuitEntry> | null;
    if (!e || typeof e !== "object" || !str(e.terminal) || !str(e.sessionId) || !str(e.cwd) || !num(e.rootPid) || !num(e.quitAt) || (e.kind !== "shell" && e.kind !== "round")) continue;
    out.push({ machine: str(e.machine) ? e.machine : null, terminal: e.terminal, sessionId: e.sessionId, label: str(e.label) ? e.label : null, child: str(e.child) ? e.child : null, kind: e.kind, cwd: e.cwd, rootPid: e.rootPid, quitAt: e.quitAt });
  }
  return out;
}

export type ResumeDecision = { action: "drop"; reason: Reason } | StartDecision;
/** One entry of a `resume` call: already running drops it; a remote terminal id of the wrong form is skipped; then `startAgain` with the recorded root pid. */
export function resumeDecision(i: { entry: QuitEntry; live: LiveRec | null; now: number; pidAlive: (pid: number) => boolean; hc: HcGet | null; round?: RoundFacts | null; sameDir: (a: string, b: string) => boolean; platform: string }): ResumeDecision {
  const e = i.entry;
  if (isRunning(i.live, i.now, i.pidAlive)) return { action: "drop", reason: reason("already-running", "it runs already") };
  if (e.machine && !remoteTerminalOk(e.terminal)) return { action: "hand", reason: reason("terminal-id", "the terminal id has the wrong form") };
  if (e.kind === "round") {
    const bad = roundRestartable(i.round, e.sessionId, i.now);
    if (bad.length > 0) return { action: "hand", reason: bad[0] };
    const target = str(e.label) && e.machine ? `${e.label}@${e.machine}` : str(e.child) ? e.child : e.label ?? undefined;
    return startAgain({ kind: "round", sessionId: e.sessionId, cwd: e.cwd, ...(target ? { roundTarget: target } : {}), hc: i.hc, sameDir: i.sameDir, platform: i.platform });
  }
  return startAgain({ kind: "shell", sessionId: e.sessionId, cwd: e.cwd, hc: i.hc, sameDir: i.sameDir, platform: i.platform, expectRootPid: e.rootPid });
}

// ---- Decision 14: remote terminal ids ---------------------------------------------------------------------------------------------------

/** A terminal id from a remote answer must have the existing remote-address form before it reaches `hc`. */
export const remoteTerminalOk = (id: unknown): id is string => typeof id === "string" && TERMINAL_ID_RE.test(id);
/** `<machine>/<id>` for `hc keys` and `hc get`, or null when the id has the wrong form. */
export const remoteAddress = (machine: string, id: unknown): string | null => (remoteTerminalOk(id) && str(machine) && !machine.includes("/") ? `${machine}/${id}` : null);
