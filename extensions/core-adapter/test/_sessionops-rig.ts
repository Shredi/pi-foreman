// Shared rig of the foreman_session_restart tests: a fake machine (live sessions, terminals, registry) behind injected facts, hc and restart deps,
// a real temp settings folder for the lock and the quit list, and a confirm dialog the test answers by hand.
import * as fs from "node:fs";
import * as path from "node:path";
import type { HcResult } from "../remotewatch.ts";
import { runSessionRestart } from "../sessionops.ts";
import type { FactsResult, OpsDeps } from "../sessionops.ts";
import type { MachineFacts, RegRow, SessionFacts } from "../sessionops-facts.ts";
import type { DialogSpec } from "../ownerdialog.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

export const NOW = 1_800_000_000_000;
export const UUID_A = "11111111-2222-3333-4444-555555555555";
export const UUID_B = "66666666-7777-8888-9999-000000000000";
export const OLD = { version: "0.1.0", commit: "old" };
export const NEW = { version: "0.2.0", commit: "new" };

export interface Sess {
  id: string;
  pid: number;
  term: string;
  rootPid: number;
  label?: string;
  /** A round of the registry (hc pid equals Pi's pid). */
  round?: boolean;
  parent?: string;
  presence?: string;
  editorEmpty?: boolean;
  /** Ctrl+D does nothing. */
  ignoreQuit?: boolean;
  /** Runs after the exit key. */
  afterQuit?: () => void;
  stamp?: { version: string; commit: string };
  hcStatus?: string;
  waits?: { kind: string; note: string }[];
  cwd?: string;
  hcPid?: number;
  /** The session file does not exist yet (no turn): the facts say `hasHistory: false`. */
  noHistory?: boolean;
  /** The resumed process never shows a live file (Pi waits at a question). */
  noRestartLive?: boolean;
}

