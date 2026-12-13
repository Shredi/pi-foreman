// Session restart tool (plan session-ops): the facts of one machine, read from disk. The tool reads them for this machine; `foreman session-ops state --json`
// (sessionops-cli.ts) prints them for another machine (the tool runs it over `hc exec --on`). Imports only `node:*` and pi-foreman modules without a Pi package,
// because the CLI runs from a managed install (a test walks the import graph).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findOpenShare } from "./sharestore.ts";
import { testStateDir } from "../../scripts/foreman_test_groups.mjs";
import { liveDir, panesDir, pidAlive as osPidAlive, readNoteRaw, TERMINAL_RE } from "./paneresume-core.ts";
import type { LiveRec, Installed, RegEntry, ShareRec, TestRunRec } from "./sessionops-core.ts";

/** Live files older than this are not listed (a resume of a quit session reads the file of a session that ended). */
export const LIVE_KEEP_MS = 7 * 24 * 3600 * 1000;
/** Python RESTART_LOCK_STALE (foreman_session.py): a session lock younger than this is held. */
export const SESSION_LOCK_FRESH_MS = 120_000;
const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** What the handoff folder of a session says: the files Python's restart reads (foreman_session.py `restart_local`). */
export interface HandoffFiles {
  parentFile: boolean;
  /** `piSessionId` of `<handoff>/live.json`. */
  liveJsonSessionId: string | null;
  /** A fresh `panes/<sid>.lock`. */
  lockFresh: boolean;
}

/** One registry row, with the fields the round checks read. */
export interface RegRow extends RegEntry {
  cwd?: string | null;
  restartedEpoch?: number | null;
  handoff?: string | null;
  /** What the handoff folder says (the round-restartable facts). */
  files?: HandoffFiles | null;
}

export interface SessionFacts {
  live: LiveRec;
  /** The heartbeat is fresh, the pid lives and the file is not `done`. */
  running: boolean;
  files: HandoffFiles | null;
  /** The session file of this session (named by the pane note of its terminal) exists. Absent when the path is unknown: nothing is guessed. */
  hasHistory?: boolean;
}

/** Everything the tool decides on, for one machine. */
export interface MachineFacts {
  v: 1;
  /** `process.platform` of that machine. */
  platform: string;
  /** The agent dir is the default `<home>/.pi/agent`. */
  defaultAgentDir: boolean;
  /** The settings folder of that machine, only when it is not the default (the printed command names it). */
  agentDir?: string;
  /** That machine's clock (ms): heartbeat ages are read against it. */
  now: number;
  installed: Installed;
  sessions: SessionFacts[];
  registry: RegRow[];
  testRuns: TestRunRec[];
  shares: ShareRec[];
  /** Pids found alive when the facts were read (live pids and test-run pids). */
  alive: number[];
}

export interface FactsInput {
  agentDir: string;
  env: Record<string, string | undefined>;
  now: number;
  platform: string;
  installed: Installed;
  home?: string;
  pidAlive?: (pid: number) => boolean;
}

/** The newest `piSessionId` of `<handoff>/live.json`, else null. */
function liveJsonId(handoff: string): string | null {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(handoff, "live.json"), "utf8")) as { piSessionId?: unknown };
    return typeof d.piSessionId === "string" && /^[A-Za-z0-9-]{8,64}$/.test(d.piSessionId) ? d.piSessionId : null;
  } catch {
    return null;
  }
}

export function handoffFiles(agentDir: string, handoff: string, now: number): HandoffFiles {
  const id = liveJsonId(handoff);
  let lockFresh = false;
  if (id) {
    try {
      lockFresh = now - fs.statSync(path.join(panesDir(agentDir), `${id}.lock`)).mtimeMs <= SESSION_LOCK_FRESH_MS;
    } catch {
      lockFresh = false;
    }
  }
  let parentFile = false;
  try {
    parentFile = fs.readFileSync(path.join(handoff, "parent"), "utf8").trim() !== "";
  } catch {
    parentFile = false;
  }
  return { parentFile, liveJsonSessionId: id, lockFresh };
}

