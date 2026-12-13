// `foreman_session_restart` (plan session-ops): after an update, quit running sessions with Ctrl+D and start them again with the same history, on this
// machine or another, behind one owner dialog. Decisions are pure (sessionops-core.ts); the facts are read from disk (sessionops-facts.ts, for another
// machine through `foreman session-ops state --json`); this file does the I/O: `hc get`, `hc keys`, the dialog, the lock, the quit list, the trace.
// Only fixed key names and a UUID-validated session id reach `hc keys`; no field text is typed.
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PARENT_INTERCOM_ENV } from "./close.ts";
import { get } from "./config.ts";
import { restartLine } from "./harnessid.mjs";
import type { DialogSpec } from "./ownerdialog.ts";
import { pidAlive as osPidAlive } from "./paneresume-core.ts";
import { runHc } from "./remotewatch.ts";
import type { HcRun } from "./remotewatch.ts";
import { CHILD_REFUSAL, openerIntercomId, ownerConfirmShaped, remoteRunner, sessionRestart } from "./session.ts";
import type { SessionDeps, SessionHost } from "./session.ts";
import type { Spawner } from "./spawn.ts";
import { QUIT_WAIT_MS, VERIFY_WAIT_MS, checkSession, dialogEntry, dialogText, lastHcCheck, lostWaits, makeQuitEntry, olderCode, orderEntries, parseQuitList, pruneQuit, quitOutcome, remoteAddress, remoteTerminalOk, resumeDecision, sessionKind, startAgain, verifyStart } from "./sessionops-core.ts";
import type { DialogEntry, HcGet, Installed, QuitEntry, Reason, RoundFacts, SessionKind } from "./sessionops-core.ts";
import { realDeps } from "./sessionops-cli.ts";
import type { MachineFacts, RegRow, SessionFacts } from "./sessionops-facts.ts";
import { writeAtomic } from "./statefile.ts";

export const SESSION_RESTART_TOOL = "foreman_session_restart";
export const NO_UI_REFUSAL = "session restart refused [no_ui]: restarting sessions needs the owner's confirmation in an interactive Pi session. A dry run (dryRun true) needs none and shows what would happen.";
export const LOCK_HELD = "another restart call runs (state/session-ops/lock); nothing was done";
export const LOCK_STALE_MS = 10 * 60 * 1000;
const POLL_QUIT_MS = 500;
const POLL_VERIFY_MS = 1000;
const HC_TIMEOUT_MS = 3000;
const REMOTE_TIMEOUT_S = 20;
const MAX_NAMES = 50;
const FOREMAN_ARGV_WORD = /^[A-Za-z0-9._:/\\-]+$/;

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
  /** Real-path compare of two folders on this machine. */
  sameDirLocal: (a: string, b: string) => boolean;
  trace?: (rec: Record<string, unknown>) => void;
}

// ---- lock and quit list -----------------------------------------------------------------------------------------------------------------

const opsDir = (agentDir: string): string => path.join(agentDir, "pi-foreman", "state", "session-ops");
const lockFile = (agentDir: string): string => path.join(opsDir(agentDir), "lock");
const quitFile = (agentDir: string): string => path.join(opsDir(agentDir), "quit.json");