export function rig(t: { after(fn: () => void): void }, sessions: Sess[], o: { isChild?: boolean; hasParent?: boolean; hcPresent?: boolean; confirm?: "none" | "manual"; self?: string; machines?: string[]; facts?: OpsDeps["facts"]; platform?: string } = {}) {
  const root = fs.realpathSync(mkTestTmp("pf-sops-"));
  t.after(() => rmTestTmp(root));
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  const cwd = path.join(root, "proj");
  const alive = new Set<number>();
  const st = new Map<string, Sess & { fg: number; hcState: string; typed: string[]; dead: boolean }>();
  const calls: string[][] = [];
  const keys: string[] = [];
  const restarts: string[] = [];
  const traces: Record<string, unknown>[] = [];
  const dialogs: { spec: DialogSpec; signal: AbortSignal | undefined; answer: (b: boolean) => void }[] = [];
  const registry: RegRow[] = [];
  const spec = (s: Sess) => ({ ...s, cwd: s.cwd ?? cwd, fg: s.round ? s.pid : s.pid, hcState: "live", typed: [] as string[], dead: false });
  for (const s of sessions) {
    st.set(s.id, spec(s));
    alive.add(s.pid);
    if (s.round) registry.push({ backend: "hc", hc: { address: s.term }, child: `child-${s.label}`, label: s.label, parent: s.parent ?? "top", status: "open", cwd, restartedEpoch: null, files: { parentFile: true, liveJsonSessionId: s.id, lockFresh: false }, liveJsonSessionId: s.id });
  }
  const live = (s: Sess & { cwd?: string }, pid: number, stamp: { version: string; commit: string }, beat = NOW) => ({
    v: 1 as const, sessionId: s.id, pid, cwd: s.cwd ?? cwd, heartbeatAt: new Date(beat).toISOString(), state: "idle", presence: s.presence ?? "idle", label: s.label, hcTerminal: s.term, ...(s.round ? { intercomId: `child-${s.label}`, parentIntercom: "top" } : {}), harness: stamp, pi: { version: "1.0" }, editorEmpty: s.editorEmpty ?? true, scriptJob: false, shareJoined: false, waits: s.waits ?? [], runs: [], tasks: [],
  });
  const facts = (): MachineFacts => ({
    v: 1, platform: o.platform ?? "darwin", defaultAgentDir: true, now: NOW, installed: { harness: NEW, piVersion: "1.0" },
    sessions: [...st.values()].filter((s) => (!s.dead || alive.has(s.pid)) && !(s.noRestartLive && s.pid > 1000 && s.stamp === NEW)).map((s): SessionFacts => ({ live: live(s, s.pid, s.stamp ?? OLD) as never, running: alive.has(s.pid), files: null, ...(s.noHistory ? { hasHistory: false } : {}) })),
    registry, testRuns: [], shares: [], alive: [...alive],
  });
  const hcGet = (addr: string): Record<string, unknown> | null => {
    const s = [...st.values()].find((x) => x.term === addr.split("/").pop());
    if (!s) return null;
    return { address: s.term, pid: s.round ? s.pid : s.rootPid, state: s.hcState, foreground: { pid: s.fg, cwd: s.cwd ?? cwd }, status: { app: "pi", state: s.hcStatus ?? "idle" }, records: {} };
  };
  const onKey = (addr: string, key: string): void => {
    keys.push(`${addr} ${key}`);
    const s = [...st.values()].find((x) => x.term === addr.split("/").pop());
    if (!s) return;
    if (key === "ctrl+d" && !s.ignoreQuit) {
      alive.delete(s.pid);
      s.dead = true;
      if (s.round) s.hcState = "finished";
      else s.fg = s.rootPid;
      s.afterQuit?.();
      return;
    }
    s.typed.push(key);
    if (key === "enter" && s.typed.join(" ").includes("p i space - - s e s s i o n")) startAgain(s);
  };
  const startAgain = (s: Sess & { fg: number; hcState: string; dead: boolean; stamp?: { version: string; commit: string } }): void => {
    s.pid += 1000;
    s.dead = false;
    s.stamp = NEW;
    alive.add(s.pid);
    s.fg = s.pid;
  };
  const ok = (stdout: string): HcResult => ({ code: 0, stdout: Buffer.from(stdout), stderr: "", timedOut: false, overflow: false });
  const hc: OpsDeps["hc"] = async (args) => {
    calls.push(args);
    if (args[0] === "--version") return ok("hc 0.1");
    if (args[0] === "get") {
      const g = hcGet(args[1]!);
      return g ? ok(JSON.stringify(g)) : { code: 1, stdout: Buffer.alloc(0), stderr: "no terminal", timedOut: false, overflow: false };
    }
    if (args[0] === "keys") {
      for (const k of args.slice(2)) onKey(args[1]!, k);
      return ok("");
    }
    return ok("");
  };
  const lines = { text: "" };
  const d: OpsDeps = {
    isChild: o.isChild ?? false,
    agentDir,
    selfSessionId: o.self ?? "00000000-0000-0000-0000-00000000000f",
    selfIntercomId: "top",
    hasParent: o.hasParent ?? false,
    platform: o.platform ?? "darwin",
    now: () => NOW,
    sleep: async () => undefined,
    pidAlive: (p) => alive.has(p) || p === process.pid,
    hc,
    hcPresent: async () => o.hcPresent ?? true,
    facts: o.facts ?? (async (): Promise<FactsResult> => ({ ok: true, facts: facts() })),
    machines: o.machines ?? ["box"],
    ...(o.confirm === "none" ? {} : { confirm: (sp: DialogSpec, signal?: AbortSignal) => new Promise<boolean>((resolve) => {
      dialogs.push({ spec: sp, signal, answer: resolve });
      signal?.addEventListener("abort", () => resolve(false), { once: true });
    }) }),
    restart: async (target) => {
      restarts.push(target);
      const s = [...st.values()].find((x) => x.label && target.startsWith(`child-${x.label}`)) ?? [...st.values()].find((x) => target.startsWith(x.label ?? "\u0000"));
      if (s) {
        s.hcState = "live";
        startAgain(s);
      }
      return { text: `restarted ${target}`, ok: true };
    },
    sameDirLocal: (a, b) => a === b,
    trace: (r) => traces.push(r),
  };
  /** Starts a call and answers the dialog with `answer` once it shows. */
  const call = async (params: Record<string, unknown>, answer: boolean | null = true, signal?: AbortSignal) => {
    const p = runSessionRestart(d, params, signal);
    if (answer !== null && o.confirm !== "none") {
      for (let i = 0; i < 50 && dialogs.length === 0; i++) await new Promise((r) => setImmediate(r));
      dialogs[0]?.answer(answer);
    }
    return p;
  };
  return { root, agentDir, cwd, d, st, alive, calls, keys, restarts, traces, dialogs, registry, call, lines, facts, startAgain };
}

export const quitFile = (agentDir: string): string => path.join(agentDir, "pi-foreman", "state", "session-ops", "quit.json");
export const lockFile = (agentDir: string): string => path.join(agentDir, "pi-foreman", "state", "session-ops", "lock");
export const RESUME_KEYS = ["ctrl+e", "ctrl+u", "p", "i", "space", "-", "-", "s", "e", "s", "s", "i", "o", "n", "space", ...UUID_A.split(""), "enter"];
