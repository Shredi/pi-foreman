// `foreman_session_restart` (plan session-ops): after an update, quit running sessions with Ctrl+D and start them again with the same history, on this
// machine or another, behind one owner dialog. Decisions are pure (sessionops-core.ts); the facts are read from disk (sessionops-facts.ts, for another
// machine through `foreman session-ops state --json`); this file does the I/O: `hc get`, `hc keys`, the dialog, the lock, the quit list, the trace.
// Only fixed key names and a UUID-validated session id reach `hc keys`; no field text is typed. One function (`judge`, `resumeVerdict`) applies the checks
// for the dry run, the dialog plan, the re-check after the owner's Yes and the last check before each key, so all four apply the same rules.
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PARENT_INTERCOM_ENV } from "./close.ts";
import { get } from "./config.ts";
import { agentDirFlag } from "./harnessid.mjs";
import type { DialogSpec } from "./ownerdialog.ts";
import { pidAlive as osPidAlive } from "./paneresume-core.ts";
import { runHc } from "./remotewatch.ts";
import type { HcRun } from "./remotewatch.ts";
import { CHILD_REFUSAL, openerIntercomId, ownerConfirmShaped, remoteRunner, sessionRestart } from "./session.ts";
import type { SessionDeps, SessionHost } from "./session.ts";
import type { Spawner } from "./spawn.ts";
import { QUIT_WAIT_MS, VERIFY_WAIT_MS, checkSession, dialogEntry, dialogText, handCommand, isRunning, lostWaits, makeQuitEntry, olderCode, orderEntries, parseQuitList, pruneQuit, quitOutcome, remoteAddress, remoteTerminalOk, resumeDecision, resumeKeyGroups, roundParentRemote, sessionKind, shellFront, startAgain, verifyStart } from "./sessionops-core.ts";
import type { DialogEntry, HcGet, Installed, QuitEntry, Reason, ResumeDecision, RoundFacts, SessionKind, StartDecision } from "./sessionops-core.ts";
import { realDeps } from "./sessionops-cli.ts";
import type { MachineFacts, RegRow, SessionFacts } from "./sessionops-facts.ts";
import { writeAtomic } from "./statefile.ts";

export const SESSION_RESTART_TOOL = "foreman_session_restart";
export const NO_UI_REFUSAL = "session restart refused [no_ui]: restarting sessions needs the owner's confirmation in an interactive Pi session. A dry run (dryRun true) needs none and shows what would happen.";
export const LOCK_HELD = "another restart call runs (state/session-ops/lock); nothing was done";
export const LOCK_STALE_MS = 10 * 60 * 1000;
export const SHELL_CLEAR_WARNING = "A shell session gets its resume line typed at the shell prompt: whatever stands unsent on that prompt line is erased first.";
const POLL_QUIT_MS = 500;
const POLL_VERIFY_MS = 1000;
const HC_TIMEOUT_MS = 3000;
const REMOTE_TIMEOUT_S = 20;
const MAX_NAMES = 50;
const MAX_ARGV_WORDS = 32;
const MAX_ARGV_WORD_LEN = 500;

export type Mode = "restart" | "quit" | "resume";
export type FactsResult = { ok: true; facts: MachineFacts } | { ok: false; why: string };

export interface OpsDeps {
  isChild: boolean;
  agentDir: string;
  /** This session's Pi session id, and its intercom id as a parent (registry `parent` of the rounds it opened). */
  selfSessionId: string;
  selfIntercomId: string;
  /** True for a session that has a parent (`PI_FOREMAN_PARENT_INTERCOM`): it may target only the sessions it opened. */
  hasParent: boolean;
  platform: string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  pidAlive: (pid: number) => boolean;
  hc: HcRun;
  /** `hc` can be run at all (HC_BIN or `hc` on PATH). */
  hcPresent: () => Promise<boolean>;
  /** The machine's facts: this machine (null) from disk, another over `hc exec`. */
  facts: (machine: string | null, signal?: AbortSignal) => Promise<FactsResult>;
  /** The names of `sessions.machines`. */
  machines: string[];
  /** The owner's yes/no in the owner-dialog shape; absent without an interactive UI. */
  confirm?: (spec: DialogSpec, signal?: AbortSignal) => Promise<boolean>;
  /** `foreman_session.py restart <target>` through sessionRestart. */
  restart: (target: string) => Promise<{ text: string; ok: boolean }>;
  /** A usable Python exists for the restart command (a round restart needs it); absent counts as yes. */
  pythonOk?: boolean;
  /** Real-path compare of two folders on this machine. */
  sameDirLocal: (a: string, b: string) => boolean;
  trace?: (rec: Record<string, unknown>) => void;
}

// ---- lock and quit list -----------------------------------------------------------------------------------------------------------------
//
// One lock file, `state/session-ops/lock`, made by an exclusive create (a fully written temporary file linked to the name: link() fails when the
// name exists, so a reader never sees a half-written file and of two takers that find no lock exactly one creates it). A lock whose process is
// gone, or that was not refreshed for 10 minutes, is removed and the create is tried once more; when that fails too the call is busy.
// Accepted limit (owner ruling): an old lock of a crashed call plus two callers that each see it as stale within milliseconds can both take it
// (each removes the file and creates its own). A restart is asked for by a person, so this is rare; docs/sessions.md and docs/safety.md say so.

const opsDir = (agentDir: string): string => path.join(agentDir, "pi-foreman", "state", "session-ops");
const lockFile = (agentDir: string): string => path.join(opsDir(agentDir), "lock");
const quitFile = (agentDir: string): string => path.join(opsDir(agentDir), "quit.json");

interface LockDoc {
  pid: number;
  startedAt: number;
  refreshedAt: number;
}
function readLock(agentDir: string): LockDoc | null {
  let raw: string;
  try {
    raw = fs.readFileSync(lockFile(agentDir), "utf8");
  } catch {
    return null;
  }
  try {
    // `refreshed`/`started` are the names the first version wrote
    const d = JSON.parse(raw) as Record<string, unknown>;
    const refreshedAt = d.refreshedAt ?? d.refreshed;
    const startedAt = d.startedAt ?? d.started;
    if (typeof d.pid === "number" && typeof refreshedAt === "number") return { pid: d.pid, startedAt: typeof startedAt === "number" ? startedAt : refreshedAt, refreshedAt };
  } catch {
    // unreadable content counts as a stale lock
  }
  return { pid: -1, startedAt: 0, refreshedAt: 0 };
}
const docHeld = (d: Pick<OpsDeps, "pidAlive" | "now">, l: LockDoc | null): boolean => !!l && l.pid > 0 && d.pidAlive(l.pid) && d.now() - l.refreshedAt <= LOCK_STALE_MS;

/** The `startedAt` of the lock this process holds, by settings folder: release removes the file only while it still carries it. */
const heldLocks = new Map<string, number>();