/** The fields of a live file the tool reads, nothing else (a remote prints them; no text a session wrote freely besides the label). */
export function narrowLive(f: Record<string, unknown>): LiveRec | null {
  if (!str(f.sessionId) || !num(f.pid)) return null;
  const waits = Array.isArray(f.waits) ? f.waits.flatMap((w) => (w && typeof w === "object" && str((w as { kind?: unknown }).kind) ? [{ kind: (w as { kind: string }).kind, note: str((w as { note?: unknown }).note) ? (w as { note: string }).note.slice(0, 80) : "" }] : [])) : [];
  const runs = Array.isArray(f.runs) ? f.runs.map((r) => ({ endedAt: r && typeof r === "object" && typeof (r as { endedAt?: unknown }).endedAt === "string" ? (r as { endedAt: string }).endedAt : null })) : [];
  const tasks = Array.isArray(f.tasks) ? f.tasks.map(() => ({})) : [];
  const out: Record<string, unknown> = { v: 1, sessionId: f.sessionId, pid: f.pid, cwd: typeof f.cwd === "string" ? f.cwd : "", waits, runs, tasks };
  for (const k of ["heartbeatAt", "startedAt", "state", "presence", "blockedOn", "label", "intercomId", "parentIntercom", "handoff", "hcTerminal", "paneId"] as const) if (typeof f[k] === "string") out[k] = f[k];
  for (const k of ["editorEmpty", "scriptJob", "shareJoined"] as const) if (typeof f[k] === "boolean") out[k] = f[k];
  for (const k of ["harness", "pi"] as const) {
    const v = f[k];
    if (v && typeof v === "object") out[k] = { version: str((v as { version?: unknown }).version) ? (v as { version: string }).version : null, ...(k === "harness" ? { commit: str((v as { commit?: unknown }).commit) ? (v as { commit: string }).commit : null } : {}) };
  }
  return out as unknown as LiveRec;
}

const isRunning = (l: LiveRec, now: number, alive: (pid: number) => boolean): boolean => {
  const beat = typeof l.heartbeatAt === "string" ? Date.parse(l.heartbeatAt) : NaN;
  return Number.isFinite(beat) && now - beat <= 90_000 && l.state !== "done" && alive(l.pid);
};

/** The registry rows as `sessions.json` holds them (no entry without a child id). */
export function readRegRows(agentDir: string): RegRow[] {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(agentDir, "pi-foreman", "state", "sessions.json"), "utf8")) as { sessions?: unknown };
    if (!Array.isArray(r.sessions)) return [];
    return r.sessions.flatMap((s): RegRow[] => {
      if (!s || typeof s !== "object" || !str((s as { child?: unknown }).child)) return [];
      const e = s as Record<string, unknown>;
      const hc = e.hc && typeof e.hc === "object" ? (e.hc as { address?: unknown }) : null;
      return [{
        backend: typeof e.backend === "string" ? e.backend : undefined,
        hc: hc ? { address: typeof hc.address === "string" ? hc.address : undefined } : null,
        child: e.child as string,
        label: typeof e.label === "string" ? e.label : undefined,
        parent: typeof e.parent === "string" ? e.parent : null,
        status: typeof e.status === "string" ? e.status : undefined,
        machine: typeof e.machine === "string" && e.machine ? e.machine : null,
        cwd: typeof e.cwd === "string" ? e.cwd : null,
        restartedEpoch: num(e.restartedEpoch) ? e.restartedEpoch : null,
        handoff: typeof e.handoff === "string" ? e.handoff : null,
      }];
    });
  } catch {
    return [];
  }
}

/** The live test-run records (state waiting or running, a pid that lives) of the store the runner writes (`testStateDir`, `.done` files skipped). */
export function readTestRuns(env: Record<string, string | undefined>, home: string, alive: (pid: number) => boolean): TestRunRec[] {
  const dir = path.join(testStateDir(env, home) as string, "test-runs");
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json") && !n.endsWith(".done.json"));
  } catch {
    return [];
  }
  const out: TestRunRec[] = [];
  for (const n of names) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")) as Record<string, unknown>;
      if (!Number.isInteger(r.pid) || !alive(r.pid as number)) continue;
      if (r.state !== "waiting" && r.state !== "running") continue;
      out.push({ state: r.state, pid: r.pid as number, ...(typeof r.owner === "string" ? { owner: r.owner } : {}) });
    } catch {
      // an unreadable record: not a run to protect
    }
  }
  return out;
}