interface LockDoc {
  pid: number;
  started: number;
  refreshed: number;
}
function readLock(agentDir: string): LockDoc | null {
  try {
    const d = JSON.parse(fs.readFileSync(lockFile(agentDir), "utf8")) as Partial<LockDoc>;
    return typeof d.pid === "number" && typeof d.refreshed === "number" ? { pid: d.pid, started: typeof d.started === "number" ? d.started : d.refreshed, refreshed: d.refreshed } : { pid: -1, started: 0, refreshed: 0 };
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? null : { pid: -1, started: 0, refreshed: 0 };
  }
}
/** Held: the file exists, its pid lives and it was refreshed within 10 minutes. */
export function lockHeld(d: OpsDeps): boolean {
  const l = readLock(d.agentDir);
  return !!l && l.pid > 0 && d.pidAlive(l.pid) && d.now() - l.refreshed <= LOCK_STALE_MS;
}
export function takeLock(d: OpsDeps): boolean {
  fs.mkdirSync(opsDir(d.agentDir), { recursive: true });
  const doc: LockDoc = { pid: process.pid, started: d.now(), refreshed: d.now() };
  const create = (): boolean => {
    try {
      fs.writeFileSync(lockFile(d.agentDir), JSON.stringify(doc), { flag: "wx", mode: 0o600 });
      return true;
    } catch {
      return false;
    }
  };
  if (create()) return true;
  if (lockHeld(d)) return false;
  // stale: move it to a name only this caller uses; of two callers only one rename succeeds
  const mine = `${lockFile(d.agentDir)}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    fs.renameSync(lockFile(d.agentDir), mine);
  } catch {
    return false;
  }
  try {
    fs.unlinkSync(mine);
  } catch {
    // gone already
  }
  if (!create()) return false;
  return readLock(d.agentDir)?.pid === process.pid;
}
function refreshLock(d: OpsDeps): void {
  const l = readLock(d.agentDir);
  if (l && l.pid === process.pid) writeAtomic(lockFile(d.agentDir), { ...l, refreshed: d.now() });
}
function dropLock(d: OpsDeps): void {
  const l = readLock(d.agentDir);
  if (l && l.pid === process.pid) {
    try {
      fs.unlinkSync(lockFile(d.agentDir));
    } catch {
      // gone already
    }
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
async function hcKey(d: OpsDeps, address: string, key: string): Promise<boolean> {
  const r = await d.hc(["keys", address, key], HC_TIMEOUT_MS);
  return !r.error && !r.timedOut && r.code === 0;
}

// ---- candidates -------------------------------------------------------------------------------------------------------------------------

interface Cand {
  name: string;
  machine: string | null;
  sf: SessionFacts;
  facts: MachineFacts;
  row: RegRow | null;
  kind: SessionKind;
  /** Why the kind is `hand`, when it is. */
  handWhy: string;
  /** The `hc` address (`<machine>/<id>` on another machine); null when the terminal id is unusable. */
  address: string | null;
  hc: HcGet | null;
  round: RoundFacts | null;
  roundTarget?: string;
  fail: Reason[];
  notes: string[];
}
interface Plan {
  act: Cand[];
  skipped: { name: string; reasons: Reason[] }[];
  hands: { name: string; line: string }[];
}

const nameOf = (sf: SessionFacts, row: RegRow | null): string => row?.label ?? sf.live.label ?? sf.live.sessionId.slice(0, 8);
const machineTag = (m: string | null): string => (m ? `@${m}` : "");
const handLine = (d: OpsDeps, sf: SessionFacts, machine: string | null, kind: SessionKind = "hand"): string => {
  const l = sf.live;
  const line = restartLine({ label: l.label ?? null, parentIntercom: kind === "round" ? "x" : l.parentIntercom ?? null, cwd: l.cwd, sessionId: l.sessionId }, "") as string;
  return machine ? `on ${machine}: ${line}` : line;
};

const rowOf = (facts: MachineFacts, l: SessionFacts["live"]): RegRow | null =>
  facts.registry.find((e) => e.backend === "hc" && !!e.child && (e.child === l.intercomId || e.liveJsonSessionId === l.sessionId) && e.hc?.address === l.hcTerminal) ?? null;

function matches(name: string, sf: SessionFacts, facts: MachineFacts): boolean {
  const l = sf.live;
  if (name === l.sessionId || name === l.intercomId || name === l.label) return true;
  return facts.registry.some((e) => (e.label === name || e.child === name) && (e.child === l.intercomId || e.liveJsonSessionId === l.sessionId));
}

/** A remote `hc get` may answer with the full `<machine>/<id>` address: map it back to the bare terminal id the live file holds. */
function hcBare(c: { machine: string | null; address: string | null }, hc: HcGet | null): HcGet | null {
  if (!hc || !c.machine || !c.address || hc.address !== c.address) return hc;
  return { ...hc, address: c.address.slice(c.machine.length + 1) };
}

async function buildCand(d: OpsDeps, machine: string | null, facts: MachineFacts, sf: SessionFacts, localRows: RegRow[]): Promise<{ cand?: Cand; notOwned?: true }> {
  const l = sf.live;
  const row = rowOf(facts, l);
  if (d.hasParent) {
    const owned = localRows.some((e) => e.parent === d.selfIntercomId && (machine ? e.machine === machine : !e.machine) && !!e.child && (e.child === l.intercomId || e.child === row?.child));
    if (!owned) return { notOwned: true };
  }
  let address: string | null = null;
  const terminal = typeof l.hcTerminal === "string" ? l.hcTerminal : null;
  if (terminal) address = machine ? remoteAddress(machine, terminal) : terminal;
  let hc = address ? await hcGetOf(d, address) : null;
  hc = hcBare({ machine, address }, hc);
  let { kind, why } = sessionKind({ live: l, registry: facts.registry, hc, defaultAgentDir: facts.defaultAgentDir });
  if (!machine && l.sessionId === d.selfSessionId) {
    kind = "hand";
    why = "this is your own session (it cannot restart itself)";
  } else if (machine && terminal && !remoteTerminalOk(terminal)) {
    kind = "hand";
    why = "the terminal id has the wrong form";
  }
  const round: RoundFacts | null = row
    ? { status: row.status, backend: row.backend, restartedEpoch: row.restartedEpoch ?? null, lockFresh: row.files?.lockFresh ?? false, parent: row.parent ?? null, handoffParentFile: row.files?.parentFile ?? false, liveJsonSessionId: row.files?.liveJsonSessionId ?? null, cwd: row.cwd ?? null }
    : null;
  let roundTarget: string | undefined;
  if (kind === "round") {
    if (machine) {
      const mine = localRows.find((e) => e.machine === machine && !!e.child && (e.child === l.intercomId || e.child === row?.child));
      if (mine?.label) roundTarget = `${mine.label}@${machine}`;
    } else roundTarget = row?.child;
  }
  const chk = checkSession({ live: l, now: facts.now, pidAlive: (p) => facts.alive.includes(p), kind, hc, testRuns: facts.testRuns, shares: facts.shares, round, ...(sf.hasHistory === undefined ? {} : { hasHistory: sf.hasHistory }) });
  return { cand: { name: nameOf(sf, row), machine, sf, facts, row, kind, handWhy: why, address, hc, round, roundTarget, fail: chk.failures.filter((f) => f.code !== "hand"), notes: chk.notes } };
}

function sameDirFor(d: OpsDeps, machine: string | null): (a: string, b: string) => boolean {
  return machine ? (a, b) => a === b : d.sameDirLocal;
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
async function plan(d: OpsDeps, p: Params, signal?: AbortSignal): Promise<Plan | { error: string }> {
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
      const b = await buildCand(d, w.machine, facts, sf, localRows);
      if (b.notOwned) {
        if (w.name !== null) out.skipped.push({ name: `${w.name}${machineTag(w.machine)}`, reasons: [{ code: "not-owned", text: "this session did not open it" }] });
        continue;
      }
      const c = b.cand!;
      if (c.kind === "hand") out.hands.push({ name: `${c.name}${machineTag(c.machine)}`, line: `${handLine(d, sf, w.machine)} (${c.handWhy})` });
      else if (c.fail.length > 0) out.skipped.push({ name: `${c.name}${machineTag(c.machine)}`, reasons: c.fail });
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

// ---- execution --------------------------------------------------------------------------------------------------------------------------

type Outcome = "restarted" | "quit" | "started-not-verified" | "skipped" | "did-not-quit" | "quit-hand" | "refused" | "dropped";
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

async function typeKeys(d: OpsDeps, address: string, keys: string[]): Promise<boolean> {
  for (const k of keys) if (!(await hcKey(d, address, k))) return false;
  return true;
}

async function verify(d: OpsDeps, machine: string | null, sessionId: string, oldPid: number, stamps: boolean): Promise<{ ok: boolean; why: string }> {
  let why = "no live file for the session yet";
  for (let i = 0; i < Math.ceil(VERIFY_WAIT_MS / POLL_VERIFY_MS); i++) {
    await d.sleep(POLL_VERIFY_MS);
    const fr = await d.facts(machine);
    if (!fr.ok) {
      why = fr.why;
      continue;
    }
    const sf = fr.facts.sessions.find((s) => s.live.sessionId === sessionId);
    const v = verifyStart({ sessionId, oldPid, live: sf?.live ?? null, now: fr.facts.now, pidAlive: (p) => fr.facts.alive.includes(p), installed: fr.facts.installed as Installed, stamps });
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
  oldPid: number;
  hand: string;
  decision: ReturnType<typeof startAgain>;
}
/** Starts a session again as `decision` says, verifies it, and removes its quit entry when it is back. */
async function start(d: OpsDeps, a: StartArgs): Promise<Line> {
  const tag = `${a.name}${machineTag(a.machine)}`;
  const line = (outcome: Outcome, text: string, reason?: string): Line => ({ name: tag, kind: a.kind, outcome, text, ...(reason ? { reason } : {}) });
  if (a.decision.action === "hand") return line("quit-hand", `quit, not started again (${a.decision.reason.text}); ${a.hand}`, a.decision.reason.code);
  let restartText = "";
  if (a.decision.action === "keys") {
    if (!(await typeKeys(d, a.address, a.decision.keys))) return line("quit-hand", `quit, but typing the resume command failed; ${a.hand}`, "keys-failed");
  } else {
    const r = await d.restart(a.decision.target);
    restartText = r.text.split("\n")[0]?.slice(0, 200) ?? "";
    if (!r.ok) return line("refused", `quit, but the restart command refused: ${restartText}; ${a.hand}`, "restart-refused");
  }
  const v = await verify(d, a.machine, a.sessionId, a.oldPid, a.kind === "shell");
  if (!v.ok) return line("started-not-verified", `started, not verified (${v.why})${restartText ? `: ${restartText}` : ""}${a.kind === "shell" ? "; look at that terminal: Pi may wait at a question (for example the folder trust question); the tool never answers it" : ""}`, "not-verified");
  removeQuit(d, a.entry);
  return line("restarted", `${a.mode === "resume" ? "resumed" : "restarted"}: ${v.why}${restartText ? ` (${restartText})` : ""}`);
}

async function quitOne(d: OpsDeps, mode: Mode, c: Cand): Promise<Line> {
  const tag = `${c.name}${machineTag(c.machine)}`;
  const l = c.sf.live;
  const skip = (reasons: Reason[]): Line => ({ name: tag, kind: c.kind, outcome: "skipped", text: `skipped: ${reasons.map((r) => r.text).join("; ")}`, reason: reasons[0]?.code });
  if (!c.address) return skip([{ code: "terminal", text: "no usable terminal id" }]);
  // the check once more, on fresh facts and a fresh hc get
  const fr = await d.facts(c.machine);
  if (!fr.ok) return skip([{ code: "facts", text: fr.why }]);
  const sf = fr.facts.sessions.find((s) => s.live.sessionId === l.sessionId);
  if (!sf) return skip([{ code: "gone", text: "its live file is gone" }]);
  const hc1 = hcBare(c, await hcGetOf(d, c.address));
  const row = rowOf(fr.facts, sf.live);
  const round: RoundFacts | null = row ? { status: row.status, backend: row.backend, restartedEpoch: row.restartedEpoch ?? null, lockFresh: row.files?.lockFresh ?? false, parent: row.parent ?? null, handoffParentFile: row.files?.parentFile ?? false, liveJsonSessionId: row.files?.liveJsonSessionId ?? null, cwd: row.cwd ?? null } : null;
  const chk = checkSession({ live: sf.live, now: fr.facts.now, pidAlive: (p) => fr.facts.alive.includes(p), kind: c.kind, hc: hc1, testRuns: fr.facts.testRuns, shares: fr.facts.shares, round, ...(sf.hasHistory === undefined ? {} : { hasHistory: sf.hasHistory }) });
  if (!chk.ok) return skip(chk.failures);
  const rootPid = hc1!.pid!;
  const entry = makeQuitEntry({ machine: c.machine, terminal: l.hcTerminal as string, sessionId: l.sessionId, label: c.row?.label ?? l.label ?? null, child: c.row?.child ?? l.intercomId ?? null, kind: c.kind, cwd: l.cwd, rootPid, quitAt: d.now() });
  addQuit(d, entry); // before the key: a call that dies between quit and start leaves the entry for a later resume
  const hc2 = hcBare(c, await hcGetOf(d, c.address));
  const last = lastHcCheck(hc2);
  if (last.length > 0) {
    removeQuit(d, entry);
    return skip(last);
  }
  if (!(await hcKey(d, c.address, "ctrl+d"))) {
    removeQuit(d, entry);
    return { name: tag, kind: c.kind, outcome: "did-not-quit", text: "the key did not reach the terminal; nothing quit", reason: "key-failed" };
  }
  const polls = Math.ceil(QUIT_WAIT_MS / POLL_QUIT_MS);
  let q: ReturnType<typeof quitOutcome> = { outcome: "pending" };
  for (let i = 0; i < polls; i++) {
    await d.sleep(POLL_QUIT_MS);
    const h = await hcGetOf(d, c.address);
    const piAlive = c.machine ? !!h && h.state !== "finished" && h.foreground?.pid === l.pid : d.pidAlive(l.pid);
    q = quitOutcome({ kind: c.kind, rootPid, piPid: l.pid, hc: h, piAlive, final: i === polls - 1 });
    if (q.outcome !== "pending") break;
  }
  const hand = handLine(d, sf, c.machine, c.kind);
  if (q.outcome === "did-not-quit") {
    removeQuit(d, entry);
    return { name: tag, kind: c.kind, outcome: "did-not-quit", text: `did not quit; ${q.hint ?? "press Esc in that terminal"}`, reason: "did-not-quit" };
  }
  if (q.outcome === "terminal-closed") return { name: tag, kind: c.kind, outcome: "quit-hand", text: `quit, and its terminal closed; ${hand}`, reason: "terminal-closed" };
  if (q.outcome === "shell-not-in-front") return { name: tag, kind: c.kind, outcome: "quit-hand", text: `quit, shell not in front; ${hand}`, reason: "shell-not-in-front" };
  if (mode === "quit") return { name: tag, kind: c.kind, outcome: "quit", text: "quit; start it again with mode resume" };
  const h3 = await hcGetOf(d, c.address);
  const decision = startAgain({ kind: c.kind, sessionId: l.sessionId, cwd: l.cwd, ...(c.roundTarget ? { roundTarget: c.roundTarget } : {}), hc: h3, sameDir: sameDirFor(d, c.machine), platform: c.machine ? fr.facts.platform : d.platform });
  return start(d, { mode, name: c.name, kind: c.kind, machine: c.machine, address: c.address, entry, sessionId: l.sessionId, oldPid: l.pid, hand, decision });
}

async function resumeOne(d: OpsDeps, e: QuitEntry): Promise<Line> {
  const tag = `${e.label ?? e.sessionId.slice(0, 8)}${machineTag(e.machine)}`;
  const address = e.machine ? remoteAddress(e.machine, e.terminal) : e.terminal;
  const hand = `${restartLineOf(e)}`;
  const line = (outcome: Outcome, text: string, reason?: string): Line => ({ name: tag, kind: e.kind, outcome, text, ...(reason ? { reason } : {}) });
  if (!address) return line("quit-hand", `not started (the terminal id has the wrong form); ${hand}`, "terminal-id");
  const fr = await d.facts(e.machine);
  if (!fr.ok) return line("skipped", `skipped: ${fr.why}`, "facts");
  const sf = fr.facts.sessions.find((s) => s.live.sessionId === e.sessionId);
  const hc = await hcGetOf(d, address);
  const row = fr.facts.registry.find((r) => r.backend === "hc" && !!r.child && (r.child === e.child || r.liveJsonSessionId === e.sessionId)) ?? null;
  const round: RoundFacts | null = row ? { status: row.status, backend: row.backend, restartedEpoch: row.restartedEpoch ?? null, lockFresh: row.files?.lockFresh ?? false, parent: row.parent ?? null, handoffParentFile: row.files?.parentFile ?? false, liveJsonSessionId: row.files?.liveJsonSessionId ?? null, cwd: row.cwd ?? null } : null;
  const dec = resumeDecision({ entry: e, live: sf?.live ?? null, now: fr.facts.now, pidAlive: (p) => fr.facts.alive.includes(p), hc, round, sameDir: sameDirFor(d, e.machine), platform: e.machine ? fr.facts.platform : d.platform });
  if (dec.action === "drop") {
    removeQuit(d, e);
    return line("dropped", "already running; removed from the quit list", dec.reason.code);
  }
  return start(d, { mode: "resume", name: e.label ?? e.sessionId.slice(0, 8), kind: e.kind, machine: e.machine, address, entry: e, sessionId: e.sessionId, oldPid: sf?.live.pid ?? e.rootPid, hand, decision: dec });
}

const restartLineOf = (e: QuitEntry): string => {
  const line = restartLine({ label: e.label, parentIntercom: e.kind === "round" ? "x" : null, cwd: e.cwd, sessionId: e.sessionId }, "") as string;
  return e.machine ? `on ${e.machine}: ${line}` : line;
};

// ---- the call ---------------------------------------------------------------------------------------------------------------------------

export interface OpsResult {
  text: string;
  decision: "refused" | "declined" | "cancelled" | "dry-run" | "done" | "nothing";
  lines?: Line[];
}

const VERB: Record<Mode, string> = { restart: "restart", quit: "quit", resume: "start again" };

function dialogSpecOf(mode: Mode, entries: DialogEntry[], skipped: Plan["skipped"], machine: string | null): DialogSpec {
  const n = entries.length;
  const verb = VERB[mode];
  return {
    ask: `${verb[0]!.toUpperCase()}${verb.slice(1)} ${n} session${n === 1 ? "" : "s"}?`,
    summary: mode === "restart" ? "Each session quits with Ctrl+D and comes back with the same history in the same folder." : mode === "quit" ? "Each session quits with Ctrl+D. A later call with mode resume starts them again." : "Each session starts again with the same history.",
    facts: [["Where", machine ?? "this machine"]],
    detail: dialogText(entries, skipped, verb).split("\n"),
    answers: "Yes does exactly the steps listed. No does nothing.",
  };
}

const lineText = (l: Line): string => `${l.name} (${l.kind}): ${l.text}`;

function report(lines: Line[], plan: Plan | null, extra: string[] = []): string {
  const out = lines.map(lineText);
  for (const s of plan?.skipped ?? []) out.push(`${s.name}: skipped: ${s.reasons.map((r) => r.text).join("; ")}`);
  for (const h of plan?.hands ?? []) out.push(`${h.name}: not touched; ${h.line}`);
  return [...out, ...extra].join("\n") || "no sessions matched";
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
    let entries = picked.entries;
    const miss = picked.missing.map((m) => `${m}: not in the quit list`);
    if (d.hasParent && entries.length > 0) {
      // a session with a parent starts again only the sessions it opened (the rule of restart mode)
      const local = await d.facts(null, signal);
      const rows = local.ok ? local.facts.registry : [];
      const mine = (e: QuitEntry): boolean => !!e.child && rows.some((r) => r.parent === d.selfIntercomId && (e.machine ? r.machine === e.machine : !r.machine) && r.child === e.child);
      for (const e of entries) if (!mine(e)) miss.push(`${e.label ?? e.sessionId.slice(0, 8)}${machineTag(e.machine)}: skipped: this session did not open it`);
      entries = entries.filter(mine);
    }
    if (entries.length === 0) return { text: [...miss, "nothing to start again (the quit list has no matching entry)"].join("\n"), decision: "nothing" };
    if (!hcOk) return { text: [...miss, "hc is not available: nothing was typed; start each session by hand:", ...entries.map((e) => `${e.label ?? e.sessionId}: ${restartLineOf(e)}`)].join("\n"), decision: "nothing" };
    const dialogEntries: DialogEntry[] = entries.map((e) => ({ name: e.label ?? e.sessionId.slice(0, 8), machine: e.machine, cwd: e.cwd, kind: e.kind, losses: [], notes: [] }));
    if (p.dryRun) return { text: [...dialogEntries.map((e) => `would start again ${e.name}${machineTag(e.machine ?? null)} (${e.kind}) in ${e.cwd}`), ...miss].join("\n"), decision: "dry-run" };
    return runReal(d, p, dialogEntries, { act: [], skipped: [], hands: [] }, signal, async () => {
      const lines: Line[] = [];
      for (const e of entries) {
        if (signal?.aborted) break;
        refreshLock(d);
        const l = await resumeOne(d, e);
        emit(d, "resume", l.kind, l.outcome, l.reason);
        lines.push(l);
      }
      return lines;
    }, miss);
  }

  const pl = await plan(d, p, signal);
  if ("error" in pl) return { text: `session restart refused: ${pl.error}`, decision: "refused" };
  if (!hcOk) {
    // no hc: every session gets its command, no dialog, no keys
    const lines = [...pl.act.map((c) => ({ name: `${c.name}${machineTag(c.machine)}`, line: handLine(d, c.sf, c.machine, c.kind) })), ...pl.hands].map((h) => `${h.name}: hc is not available, nothing was typed; ${h.line}`);
    return { text: [...lines, ...pl.skipped.map((s) => `${s.name}: skipped: ${s.reasons.map((r) => r.text).join("; ")}`)].join("\n") || "no sessions matched", decision: "nothing" };
  }
  const ordered = orderEntries(pl.act.map((c) => ({ c, kind: c.kind, id: c.sf.live.intercomId ?? null, parent: c.sf.live.parentIntercom ?? null }))).map((x) => x.c);
  pl.act = ordered;
  const dialogEntries: DialogEntry[] = ordered.map((c) => ({ name: c.name, machine: c.machine, cwd: c.sf.live.cwd, kind: c.kind, losses: lostWaits(c.sf.live.waits), notes: c.notes }));
  if (p.dryRun) {
    const steps = ordered.flatMap((c, n) => [
      `${c.name}${machineTag(c.machine)} (${c.kind}) in ${c.sf.live.cwd}: would check again, quit with Ctrl+D${p.mode === "restart" ? c.kind === "round" ? ", then restart it with the restart command" : ", then type the resume command" : ", and record it in the quit list"}`,
      ...dialogEntry(dialogEntries[n]!).slice(1),
    ]);
    return { text: [...steps, ...report([], pl).split("\n").filter((l) => l !== "no sessions matched")].join("\n") || "no sessions matched", decision: "dry-run" };
  }
  if (ordered.length === 0) return { text: report([], pl), decision: "nothing" };
  return runReal(d, p, dialogEntries, pl, signal, async () => {
    const lines: Line[] = [];
    for (const c of ordered) {
      if (signal?.aborted) break;
      refreshLock(d);
      const l = await quitOne(d, p.mode, c);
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
    yes = await d.confirm(dialogSpecOf(p.mode, entries, pl.skipped, p.machine ?? null), signal);
  } catch {
    yes = false;
  }
  if (signal?.aborted) return { text: "cancelled: the dialog was withdrawn and nothing was done", decision: "cancelled" };
  if (!yes) return { text: "declined by the owner; nothing was done", decision: "declined" };
  if (!takeLock(d)) return { text: LOCK_HELD, decision: "refused" };
  try {
    const lines = await body();
    const aborted = signal?.aborted ? ["the call was cancelled: the sessions not reached were left alone"] : [];
    const waiting = readQuitList(d).length > 0 && lines.some((l) => l.outcome !== "restarted" && l.outcome !== "skipped" && l.outcome !== "did-not-quit") ? ["quit list: state/session-ops/quit.json (mode resume starts the sessions in it)"] : [];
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

/** `hc exec --on <machine> -- <foremanArgv> session-ops state --json`; a remote without the subcommand answers without facts: update pi-foreman there. */
export async function remoteFacts(hc: HcRun, machine: string, argv: string[], signal?: AbortSignal): Promise<FactsResult> {
  const r = await hc(["exec", "--on", machine, "--timeout", String(REMOTE_TIMEOUT_S), "-i", "--json", "--", ...argv, "session-ops", "state", "--json"], (REMOTE_TIMEOUT_S + 10) * 1000, signal, Buffer.alloc(0));
  if (r.error || r.timedOut || r.code !== 0) return { ok: false, why: `${machine} is unreachable (${r.error ? r.error.message.slice(0, 100) : r.timedOut ? "no answer in time" : `hc exit ${r.code}`})` };
  let env: Record<string, unknown> | null = null;
  try {
    const v: unknown = JSON.parse(r.stdout.toString("utf8"));
    env = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    env = null;
  }
  if (!env || typeof env.code !== "number" || env.timed_out === true) return { ok: false, why: `${machine} is unreachable (no answer from hc exec)` };
  const lines = b64(env.stdout).split(/\r?\n/).filter((l) => l.trim());
  try {
    const f = JSON.parse(lines[lines.length - 1] ?? "") as Partial<MachineFacts>;
    if (f && f.v === 1 && Array.isArray(f.sessions) && Array.isArray(f.registry) && typeof f.now === "number" && f.installed) return { ok: true, facts: f as MachineFacts };
  } catch {
    // no facts: an older pi-foreman prints a usage error
  }
  return { ok: false, why: `update pi-foreman on ${machine} (it has no \`session-ops state\` command)` };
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
      const cfg = s.config;
      const machinesCfg = get(cfg, "sessions.machines");
      const machines = machinesCfg && typeof machinesCfg === "object" ? Object.keys(machinesCfg as object) : [];
      const argvOf = (m: string): string[] => {
        const a = get(cfg, `sessions.machines.${m}.foremanArgv`);
        return Array.isArray(a) && a.length > 0 && a.every((w) => typeof w === "string" && FOREMAN_ARGV_WORD.test(w)) ? (a as string[]) : ["foreman"];
      };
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
        facts: async (m, sig) => (m ? remoteFacts(runHc, m, argvOf(m), sig) : { ok: true, facts: await local.facts() }),
        machines,
        confirm: ownerConfirmShaped(ctx, pi.events as never),
        restart: (target) => sessionRestart({ runRemote: remoteRunner({ python: s.python, spawner: deps.spawner, pkgRoot: deps.pkgRoot, agentDir: s.agentDir }) } as unknown as SessionDeps, target),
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