/** Held: a lock file whose process lives and that was refreshed within 10 minutes. */
export function lockHeld(d: Pick<OpsDeps, "agentDir" | "pidAlive" | "now">): boolean {
  return docHeld(d, readLock(d.agentDir));
}
/** One exclusive create; false when the name exists (or the folder cannot be written). */
function createLock(d: Pick<OpsDeps, "agentDir" | "now">): boolean {
  const doc: LockDoc = { pid: process.pid, startedAt: d.now(), refreshedAt: d.now() };
  const tmp = path.join(opsDir(d.agentDir), `.lock-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600 });
    fs.linkSync(tmp, lockFile(d.agentDir));
    heldLocks.set(d.agentDir, doc.startedAt);
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // gone already
    }
  }
}
export function takeLock(d: Pick<OpsDeps, "agentDir" | "pidAlive" | "now">): boolean {
  fs.mkdirSync(opsDir(d.agentDir), { recursive: true });
  if (createLock(d)) return true;
  if (docHeld(d, readLock(d.agentDir))) return false;
  try {
    fs.unlinkSync(lockFile(d.agentDir)); // dead or stale holder
  } catch {
    // gone already
  }
  return createLock(d); // a second EEXIST means another taker was faster: busy
}
/** Rewrites this process's own lock file with a new refresh time; nothing when the file is not ours any more. */
function refreshLock(d: OpsDeps): void {
  const mine = heldLocks.get(d.agentDir);
  const l = mine === undefined ? null : readLock(d.agentDir);
  if (!l || l.pid !== process.pid || l.startedAt !== mine) return;
  try {
    writeAtomic(lockFile(d.agentDir), { ...l, refreshedAt: d.now() });
  } catch {
    // the lock stays as it was; staleness takes it after 10 minutes
  }
}
/** Removes the lock file only when its content is still this process's own. */
function dropLock(d: OpsDeps): void {
  const mine = heldLocks.get(d.agentDir);
  heldLocks.delete(d.agentDir);
  const l = mine === undefined ? null : readLock(d.agentDir);
  if (!l || l.pid !== process.pid || l.startedAt !== mine) return;
  try {
    fs.unlinkSync(lockFile(d.agentDir));
  } catch {
    // gone already
  }
}

export function readQuitList(d: Pick<OpsDeps, "agentDir" | "now">): QuitEntry[] {
  try {
    return pruneQuit(parseQuitList(JSON.parse(fs.readFileSync(quitFile(d.agentDir), "utf8"))), d.now());
  } catch {
    return [];
  }
}
const sameEntry = (a: QuitEntry, b: QuitEntry): boolean => a.sessionId === b.sessionId && a.machine === b.machine && a.terminal === b.terminal;
function addQuit(d: OpsDeps, e: QuitEntry): void {
  const list = readQuitList(d).filter((x) => !sameEntry(x, e));
  writeAtomic(quitFile(d.agentDir), { v: 1, entries: [...list, e] });
}
function removeQuit(d: OpsDeps, e: QuitEntry): void {
  try {
    writeAtomic(quitFile(d.agentDir), { v: 1, entries: readQuitList(d).filter((x) => !sameEntry(x, e)) });
  } catch {
    // the entry stays; a later resume drops it as running
  }
}

// ---- hc ---------------------------------------------------------------------------------------------------------------------------------

async function hcGetOf(d: OpsDeps, address: string): Promise<HcGet | null> {
  const r = await d.hc(["get", address, "--json"], HC_TIMEOUT_MS);
  if (r.error || r.timedOut || r.overflow || r.code !== 0) return null;
  try {
    const o: unknown = JSON.parse(r.stdout.toString("utf8"));
    return o && typeof o === "object" && !Array.isArray(o) ? (o as HcGet) : null;
  } catch {
    return null;
  }
}
/** `sent`: hc said yes. `failed`: hc answered with an error, the key did not go. `unknown`: no clean answer (timeout, spawn error): the key may have gone. */
type KeyResult = "sent" | "failed" | "unknown";
async function hcKeysOf(d: OpsDeps, address: string, keys: string[]): Promise<KeyResult> {
  const r = await d.hc(["keys", address, ...keys], HC_TIMEOUT_MS);
  if (!r.error && !r.timedOut && r.code === 0) return "sent";
  return !r.error && !r.timedOut && r.code !== null ? "failed" : "unknown";
}

// ---- the one check ----------------------------------------------------------------------------------------------------------------------

/**
 * The one approved target of a session, built when the dialog is shown and never changed after: every check before a key (the exit key, the line clear,
 * each typed chunk, Enter) reads the terminal and the live facts afresh and compares them with it. Any difference stops that session with no further key.
 */
interface Target {
  machine: string | null;
  /** The `hc` address (`<machine>/<id>` there) and the bare terminal id of the live file. */
  address: string;
  terminal: string;
  sessionId: string;
  kind: SessionKind;
  /** The folder the live file shows, and the folder of the registry row (round). */
  cwd: string;
  rowCwd: string | null;
  /** Pi's pid. */
  pid: number;
  intercomId: string | null;
  parentIntercom: string | null;
  rowChild: string | null;
  rowParent: string | null;
  /** The waits a quit loses, as the dialog listed them. */
  lost: string[];
  /** The terminal's root program pid and the program in front. */
  rootPid: number;
  foregroundPid: number;
  app: string | undefined;
  /** The machine's settings folder state when the dialog showed. */
  defaultAgentDir: boolean;
  agentDir: string | undefined;
}
/** The terminal as a start expects it when it types: the shell in front after the quit. */
interface Front {
  terminal: string;
  rootPid: number;
  foregroundPid: number;
  app: string | undefined;
}

interface Fresh {
  facts: MachineFacts;
  sf: SessionFacts;
  /** The latest `hc get` (null: hc failed or is absent). */
  hc: HcGet | null;
  /** The registry of this machine (the caller's own, for scope and for the route to a remote round). */
  localRows: RegRow[];
}

interface Verdict {
  kind: SessionKind;
  handWhy: string;
  failures: Reason[];
  notes: string[];
  row: RegRow | null;
  round: RoundFacts | null;
  roundTarget?: string;
  address: string | null;
  hc: HcGet | null;
  target: Target | null;
  /** A session with a parent may act only on the sessions it opened. */
  notOwned: boolean;
}

const nameOf = (sf: SessionFacts, row: RegRow | null): string => row?.label ?? sf.live.label ?? sf.live.sessionId.slice(0, 8);
const machineTag = (m: string | null): string => (m ? `@${m}` : "");

const rowOf = (facts: MachineFacts, l: SessionFacts["live"]): RegRow | null =>
  facts.registry.find((e) => e.backend === "hc" && !!e.child && (e.child === l.intercomId || e.liveJsonSessionId === l.sessionId) && e.hc?.address === l.hcTerminal) ?? null;

const roundFactsOf = (row: RegRow | null): RoundFacts | null =>
  row ? { status: row.status, backend: row.backend, restartedEpoch: row.restartedEpoch ?? null, lockFresh: row.files?.lockFresh ?? false, parent: row.parent ?? null, handoffParentFile: row.files?.parentFile ?? false, liveJsonSessionId: row.files?.liveJsonSessionId ?? null, cwd: row.cwd ?? null } : null;

function sameDirFor(d: OpsDeps, machine: string | null): (a: string, b: string) => boolean {
  return machine ? (a, b) => a === b : d.sameDirLocal;
}

/** The `hc` address of a terminal id: the bare id here, `<machine>/<id>` there; null for an id of the wrong form (a bare id never carries a machine). */
function addressOf(machine: string | null, terminal: unknown): string | null {
  if (!remoteTerminalOk(terminal)) return null;
  return machine ? remoteAddress(machine, terminal) : terminal;
}

/** A remote `hc get` may answer with the full `<machine>/<id>` address: map it back to the bare terminal id the live file holds. */
function hcBare(machine: string | null, address: string | null, hc: HcGet | null): HcGet | null {
  if (!hc || !machine || !address || hc.address !== address) return hc;
  return { ...hc, address: address.slice(machine.length + 1) };
}

/** An open registry row of this caller that names the same child, terminal (bare, or `<machine>/<id>` for a mirrored remote one) and session as the target; a closed or mismatched row never authorizes. */
const ownsTarget = (d: OpsDeps, rows: RegRow[], machine: string | null, children: (string | undefined | null)[], terminal: string | null | undefined, sessionId: string): boolean =>
  !!terminal &&
  rows.some(
    (e) =>
      e.status === "open" &&
      e.parent === d.selfIntercomId &&
      (machine ? e.machine === machine : !e.machine) &&
      !!e.child &&
      children.includes(e.child) &&
      (e.hc?.address === terminal || (!!machine && e.hc?.address === `${machine}/${terminal}`)) &&
      (!e.liveJsonSessionId || e.liveJsonSessionId === sessionId),
  );

/**
 * Every check of Decision 6 and the revision rules, for one session, on the facts given. The dry run and the dialog plan call it with no `prior`;
 * the re-check after the Yes and the last check before the key call it with the snapshot the dialog showed, which adds: ownership and the live
 * identity unchanged, no new wait a quit would lose, and the same foreground program in the terminal.
 */
function judge(d: OpsDeps, machine: string | null, f: Fresh, prior: Target | null): Verdict {
  const { facts, sf, localRows } = f;
  const l = sf.live;
  const row = rowOf(facts, l);
  const terminal = typeof l.hcTerminal === "string" ? l.hcTerminal : null;
  const address = terminal ? addressOf(machine, terminal) : null;
  const hc = hcBare(machine, address, f.hc);
  const notOwned = d.hasParent && !ownsTarget(d, localRows, machine, [l.intercomId, row?.child], terminal, l.sessionId);
  let { kind, why } = sessionKind({ live: l, registry: facts.registry, hc, defaultAgentDir: facts.defaultAgentDir });
  const round = roundFactsOf(row);
  let roundTarget: string | undefined;
  if (!machine && l.sessionId === d.selfSessionId) {
    kind = "hand";
    why = "this is your own session (it cannot restart itself)";
  } else if (typeof l.cwd !== "string" || l.cwd.length === 0) {
    kind = "hand";
    why = "its live file names no folder";
  } else if (terminal && !address) {
    kind = "hand";
    why = "the terminal id has the wrong form";
  } else if (kind === "round") {
    if (machine) {
      const mine = localRows.find((e) => e.machine === machine && !!e.child && (e.child === l.intercomId || e.child === row?.child));
      if (mine?.label) roundTarget = `${mine.label}@${machine}`;
    } else roundTarget = row?.child;
    if (d.pythonOk === false) {
      kind = "hand";
      why = "no usable Python for the restart command (run /foreman doctor)";
    } else if (roundParentRemote(round?.parent)) {
      kind = "hand";
      why = "its parent is on another machine (the restart command does not handle that round from here)";
    } else if (!roundTarget) {
      kind = "hand";
      why = "this machine has no restart route to that round";
    }
  }
  const chk = checkSession({ live: l, now: facts.now, pidAlive: (p) => facts.alive.includes(p), kind, hc, testRuns: facts.testRuns, shares: facts.shares, round, ...(sf.hasHistory === undefined ? {} : { hasHistory: sf.hasHistory }) });
  const failures = chk.failures.filter((x) => x.code !== "hand");
  if (kind === "round" && row?.cwd && typeof l.cwd === "string" && !sameDirFor(d, machine)(row.cwd, l.cwd)) failures.push({ code: "round-folder", text: "the folder in the registry differs from the folder the round runs in (the restart would start it elsewhere than the dialog shows)" });
  const lost = lostWaits(l.waits);
  const usable = !!hc && typeof hc.pid === "number" && typeof hc.foreground?.pid === "number";
  if (prior) {
    if (prior.sessionId !== l.sessionId || prior.pid !== l.pid || prior.intercomId !== (l.intercomId ?? null) || prior.parentIntercom !== (l.parentIntercom ?? null) || prior.rowChild !== (row?.child ?? null) || prior.rowParent !== (row?.parent ?? null)) failures.push({ code: "owner-changed", text: "it changed since the dialog (another process, another parent or another registry entry)" });
    if (lost.some((w) => !prior.lost.includes(w))) failures.push({ code: "wait-new", text: "a new wait appeared since the dialog (a quit would lose it)" });
    if (usable && (hc!.foreground!.pid !== prior.foregroundPid || hc!.pid !== prior.rootPid || hc!.status?.app !== prior.app)) failures.push({ code: "foreground-moved", text: "the program in front in the terminal changed since the dialog" });
    if (prior.address !== address || prior.terminal !== terminal) failures.push({ code: "terminal-changed", text: "its terminal changed since the dialog" });
    if (typeof l.cwd !== "string" || !sameDirFor(d, machine)(l.cwd, prior.cwd) || (row?.cwd ?? null) !== prior.rowCwd) failures.push({ code: "folder-changed", text: "its folder (live file or registry) changed since the dialog" });
    if (facts.defaultAgentDir !== prior.defaultAgentDir || facts.agentDir !== prior.agentDir) failures.push({ code: "agent-dir", text: "its settings folder changed since the dialog" });
  }
  if (notOwned) failures.push({ code: "not-owned", text: "this session did not open it" });
  const target: Target | null = usable && address && terminal && typeof l.cwd === "string" ? { machine, address, terminal, sessionId: l.sessionId, kind, cwd: l.cwd, rowCwd: row?.cwd ?? null, pid: l.pid, intercomId: l.intercomId ?? null, parentIntercom: l.parentIntercom ?? null, rowChild: row?.child ?? null, rowParent: row?.parent ?? null, lost, rootPid: hc!.pid!, foregroundPid: hc!.foreground!.pid!, app: hc!.status?.app, defaultAgentDir: facts.defaultAgentDir, agentDir: facts.agentDir } : null;
  return { kind, handWhy: why, failures, notes: chk.notes, row, round, ...(roundTarget ? { roundTarget } : {}), address, hc, target, notOwned };
}

// ---- candidates -------------------------------------------------------------------------------------------------------------------------

interface Cand {
  name: string;
  machine: string | null;
  sf: SessionFacts;
  facts: MachineFacts;
  v: Verdict;
}
interface Plan {
  act: Cand[];
  skipped: { name: string; reasons: Reason[] }[];
  hands: { name: string; line: string }[];
}

/** The line to run by hand; the settings folder of a session with a custom one is named. */
function handLineOf(facts: MachineFacts, machine: string | null, agentDir: string, l: SessionFacts["live"], kind: SessionKind, row: RegRow | null, alreadyQuit = false): string {
  const custom = !facts.defaultAgentDir;
  const dir = machine ? facts.agentDir : agentDir;
  const roundish = kind === "round" || (!!(row?.label ?? l.label) && !!l.parentIntercom);
  return handCommand({ kind: roundish ? "round" : "shell", sessionId: l.sessionId, label: row?.label ?? l.label ?? null, child: row?.child ?? l.intercomId ?? null, machine, cwd: l.cwd, ...(alreadyQuit ? { alreadyQuit } : {}), ...(custom && dir ? { agentFlag: agentDirFlag(dir, machine ? "/" : undefined) as string } : {}) });
}
const handOf = (d: OpsDeps, c: Cand): string => handLineOf(c.facts, c.machine, d.agentDir, c.sf.live, c.v.kind, c.v.row);

function matches(name: string, sf: SessionFacts, facts: MachineFacts): boolean {
  const l = sf.live;
  if (name === l.sessionId || name === l.intercomId || name === l.label) return true;
  return facts.registry.some((e) => (e.label === name || e.child === name) && (e.child === l.intercomId || e.liveJsonSessionId === l.sessionId));
}

interface Params {
  sessions?: string[];
  all?: boolean;
  machine?: string;
  mode: Mode;
  dryRun: boolean;
}
type Parsed = { ok: true; p: Params } | { ok: false; text: string };

export function parseParams(raw: Record<string, unknown>, machines: string[]): Parsed {
  const fail = (text: string): Parsed => ({ ok: false, text: `session restart refused: ${text}` });
  const mode = raw.mode === undefined ? "restart" : raw.mode;
  if (mode !== "restart" && mode !== "quit" && mode !== "resume") return fail("mode is restart, quit or resume");
  const sessions = raw.sessions;
  if (sessions !== undefined && (!Array.isArray(sessions) || sessions.length === 0 || sessions.length > MAX_NAMES || sessions.some((s) => typeof s !== "string" || s.length === 0 || s.length > 200))) return fail(`sessions is a list of 1 to ${MAX_NAMES} names`);
  if (raw.all !== undefined && raw.all !== true) return fail("all is true or absent");
  if ((sessions === undefined) === (raw.all === undefined)) return fail("give exactly one of sessions and all");
  const machine = raw.machine;
  if (machine !== undefined && (typeof machine !== "string" || !machines.includes(machine))) return fail(`machine is one of sessions.machines (${machines.join(", ") || "none configured"})`);
  return { ok: true, p: { ...(sessions ? { sessions: sessions as string[] } : { all: true }), ...(typeof machine === "string" ? { machine } : {}), mode, dryRun: raw.dryRun === true } };
}

/** The sessions of one call: the named ones (each `name` or `name@machine`) or every running one on older code; with their checks. */
async function plan(d: OpsDeps, p: Params, hcOk: boolean, signal?: AbortSignal): Promise<Plan | { error: string }> {
  const out: Plan = { act: [], skipped: [], hands: [] };
  const local = await d.facts(null, signal);
  const localRows = local.ok ? local.facts.registry : [];
  const cache = new Map<string, MachineFacts>();
  if (local.ok) cache.set("", local.facts);
  const factsOf = async (m: string | null): Promise<FactsResult> => {
    const hit = cache.get(m ?? "");
    if (hit) return { ok: true, facts: hit };
    const r = await d.facts(m, signal);
    if (r.ok) cache.set(m ?? "", r.facts);
    return r;
  };
  const wanted: { name: string | null; machine: string | null }[] = p.all
    ? [{ name: null, machine: p.machine ?? null }]
    : (p.sessions ?? []).map((n) => {
        const at = n.lastIndexOf("@");
        return at > 0 ? { name: n.slice(0, at), machine: n.slice(at + 1) } : { name: n, machine: p.machine ?? null };
      });
  for (const w of wanted) {
    if (w.machine && !d.machines.includes(w.machine)) {
      out.skipped.push({ name: `${w.name}@${w.machine}`, reasons: [{ code: "machine", text: `${w.machine} is not in sessions.machines` }] });
      continue;
    }
    const fr = await factsOf(w.machine);
    if (!fr.ok) {
      if (w.name === null) return { error: fr.why };
      out.skipped.push({ name: `${w.name}${machineTag(w.machine)}`, reasons: [{ code: "facts", text: fr.why }] });
      continue;
    }
    const facts = fr.facts;
    const alive = (pid: number): boolean => facts.alive.includes(pid);
    const running = facts.sessions.filter((s) => s.running && alive(s.live.pid));
    const picked = w.name === null ? running.filter((s) => olderCode(s.live, facts.installed).older) : running.filter((s) => matches(w.name!, s, facts));
    if (w.name !== null && picked.length === 0) out.skipped.push({ name: `${w.name}${machineTag(w.machine)}`, reasons: [{ code: "not-found", text: "no running session of that name" }] });
    if (w.name !== null && picked.length > 1) {
      out.skipped.push({ name: `${w.name}${machineTag(w.machine)}`, reasons: [{ code: "ambiguous", text: "the name matches more than one running session" }] });
      continue;
    }
    for (const sf of picked) {
      if (out.act.some((c) => c.sf.live.sessionId === sf.live.sessionId && c.machine === w.machine) || out.hands.some((h) => h.name.startsWith(sf.live.sessionId))) continue;
      const terminal = sf.live.hcTerminal;
      const address = typeof terminal === "string" ? addressOf(w.machine, terminal) : null;
      const hc = hcOk && address ? await hcGetOf(d, address) : null;
      const v = judge(d, w.machine, { facts, sf, hc, localRows }, null);
      const c: Cand = { name: nameOf(sf, v.row), machine: w.machine, sf, facts, v };
      const tag = `${c.name}${machineTag(c.machine)}`;
      if (v.notOwned) {
        if (w.name !== null) out.skipped.push({ name: `${w.name}${machineTag(w.machine)}`, reasons: [{ code: "not-owned", text: "this session did not open it" }] });
        continue;
      }
      if (!hcOk || v.kind === "hand") out.hands.push({ name: tag, line: v.kind === "hand" ? `${handOf(d, c)} (${v.handWhy})` : handOf(d, c) });
      else if (v.failures.length > 0) out.skipped.push({ name: tag, reasons: v.failures });
      else out.act.push(c);
    }
  }
  return out;
}

// ---- resume plan ------------------------------------------------------------------------------------------------------------------------

function pickEntries(d: OpsDeps, p: Params): { entries: QuitEntry[]; missing: string[] } {
  const all = readQuitList(d);
  if (p.all) return { entries: all.filter((e) => (p.machine ?? null) === e.machine), missing: [] };
  const entries: QuitEntry[] = [];
  const missing: string[] = [];
  for (const n of p.sessions ?? []) {
    const at = n.lastIndexOf("@");
    const name = at > 0 ? n.slice(0, at) : n;
    const machine = at > 0 ? n.slice(at + 1) : p.machine ?? null;
    const hit = all.filter((e) => e.machine === machine && (e.sessionId === name || e.label === name || e.child === name));
    if (hit.length === 0) missing.push(n);
    for (const e of hit) if (!entries.includes(e)) entries.push(e);
  }
  return { entries, missing };
}

const entryName = (e: QuitEntry): string => `${e.label ?? e.sessionId.slice(0, 8)}${machineTag(e.machine)}`;
const SETTINGS_UNKNOWN = "(its settings folder is unknown: add the agent-dir option if that machine uses a custom one)";
/** The line to start a quit session by hand: the settings folder is named like in restart mode; a remote without known facts gets the note. */
function entryHand(d: OpsDeps, e: QuitEntry, facts: MachineFacts | null = null): string {
  const dir = e.machine ? facts?.agentDir : d.agentDir;
  const known = e.machine ? !!facts && (facts.defaultAgentDir || !!facts.agentDir) : true;
  const flag = dir && !(e.machine && facts?.defaultAgentDir) ? agentDirFlag(dir, e.machine ? "/" : undefined) : "";
  const line = handCommand({ kind: e.kind === "round" ? "round" : "shell", sessionId: e.sessionId, label: e.label, child: e.child, machine: e.machine, cwd: e.cwd, alreadyQuit: true, ...(flag ? { agentFlag: flag } : {}) });
  return !known && line.includes(`pi --session ${e.sessionId}`) ? `${line} ${SETTINGS_UNKNOWN}` : line;
}

/** What the dialog of a resume showed for one entry: a re-check after the Yes compares against it, like `Target` does for a restart. */
interface ResumeTarget {
  rowChild: string | null;
  rowParent: string | null;
  rowCwd: string | null;
  /** The shell in front of the terminal (null: a round, which types nothing). */
  front: Front | null;
  defaultAgentDir: boolean;
  agentDir: string | undefined;
}

/** What a resume does with one quit-list entry, on fresh facts; `prior` (the target the dialog showed) turns it into the re-check after the Yes. */
type RVerdict = { kind: "start"; dec: Extract<StartDecision, { action: "keys" | "restart" }>; address: string; oldPid: number; piPid: number | null; platform: string; target: ResumeTarget; facts: MachineFacts } | { kind: "drop"; reason: Reason } | { kind: "hand"; reason: Reason; facts?: MachineFacts } | { kind: "skip"; reasons: Reason[] };

const frontOf = (h: HcGet | null, terminal: string): Front | null => (h && h.address === terminal && typeof h.pid === "number" && typeof h.foreground?.pid === "number" ? { terminal, rootPid: h.pid, foregroundPid: h.foreground.pid, app: h.status?.app } : null);

async function resumeVerdict(d: OpsDeps, e: QuitEntry, localRows: RegRow[], prior: ResumeTarget | null, signal?: AbortSignal): Promise<RVerdict> {
  if (e.machine && !d.machines.includes(e.machine)) return { kind: "skip", reasons: [{ code: "machine", text: `${e.machine} is not in sessions.machines any more` }] };
  if (d.hasParent && !ownsTarget(d, localRows, e.machine, [e.child], e.terminal, e.sessionId)) return { kind: "skip", reasons: [{ code: "not-owned", text: "this session did not open it" }] };
  const address = addressOf(e.machine, e.terminal);
  if (!address) return { kind: "hand", reason: { code: "terminal-id", text: "the terminal id has the wrong form" } };
  const fr = await d.facts(e.machine, signal);
  if (!fr.ok) return { kind: "skip", reasons: [{ code: "facts", text: fr.why }] };
  const sf = fr.facts.sessions.find((s) => s.live.sessionId === e.sessionId);
  // an answer for another terminal address is no answer for this one
  const raw = hcBare(e.machine, address, await hcGetOf(d, address));
  const hc = raw && raw.address === e.terminal ? raw : null;
  const row = fr.facts.registry.find((r) => r.backend === "hc" && !!r.child && (r.child === e.child || r.liveJsonSessionId === e.sessionId)) ?? null;
  const round = roundFactsOf(row);
  if (e.kind === "round" && row?.cwd && !sameDirFor(d, e.machine)(row.cwd, e.cwd)) return { kind: "skip", reasons: [{ code: "round-folder", text: "the folder in the registry differs from the folder in the quit list" }] };
  const dec: ResumeDecision = resumeDecision({ entry: e, live: sf?.live ?? null, now: fr.facts.now, pidAlive: (p) => fr.facts.alive.includes(p), hc, round, sameDir: sameDirFor(d, e.machine), platform: e.machine ? fr.facts.platform : d.platform });
  if (dec.action === "drop") return { kind: "drop", reason: dec.reason };
  if (dec.action === "hand") return { kind: "hand", reason: dec.reason, facts: fr.facts };
  if (!fr.facts.defaultAgentDir) return { kind: "hand", reason: { code: "agent-dir", text: "that machine uses a custom settings folder now, which the typed command would not name" }, facts: fr.facts };
  if (dec.action === "restart" && d.pythonOk === false) return { kind: "hand", reason: { code: "no-python", text: "no usable Python for the restart command (run /foreman doctor)" }, facts: fr.facts };
  const front = dec.action === "keys" ? frontOf(hc, e.terminal) : null;
  if (dec.action === "keys" && !front) return { kind: "hand", reason: { code: "hc-field", text: "the terminal cannot be read" }, facts: fr.facts };
  const target: ResumeTarget = { rowChild: row?.child ?? null, rowParent: row?.parent ?? null, rowCwd: row?.cwd ?? null, front, defaultAgentDir: fr.facts.defaultAgentDir, agentDir: fr.facts.agentDir };
  if (prior) {
    if (prior.rowChild !== target.rowChild || prior.rowParent !== target.rowParent) return { kind: "skip", reasons: [{ code: "owner-changed", text: "its registry entry changed since the dialog" }] };
    if (prior.rowCwd !== target.rowCwd) return { kind: "skip", reasons: [{ code: "folder-changed", text: "its registry folder changed since the dialog" }] };
    if (prior.defaultAgentDir !== target.defaultAgentDir || prior.agentDir !== target.agentDir) return { kind: "skip", reasons: [{ code: "agent-dir", text: "its settings folder changed since the dialog" }] };
    if (prior.front?.rootPid !== front?.rootPid || prior.front?.foregroundPid !== front?.foregroundPid || prior.front?.app !== front?.app || prior.front?.terminal !== front?.terminal) return { kind: "skip", reasons: [{ code: "foreground-moved", text: "the terminal changed since the dialog" }] };
  }
  return { kind: "start", dec, address, oldPid: sf?.live.pid ?? e.rootPid, piPid: sf?.live.pid ?? null, platform: e.machine ? fr.facts.platform : d.platform, target, facts: fr.facts };
}

// ---- execution --------------------------------------------------------------------------------------------------------------------------

type Outcome = "restarted" | "quit" | "started-not-verified" | "skipped" | "did-not-quit" | "quit-hand" | "quit-unverified" | "refused" | "dropped";
interface Line {
  name: string;
  kind: SessionKind;
  outcome: Outcome;
  text: string;
  reason?: string;
}

function emit(d: OpsDeps, mode: Mode, kind: SessionKind, outcome: string, reason?: string): void {
  try {
    d.trace?.({ event: "session_ops", mode, kind, outcome, ...(reason ? { reason } : {}) });
  } catch {
    // a trace failure never stops a restart
  }
}

/**
 * The check before each typed chunk of a start: a fresh `hc get` shows the same terminal, root and foreground program and folder the approved target
 * expected, and a fresh read of the machine's live files shows the same settings folder state, no Pi process of the old session and no new run of the
 * session. Null: nothing changed; else the reason, and the caller types nothing more.
 */
async function typingStill(d: OpsDeps, a: { machine: string | null; address: string; cwd: string; sessionId: string; piPid: number | null; defaultAgentDir: boolean; agentDir: string | undefined }, front: Front): Promise<string | null> {
  const h = hcBare(a.machine, a.address, await hcGetOf(d, a.address));
  if (!shellFront(h, { pid: front.rootPid, foregroundPid: front.foregroundPid, app: front.app, address: front.terminal }, a.cwd, sameDirFor(d, a.machine))) return "the terminal changed";
  const fr = await d.facts(a.machine);
  if (!fr.ok) return "its machine's state cannot be read";
  const f = fr.facts;
  if (f.defaultAgentDir !== a.defaultAgentDir || f.agentDir !== a.agentDir) return "its settings folder changed";
  if (a.piPid !== null && f.alive.includes(a.piPid)) return "its old Pi process still lives";
  const sf = f.sessions.find((s) => s.live.sessionId === a.sessionId);
  if (sf && isRunning(sf.live, f.now, (p) => f.alive.includes(p))) return "the session runs again";
  return null;
}

async function verify(d: OpsDeps, machine: string | null, sessionId: string, oldPid: number): Promise<{ ok: boolean; why: string }> {
  let why = "no live file for the session yet";
  const t0 = d.now();
  for (let i = 0; i < Math.ceil(VERIFY_WAIT_MS / POLL_VERIFY_MS); i++) {
    if (d.now() - t0 >= VERIFY_WAIT_MS) break; // remote reads count against the 30 s too
    await d.sleep(POLL_VERIFY_MS);
    refreshLock(d);
    const fr = await d.facts(machine);
    if (!fr.ok) {
      why = fr.why;
      continue;
    }
    const sf = fr.facts.sessions.find((s) => s.live.sessionId === sessionId);
    const v = verifyStart({ sessionId, oldPid, live: sf?.live ?? null, now: fr.facts.now, pidAlive: (p) => fr.facts.alive.includes(p), installed: fr.facts.installed as Installed, stamps: true });
    why = v.why;
    if (v.ok) return v;
  }
  return { ok: false, why };
}

interface StartArgs {
  mode: Mode;
  name: string;
  kind: SessionKind;
  machine: string | null;
  address: string;
  entry: QuitEntry;
  sessionId: string;
  cwd: string;
  oldPid: number;
  /** The old Pi process: it must be gone when the resume line is typed. Null when no live file names it. */
  piPid: number | null;
  hand: string;
  decision: StartDecision;
  platform: string;
  /** The shell in front of the terminal as the approved target expects it; null: the terminal could not be read. */
  front: Front | null;
  defaultAgentDir: boolean;
  agentDir: string | undefined;
  signal: AbortSignal | undefined;
  /** A cancel stops the typing (a resume call has quit nothing yet); false after the exit key, so a started restart is finished. */
  honorAbort: boolean;
}
/** Starts a session again as `decision` says, verifies it, and removes its quit entry only when it is verified back. */
async function start(d: OpsDeps, a: StartArgs): Promise<Line> {
  const tag = `${a.name}${machineTag(a.machine)}`;
  const line = (outcome: Outcome, text: string, reason?: string): Line => ({ name: tag, kind: a.kind, outcome, text, ...(reason ? { reason } : {}) });
  if (a.decision.action === "hand") return line("quit-hand", `quit, not started again (${a.decision.reason.text}); ${a.hand}`, a.decision.reason.code);
  let restartText = "";
  if (a.decision.action === "keys") {
    const groups = resumeKeyGroups(a.sessionId, a.platform);
    if (!groups || groups.flat().join(" ") !== a.decision.keys.join(" ")) return line("quit-hand", `quit, not started again (the resume keys do not match the fixed template); ${a.hand}`, "keys-template");
    if (!a.front) return line("quit-hand", `quit, not started again (the terminal cannot be read); ${a.hand}`, "hc-field");
    // three chunks (the line clear, the command words with the id, Enter), each one `hc keys` call after a fresh check against the approved target
    const [clear, words, id, enter] = groups as [string[], string[], string[], string[]];
    for (const chunk of [clear, [...words, ...id], enter]) {
      if (a.honorAbort && a.signal?.aborted) return line("quit-hand", `quit; the call was cancelled before the resume line was typed; ${a.hand}`, "cancelled");
      const why = await typingStill(d, a, a.front);
      if (why) return line("quit-hand", `quit, but ${why} before the resume line was complete, so nothing more was typed; ${a.hand}`, "foreground-moved");
      if ((await hcKeysOf(d, a.address, chunk)) !== "sent") return line("quit-hand", `quit, but typing the resume command failed; ${a.hand}`, "keys-failed");
    }
  } else {
    const r = await d.restart(a.decision.target);
    restartText = r.text.split("\n")[0]?.slice(0, 200) ?? "";
    if (!r.ok) return line("refused", `quit, but the restart command refused: ${restartText}; ${a.hand}`, "restart-refused");
  }
  const v = await verify(d, a.machine, a.sessionId, a.oldPid);
  if (!v.ok) return line("started-not-verified", `started, not verified (${v.why})${restartText ? `: ${restartText}` : ""}${a.kind === "shell" ? "; look at that terminal: Pi may wait at a question (for example the folder trust question); the tool never answers it" : ""}`, "not-verified");
  removeQuit(d, a.entry);
  return line("restarted", `${a.mode === "resume" ? "resumed" : "restarted"}: ${v.why}${restartText ? ` (${restartText})` : ""}`);
}

async function quitOne(d: OpsDeps, mode: Mode, c: Cand, signal: AbortSignal | undefined): Promise<Line> {
  const tag = `${c.name}${machineTag(c.machine)}`;
  const l = c.sf.live;
  const t = c.v.target;
  const skip = (reasons: Reason[]): Line => ({ name: tag, kind: c.v.kind, outcome: "skipped", text: `skipped: ${reasons.map((r) => r.text).join("; ")}`, reason: reasons[0]?.code });
  if (!t) return skip([{ code: "terminal", text: "no usable terminal id" }]);
  const address = t.address;
  // The check against the approved target, on a fresh read of the live files and a fresh `hc get` (each call reads both again, none reuses an earlier read).
  const recheck = async (): Promise<{ v: Verdict; facts: MachineFacts } | { line: Line }> => {
    const fr = await d.facts(c.machine, signal);
    if (!fr.ok) return { line: skip([{ code: "facts", text: fr.why }]) };
    const sf = fr.facts.sessions.find((s) => s.live.sessionId === l.sessionId);
    if (!sf) return { line: skip([{ code: "gone", text: "its live file is gone" }]) };
    let localRows = fr.facts.registry;
    if (c.machine) {
      const lf = await d.facts(null, signal);
      localRows = lf.ok ? lf.facts.registry : [];
    }
    const v = judge(d, c.machine, { facts: fr.facts, sf, hc: await hcGetOf(d, address), localRows }, t);
    if (v.kind !== t.kind) return { line: skip([{ code: "kind-changed", text: `it is not a ${t.kind} session any more (${v.handWhy})` }]) };
    if (v.failures.length > 0) return { line: skip(v.failures) };
    return { v, facts: fr.facts };
  };
  const first = await recheck();
  if ("line" in first) return first.line;
  const entry = makeQuitEntry({ machine: c.machine, terminal: t.terminal, sessionId: t.sessionId, label: c.v.row?.label ?? l.label ?? null, child: c.v.row?.child ?? l.intercomId ?? null, kind: t.kind, cwd: t.cwd, rootPid: t.rootPid, quitAt: d.now() });
  if (parseQuitList([entry]).length !== 1) return skip([{ code: "quit-entry", text: "the quit list could not record it, so a later resume could not find it" }]);
  addQuit(d, entry); // before the key: a call that dies between quit and start leaves the entry for a later resume
  // the last check before the key: the same rules on a fresh read, then the cancel check, then the key at once
  const last = await recheck();
  if ("line" in last) {
    removeQuit(d, entry);
    return last.line;
  }
  if (signal?.aborted) {
    removeQuit(d, entry);
    return skip([{ code: "cancelled", text: "the call was cancelled before the exit key" }]);
  }
  const sent = await hcKeysOf(d, address, ["ctrl+d"]);
  if (sent === "failed") {
    removeQuit(d, entry);
    return { name: tag, kind: t.kind, outcome: "did-not-quit", text: "the key did not reach the terminal; nothing quit", reason: "key-failed" };
  }
  // from here on Pi may have exited: the entry stays until a start is verified
  const polls = Math.ceil(QUIT_WAIT_MS / POLL_QUIT_MS);
  const t0 = d.now();
  let q: ReturnType<typeof quitOutcome> = { outcome: "pending" };
  for (let i = 0; i < polls; i++) {
    await d.sleep(POLL_QUIT_MS);
    refreshLock(d);
    const h = hcBare(c.machine, address, await hcGetOf(d, address));
    // Pi's state: on this machine from the process list; on another machine from the terminal while Pi is plainly in front, else from a fresh read of that machine's live files
    // (a shell back in front does not prove Pi is gone); a shell terminal that cannot be read here leaves a dead pid unproven
    let piAlive: boolean | null;
    if (c.machine) {
      if (!h) piAlive = null;
      else if (h.state !== "finished" && h.foreground?.pid === l.pid) piAlive = true;
      else {
        const rf = await d.facts(c.machine, signal);
        piAlive = rf.ok ? rf.facts.alive.includes(l.pid) : null;
      }
    } else {
      const pidLives = d.pidAlive(l.pid);
      piAlive = pidLives || h || t.kind === "round" ? pidLives : null;
    }
    const final = i === polls - 1 || d.now() - t0 >= QUIT_WAIT_MS;
    q = quitOutcome({ kind: t.kind, rootPid: t.rootPid, piPid: l.pid, hc: h, piAlive, final });
    if (q.outcome !== "pending" || final) break;
  }
  const hand = handOf(d, c);
  const handQuit = handLineOf(c.facts, c.machine, d.agentDir, l, t.kind, c.v.row, true); // after a verified exit the line is only the start command
  const out = (outcome: Outcome, text: string, reason: string): Line => ({ name: tag, kind: t.kind, outcome, text, reason });
  if (q.outcome === "did-not-quit") {
    removeQuit(d, entry);
    return out("did-not-quit", `did not quit; ${q.hint ?? "press Esc in that terminal"}`, "did-not-quit");
  }
  if (q.outcome === "not-verified") return out("quit-unverified", `quit not verified (the terminal could not be read, Pi may have exited); the quit list keeps it; ${hand}`, "quit-not-verified");
  if (q.outcome === "terminal-closed") return out("quit-hand", `quit, and its terminal closed; ${handQuit}`, "terminal-closed");
  if (q.outcome === "shell-not-in-front") return out("quit-hand", `quit, shell not in front; ${handQuit}`, "shell-not-in-front");
  if (mode === "quit") return out("quit", "quit; start it again with mode resume", "quit");
  const h3 = hcBare(c.machine, address, await hcGetOf(d, address));
  const platform = c.machine ? last.facts.platform : d.platform;
  const decision = startAgain({ kind: t.kind, sessionId: t.sessionId, cwd: t.cwd, ...(c.v.roundTarget ? { roundTarget: c.v.roundTarget } : {}), hc: h3, sameDir: sameDirFor(d, c.machine), platform, expectRootPid: t.rootPid });
  return start(d, { mode, name: c.name, kind: t.kind, machine: c.machine, address, entry, sessionId: t.sessionId, cwd: t.cwd, oldPid: l.pid, piPid: l.pid, hand: handQuit, decision, platform, front: frontOf(h3, t.terminal), defaultAgentDir: t.defaultAgentDir, agentDir: t.agentDir, signal, honorAbort: false });
}

async function resumeOne(d: OpsDeps, e: QuitEntry, prior: ResumeTarget, signal: AbortSignal | undefined): Promise<Line> {
  const tag = entryName(e);
  const line = (outcome: Outcome, text: string, reason?: string): Line => ({ name: tag, kind: e.kind, outcome, text, ...(reason ? { reason } : {}) });
  let localRows: RegRow[] = [];
  if (d.hasParent) {
    const lf = await d.facts(null, signal);
    localRows = lf.ok ? lf.facts.registry : [];
  }
  const v = await resumeVerdict(d, e, localRows, prior, signal);
  if (v.kind === "skip") return line("skipped", `skipped: ${v.reasons.map((r) => r.text).join("; ")}`, v.reasons[0]?.code);
  if (v.kind === "drop") {
    removeQuit(d, e);
    return line("dropped", "already running; removed from the quit list", v.reason.code);
  }
  if (v.kind === "hand") return line("quit-hand", `not started (${v.reason.text}); ${entryHand(d, e, v.facts)}`, v.reason.code);
  if (signal?.aborted) return line("skipped", "skipped: the call was cancelled before the first key", "cancelled");
  return start(d, { mode: "resume", name: e.label ?? e.sessionId.slice(0, 8), kind: e.kind, machine: e.machine, address: v.address, entry: e, sessionId: e.sessionId, cwd: e.cwd, oldPid: v.oldPid, piPid: v.piPid, hand: entryHand(d, e, v.facts), decision: v.dec, platform: v.platform, front: v.target.front, defaultAgentDir: v.target.defaultAgentDir, agentDir: v.target.agentDir, signal, honorAbort: true });
}

// ---- the call ---------------------------------------------------------------------------------------------------------------------------

export interface OpsResult {
  text: string;
  decision: "refused" | "declined" | "cancelled" | "dry-run" | "done" | "nothing";
  lines?: Line[];
}

const VERB: Record<Mode, string> = { restart: "restart", quit: "quit", resume: "start again" };

function dialogSpecOf(mode: Mode, entries: DialogEntry[], skipped: { name: string; reasons: Reason[] }[]): DialogSpec {
  const n = entries.length;
  const verb = VERB[mode];
  const where = [...new Set(entries.map((e) => e.machine ?? "this machine"))].join(", ") || "this machine";
  const detail = dialogText(entries, skipped, verb).split("\n");
  if (mode !== "quit" && entries.some((e) => e.kind === "shell")) detail.push(SHELL_CLEAR_WARNING);
  return {
    ask: `${verb[0]!.toUpperCase()}${verb.slice(1)} ${n} session${n === 1 ? "" : "s"}?`,
    summary: mode === "restart" ? "Each session quits with Ctrl+D and comes back with the same history in the same folder." : mode === "quit" ? "Each session quits with Ctrl+D. A later call with mode resume starts them again." : "Each session starts again with the same history.",
    facts: [["Where", where]],
    detail,
    answers: "Yes does exactly the steps listed. No does nothing.",
  };
}

const lineText = (l: Line): string => `${l.name} (${l.kind}): ${l.text}`;
const skippedText = (s: { name: string; reasons: Reason[] }): string => `${s.name}: skipped: ${s.reasons.map((r) => r.text).join("; ")}`;

function report(lines: Line[], plan: Plan | null, extra: string[] = []): string {
  const out = lines.map(lineText);
  for (const s of plan?.skipped ?? []) out.push(skippedText(s));
  for (const h of plan?.hands ?? []) out.push(`${h.name}: not touched; ${h.line}`);
  return [...out, ...extra].join("\n") || "no sessions matched";
}

/** The part of a resume call before any key: which entries start, which are running already, which need the owner's hand. */
interface ResumePlan {
  act: { e: QuitEntry; v: Extract<RVerdict, { kind: "start" }> }[];
  drops: QuitEntry[];
  lines: string[];
}
async function planResume(d: OpsDeps, entries: QuitEntry[], signal?: AbortSignal): Promise<ResumePlan> {
  const out: ResumePlan = { act: [], drops: [], lines: [] };
  const lf = d.hasParent ? await d.facts(null, signal) : null;
  const localRows = lf?.ok ? lf.facts.registry : [];
  for (const e of entries) {
    const v = await resumeVerdict(d, e, localRows, null, signal);
    const tag = entryName(e);
    if (v.kind === "start") out.act.push({ e, v });
    else if (v.kind === "drop") {
      out.drops.push(e);
      out.lines.push(`${tag} (${e.kind}): already running, skipped`);
    } else if (v.kind === "hand") out.lines.push(`${tag} (${e.kind}): not started (${v.reason.text}); ${entryHand(d, e, v.facts)}`);
    else out.lines.push(`${tag} (${e.kind}): skipped: ${v.reasons.map((r) => r.text).join("; ")}`);
  }
  return out;
}

export async function runSessionRestart(d: OpsDeps, raw: Record<string, unknown>, signal?: AbortSignal): Promise<OpsResult> {
  if (d.isChild) return { text: CHILD_REFUSAL, decision: "refused" };
  const parsed = parseParams(raw, d.machines);
  if (!parsed.ok) return { text: parsed.text, decision: "refused" };
  const p = parsed.p;
  const hcOk = await d.hcPresent();

  // resume: the entries of the quit list
  if (p.mode === "resume") {
    const picked = pickEntries(d, p);
    const miss = picked.missing.map((m) => `${m}: not in the quit list`);
    if (picked.entries.length === 0) return { text: [...miss, "nothing to start again (the quit list has no matching entry)"].join("\n"), decision: "nothing" };
    if (!hcOk) return { text: [...miss, "hc is not available: nothing was typed; start each session by hand:", ...picked.entries.map((e) => `${e.label ?? e.sessionId}: ${entryHand(d, e)}`)].join("\n"), decision: "nothing" };
    const rp = await planResume(d, picked.entries, signal);
    const dialogEntries: DialogEntry[] = rp.act.map(({ e }) => ({ name: e.label ?? e.sessionId.slice(0, 8), machine: e.machine, cwd: e.cwd, kind: e.kind, losses: [], notes: [] }));
    const warn = rp.act.some(({ e }) => e.kind === "shell") ? [SHELL_CLEAR_WARNING] : [];
    if (p.dryRun) return { text: [...dialogEntries.map((e) => `would start again ${e.name}${machineTag(e.machine ?? null)} (${e.kind}) in ${e.cwd}`), ...rp.lines, ...miss, ...warn].join("\n"), decision: "dry-run" };
    if (rp.act.length === 0) {
      // nothing to start: entries that run already leave the list (no key, no dialog)
      const gone: Line[] = [];
      if (rp.drops.length > 0 && takeLock(d)) {
        try {
          for (const e of rp.drops) {
            removeQuit(d, e);
            gone.push({ name: entryName(e), kind: e.kind, outcome: "dropped", text: "already running; removed from the quit list", reason: "already-running" });
          }
        } finally {
          dropLock(d);
        }
      }
      return { text: [...gone.map(lineText), ...rp.lines.filter((x) => !x.endsWith("already running, skipped")), ...miss].join("\n") || "nothing to start again", decision: "nothing", lines: gone };
    }
    return runReal(d, p, dialogEntries, { act: [], skipped: [], hands: [] }, signal, async () => {
      const lines: Line[] = [];
      for (const e of rp.drops) {
        removeQuit(d, e);
        lines.push({ name: entryName(e), kind: e.kind, outcome: "dropped", text: "already running; removed from the quit list", reason: "already-running" });
      }
      for (const { e, v } of rp.act) {
        if (signal?.aborted) break;
        refreshLock(d);
        const l = await resumeOne(d, e, v.target, signal);
        emit(d, "resume", l.kind, l.outcome, l.reason);
        lines.push(l);
      }
      return lines;
    }, [...rp.lines.filter((x) => !x.endsWith("already running, skipped")), ...miss]);
  }

  const pl = await plan(d, p, hcOk, signal);
  if ("error" in pl) return { text: `session restart refused: ${pl.error}`, decision: "refused" };
  if (!hcOk) {
    // no hc: every session gets its command, no dialog, no keys
    return { text: [...pl.hands.map((h) => `${h.name}: hc is not available, nothing was typed; ${h.line}`), ...pl.skipped.map(skippedText)].join("\n") || "no sessions matched", decision: "nothing" };
  }
  const ordered = orderEntries(pl.act.map((c) => ({ c, kind: c.v.kind, id: c.sf.live.intercomId ?? null, parent: c.sf.live.parentIntercom ?? null }))).map((x) => x.c);
  pl.act = ordered;
  const dialogEntries: DialogEntry[] = ordered.map((c) => ({ name: c.name, machine: c.machine, cwd: c.sf.live.cwd, kind: c.v.kind, losses: c.v.target?.lost ?? lostWaits(c.sf.live.waits), notes: c.v.notes }));
  const warn = p.mode !== "quit" && ordered.some((c) => c.v.kind === "shell") ? [SHELL_CLEAR_WARNING] : [];
  if (p.dryRun) {
    const steps = ordered.flatMap((c, n) => [
      `${c.name}${machineTag(c.machine)} (${c.v.kind}) in ${c.sf.live.cwd}: would check again, quit with Ctrl+D${p.mode === "restart" ? c.v.kind === "round" ? ", then restart it with the restart command" : ", then type the resume command" : ", and record it in the quit list"}`,
      ...dialogEntry(dialogEntries[n]!).slice(1),
    ]);
    return { text: [...steps, ...report([], pl).split("\n").filter((l) => l !== "no sessions matched"), ...warn].join("\n") || "no sessions matched", decision: "dry-run" };
  }
  if (ordered.length === 0) return { text: report([], pl), decision: "nothing" };
  return runReal(d, p, dialogEntries, pl, signal, async () => {
    const lines: Line[] = [];
    for (const c of ordered) {
      if (signal?.aborted) break;
      refreshLock(d);
      const l = await quitOne(d, p.mode, c, signal);
      emit(d, p.mode, l.kind, l.outcome, l.reason);
      lines.push(l);
    }
    return lines;
  });
}

async function runReal(d: OpsDeps, p: Params, entries: DialogEntry[], pl: Plan, signal: AbortSignal | undefined, body: () => Promise<Line[]>, extra: string[] = []): Promise<OpsResult> {
  if (!d.confirm) return { text: NO_UI_REFUSAL, decision: "refused" };
  if (lockHeld(d)) return { text: LOCK_HELD, decision: "refused" }; // the peek: a held lock gives no dialog
  let yes = false;
  try {
    yes = await d.confirm(dialogSpecOf(p.mode, entries, pl.skipped), signal);
  } catch {
    yes = false;
  }
  if (signal?.aborted) return { text: "cancelled: the dialog was withdrawn and nothing was done", decision: "cancelled" };
  if (!yes) return { text: "declined by the owner; nothing was done", decision: "declined" };
  if (!takeLock(d)) return { text: LOCK_HELD, decision: "refused" };
  try {
    const lines = await body();
    const aborted = signal?.aborted ? ["the call was cancelled: the sessions not reached were left alone"] : [];
    const waiting = readQuitList(d).length > 0 && lines.some((l) => l.outcome !== "restarted" && l.outcome !== "skipped" && l.outcome !== "did-not-quit" && l.outcome !== "dropped") ? ["quit list: state/session-ops/quit.json (mode resume starts the sessions in it)"] : [];
    return { text: report(lines, pl, [...extra, ...aborted, ...waiting]), decision: "done", lines };
  } finally {
    dropLock(d);
  }
}

// ---- registration -----------------------------------------------------------------------------------------------------------------------

const hcPresent = async (): Promise<boolean> => {
  const r = await runHc(["--version"], HC_TIMEOUT_MS);
  return !r.error && !r.timedOut && r.code !== null;
};

const b64 = (v: unknown): string => {
  if (typeof v !== "string") return "";
  const buf = Buffer.from(v, "base64");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return buf.toString("latin1");
  }
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The facts a remote printed, when every field the tool reads is there; null otherwise (a half-answer must not authorize a key). */
export function completeFacts(f: unknown): MachineFacts | null {
  if (!isObj(f) || f.v !== 1 || typeof f.platform !== "string" || typeof f.defaultAgentDir !== "boolean" || !isNum(f.now)) return null;
  const inst = f.installed;
  if (!isObj(inst) || !isObj(inst.harness) || !(typeof inst.piVersion === "string" || inst.piVersion === null)) return null;
  if (!Array.isArray(f.sessions) || !Array.isArray(f.registry) || !Array.isArray(f.testRuns) || !Array.isArray(f.shares) || !Array.isArray(f.alive)) return null;
  if (!f.alive.every(isNum)) return null;
  if (!f.sessions.every((s) => isObj(s) && typeof s.running === "boolean" && isObj(s.live) && typeof s.live.sessionId === "string" && isNum(s.live.pid))) return null;
  if (!f.registry.every(isObj) || !f.testRuns.every(isObj) || !f.shares.every(isObj)) return null;
  return f as unknown as MachineFacts;
}

/** `hc exec --on <machine> -- <foremanArgv> session-ops state --json`; a remote without the subcommand answers a usage error (exit 2): update pi-foreman there. */
export async function remoteFacts(hc: HcRun, machine: string, argv: string[], signal?: AbortSignal): Promise<FactsResult> {
  const unreadable = (why: string): FactsResult => ({ ok: false, why: `state of ${machine} unreadable (${why})` });
  const r = await hc(["exec", "--on", machine, "--timeout", String(REMOTE_TIMEOUT_S), "-i", "--json", "--", ...argv, "session-ops", "state", "--json"], (REMOTE_TIMEOUT_S + 10) * 1000, signal, Buffer.alloc(0));
  if (r.error || r.timedOut || r.code !== 0) return { ok: false, why: `${machine} is unreachable (${r.error ? r.error.message.slice(0, 100) : r.timedOut ? "no answer in time" : `hc exit ${r.code}`})` };
  let env: Record<string, unknown> | null = null;
  try {
    const v: unknown = JSON.parse(r.stdout.toString("utf8"));
    env = isObj(v) ? v : null;
  } catch {
    env = null;
  }
  if (!env || typeof env.code !== "number" || env.timed_out === true) return { ok: false, why: `${machine} is unreachable (no answer from hc exec)` };
  if (env.code === 2) return { ok: false, why: `update pi-foreman on ${machine} (it has no \`session-ops state\` command)` };
  if (env.code !== 0) return unreadable(`the command exited with ${env.code}`);
  const lines = b64(env.stdout).split(/\r?\n/).filter((l) => l.trim());
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(lines[lines.length - 1] ?? "");
  } catch {
    return unreadable("the answer is not JSON");
  }
  const facts = completeFacts(parsed);
  return facts ? { ok: true, facts } : unreadable("the answer lacks fields");
}