/** The open shares of the given sessions (`findOpenShare`). */
export function readShares(agentDir: string, sessionIds: string[], now: number): ShareRec[] {
  const dir = path.join(agentDir, "pi-foreman", "state", "share");
  const out: ShareRec[] = [];
  for (const id of sessionIds) {
    const s = findOpenShare(dir, id, now);
    if (s) out.push({ sessionId: s.sessionId, closed: false, expiresAt: s.expiresAt });
  }
  return out;
}

export function defaultAgentDir(agentDir: string, home: string): boolean {
  return path.resolve(agentDir) === path.resolve(home, ".pi", "agent");
}

/** Whether the session file exists, from the pane note of the session's terminal (`panes/<terminal>.json`); null when the note is missing, names another session or has no usable path. */
export function historyOf(agentDir: string, live: LiveRec): boolean | null {
  const t = live.hcTerminal;
  if (!str(t) || !TERMINAL_RE.test(t)) return null;
  const n = readNoteRaw(agentDir, t) as { sessionId?: unknown; sessionFile?: unknown } | null | undefined;
  if (!n || typeof n !== "object" || n.sessionId !== live.sessionId || !str(n.sessionFile) || !path.isAbsolute(n.sessionFile)) return null;
  return fs.existsSync(n.sessionFile);
}

export function collectFacts(i: FactsInput): MachineFacts {
  const home = i.home ?? os.homedir();
  const alive = i.pidAlive ?? osPidAlive;
  const seenAlive = new Set<number>();
  const aliveOf = (pid: number): boolean => {
    const a = alive(pid);
    if (a) seenAlive.add(pid);
    return a;
  };
  const sessions: SessionFacts[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(liveDir(i.agentDir)).filter((n) => n.endsWith(".json")).sort();
  } catch {
    names = [];
  }
  for (const n of names) {
    const file = path.join(liveDir(i.agentDir), n);
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    const live = narrowLive(raw);
    if (!live) continue;
    const beat = typeof live.heartbeatAt === "string" ? Date.parse(live.heartbeatAt) : NaN;
    if (!Number.isFinite(beat) || i.now - beat > LIVE_KEEP_MS) continue;
    const files = typeof live.handoff === "string" && live.handoff ? handoffFiles(i.agentDir, live.handoff, i.now) : null;
    const hasHistory = historyOf(i.agentDir, live);
    sessions.push({ live, running: isRunning(live, i.now, aliveOf), files, ...(hasHistory === null ? {} : { hasHistory }) });
  }
  const testRuns = readTestRuns(i.env, home, aliveOf);
  return {
    v: 1,
    platform: i.platform,
    defaultAgentDir: defaultAgentDir(i.agentDir, home),
    ...(defaultAgentDir(i.agentDir, home) ? {} : { agentDir: i.agentDir }),
    now: i.now,
    installed: i.installed,
    sessions,
    registry: readRegRows(i.agentDir).map((r) => {
      const files = r.handoff ? handoffFiles(i.agentDir, r.handoff, i.now) : null;
      return { ...r, files, liveJsonSessionId: files?.liveJsonSessionId ?? null };
    }),
    testRuns,
    shares: readShares(i.agentDir, sessions.filter((s) => s.running).map((s) => s.live.sessionId), i.now),
    alive: [...seenAlive],
  };
}

/** `package.json` version of the Pi package dir, or null: not a Pi package dir, or a Bun binary (its dir holds no package to read). */
export function installedPiVersion(installRoot: string | null | undefined): string | null {
  if (!installRoot || (process.versions as Record<string, string | undefined>).bun) return null;
  try {
    const p = JSON.parse(fs.readFileSync(path.join(installRoot, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
    return p.name === "@earendil-works/pi-coding-agent" && str(p.version) ? p.version : null;
  } catch {
    return null;
  }
}