/** The words that start pi-foreman on a machine: `sessions.machines.<name>.foremanArgv` as an argv list (no shell parsing), else `foreman`. The name is a key, never a path (a dotted name stays one name). */
export function machineArgv(machinesCfg: unknown, machine: string): { ok: true; argv: string[] } | { ok: false; why: string } {
  const entry = isObj(machinesCfg) ? machinesCfg[machine] : undefined;
  const a = isObj(entry) ? entry.foremanArgv : undefined;
  if (a === undefined) return { ok: true, argv: ["foreman"] };
  if (Array.isArray(a) && a.length > 0 && a.length <= MAX_ARGV_WORDS && a.every((w) => typeof w === "string" && w.length > 0 && w.length <= MAX_ARGV_WORD_LEN && !/[\u0000-\u001f\u007f]/.test(w))) return { ok: true, argv: a as string[] };
  return { ok: false, why: `foremanArgv of ${machine} is not a list of words` };
}

const PARAMS = {
  type: "object",
  properties: {
    sessions: { type: "array", items: { type: "string" }, maxItems: MAX_NAMES, description: "Sessions to act on: each a registry label, child id, Pi session id, or <label>@<machine>. Give this or all." },
    all: { type: "boolean", description: "true: every running session whose code is older than the installed code (mode resume: every entry of the quit list). Give this or sessions." },
    machine: { type: "string", description: "A sessions.machines name: act there (default: this machine)." },
    mode: { type: "string", enum: ["restart", "quit", "resume"], description: "restart (default): quit and start again. quit: quit only and record it. resume: start again the sessions recorded by an earlier quit." },
    dryRun: { type: "boolean", description: "Show the sessions, the checks and the steps; no dialog, no key." },
  },
  additionalProperties: false,
} as const;

export function registerSessionRestartTool(pi: ExtensionAPI, deps: { session: (ctx: ExtensionContext) => Promise<SessionHost>; spawner: Spawner; pkgRoot: string }): void {
  pi.registerTool({
    name: SESSION_RESTART_TOOL,
    label: "Restart sessions",
    description:
      "Restart running foreman sessions after an update, on this machine or another: each session quits (Ctrl+D) and comes back with the same history in the same folder, behind one confirmation dialog. Sessions that are busy, hold a draft, run tests or an owner script, or have an open dialog are skipped with the reason. Give sessions (names) or all (every session on older code). mode quit then resume splits the steps (needed on Windows, where Pi cannot be updated while sessions run). dryRun shows the plan without asking. Your own session is never restarted by this tool: it prints the command. Refused in subagent children.",
    parameters: PARAMS as never,
    async execute(_id: string, params: Record<string, unknown>, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
      const s = await deps.session(ctx);
      const env = process.env;
      const machinesCfg = get(s.config, "sessions.machines");
      const machines = isObj(machinesCfg) ? Object.keys(machinesCfg) : [];
      const local = realDeps(env);
      const d: OpsDeps = {
        isChild: s.isChild || env.PI_SUBAGENT_CHILD === "1",
        agentDir: s.agentDir,
        selfSessionId: s.id,
        selfIntercomId: openerIntercomId(env, s.agentDir, s.id),
        hasParent: !!env[PARENT_INTERCOM_ENV]?.trim(),
        platform: process.platform,
        now: () => Date.now(),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        pidAlive: osPidAlive,
        hc: runHc,
        hcPresent,
        facts: async (m, sig) => {
          if (!m) return { ok: true, facts: await local.facts() };
          const a = machineArgv(machinesCfg, m);
          return a.ok ? remoteFacts(runHc, m, a.argv, sig) : { ok: false, why: a.why };
        },
        machines,
        confirm: ownerConfirmShaped(ctx, pi.events as never),
        restart: (target) => sessionRestart({ runRemote: remoteRunner({ python: s.python, spawner: deps.spawner, pkgRoot: deps.pkgRoot, agentDir: s.agentDir }) } as unknown as SessionDeps, target),
        pythonOk: !!s.python,
        sameDirLocal: (a, b) => {
          try {
            return fs.realpathSync.native(a) === fs.realpathSync.native(b);
          } catch {
            return false;
          }
        },
        trace: s.trace,
      };
      const r = await runSessionRestart(d, params, signal);
      return { content: [{ type: "text" as const, text: r.text }], details: { decision: r.decision, sessions: (r.lines ?? []).map((l) => ({ name: l.name, kind: l.kind, outcome: l.outcome })) }, ...(r.decision === "refused" ? { isError: true } : {}) };
    },
  } as never);
}
