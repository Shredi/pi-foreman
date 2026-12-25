// Environment for core script runs and for Pi's shell tools.
import { existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { GuardName } from "./toolmap.ts";

export type Env = Record<string, string | undefined>;

// Another harness's settings must never reach the core through pi-foreman: these switch
// guards off (LEDGER_WRITE_GUARD=0, FABLE_ORCH_MODE=plain), point the
// ledger elsewhere (LEDGER) or carry a foreign session id (CLAUDE_CODE_SESSION_ID).
const STRIP_PREFIXES = ["CLAUDE_", "FABLE_ORCH_", "LEDGER_"];
const STRIP_EXACT = new Set(["LEDGER", "SAFE_RM_DRYRUN", "SAFE_RM_BYPASS", "TMPDIR"]);

export function isStrippedKey(key: string): boolean {
  const k = key.toUpperCase();
  return STRIP_EXACT.has(k) || STRIP_PREFIXES.some((p) => k.startsWith(p));
}

export interface GuardEnvInput {
  base: Env;
  /** `<package>/core`. Session binding (no legacy discovery) is switched on by FABLE_ORCH_SESSION_BINDING=1. */
  coreDir: string;
  sessionId: string;
  guard: GuardName;
  /** Directory holding the session marker and sidecars (TMPDIR for the ledger scripts). */
  markerDir: string;
  /** LEDGER_GUARD_THRESHOLD for the spawn gate; null keeps the core default. */
  threshold?: number | null;
}

export function buildGuardEnv(input: GuardEnvInput): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.base)) {
    if (value === undefined) continue;
    if (isStrippedKey(key)) continue;
    out[key] = value;
  }
  out.FABLE_ORCH_HARNESS = "pi";
  out.FABLE_ORCH_SESSION_BINDING = "1";
  out.CLAUDE_CODE_SESSION_ID = input.sessionId;
  out.PI_SESSION_ID = input.sessionId;
  // Core metrics go into pi-foreman's state dir, never another harness's folder.
  out.FABLE_ORCH_METRICS_DIR = input.markerDir;
  // Claude-only duties of the stop hook: tmux teammate reaping and the `ps` walk.
  out.FABLE_ORCH_SWARM_CLEANUP = "0";
  out.FABLE_ORCH_TEAMMATE_STOP = "1";
  // Python's tempfile checks TMPDIR first on every OS: marker, task and stop sidecars.
  out.TMPDIR = input.markerDir;
  if (input.guard === "ledger_guard_spawn" && typeof input.threshold === "number") {
    out.LEDGER_GUARD_THRESHOLD = String(Math.max(0, Math.floor(input.threshold)));
  }
  return out;
}

/**
 * Git Bash (MSYS) rewrites POSIX-looking arguments (`/getConnectState`, `/in:x`) into Windows paths before a native exe sees them.
 * On win32, `shell.msysNoPathconv` (default true: an absent key counts as on) sets the two switches that stop it. Empty elsewhere.
 */
export function msysEnv(platform: string, cfg: unknown): Record<string, string> {
  if (platform !== "win32") return {};
  const shell = cfg && typeof cfg === "object" ? (cfg as Record<string, unknown>).shell : undefined;
  const on = shell && typeof shell === "object" ? (shell as Record<string, unknown>).msysNoPathconv : undefined;
  return on === false ? {} : { MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" };
}

export interface ShellPatchInput {
  env: Env;
  binDir: string;
  python: string | null;
  markerDir: string;
  delimiter?: string;
  /** Platform and the config object for `msysEnv`; absent = no MSYS switches. */
  platform?: string;
  config?: unknown;
  /** File check for the executable beside a Windows module folder. */
  exists?: (file: string) => boolean;
}

/**
 * Make `ledger` reachable from Pi's bash and powershell tools. Both build their env from
 * process.env at each command start (Pi utils/shell.js getShellEnv), so patching the
 * process env is enough. Idempotent.
 */
export function patchShellEnv(input: ShellPatchInput): void {
  const delim = input.delimiter ?? path.delimiter;
  const env = input.env;
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const entries = (env[pathKey] ?? "").split(delim).filter(Boolean);
  if (!entries.includes(input.binDir)) env[pathKey] = [input.binDir, ...entries].join(delim);
  if (input.python) env.PI_FOREMAN_PYTHON = input.python;
  env.PI_FOREMAN_STATE_DIR = input.markerDir;
  // Python 3.13 on Windows takes the null stdin of a shell command for a terminal and its new REPL then loops on an error.
  const hasBasicRepl = Object.keys(env).some((k) => (input.platform === "win32" ? k.toUpperCase() : k) === "PYTHON_BASIC_REPL");
  if (!hasBasicRepl) env.PYTHON_BASIC_REPL = "1";
  const msys = msysEnv(input.platform ?? "", input.config);
  if (input.platform === "win32" && Object.keys(msys).length === 0) {
    delete env.MSYS_NO_PATHCONV;
    delete env.MSYS2_ARG_CONV_EXCL;
  }
  Object.assign(env, msys);
  if (input.platform === "win32") {
    const key = Object.keys(env).find((k) => k.toLowerCase() === "psmodulepath");
    if (key !== undefined) {
      const win = path.win32;
      const exists = input.exists ?? existsSync;
      // Let each PowerShell edition add its own built-in modules; keep all user and shared entries as written.
      const rest = (env[key] ?? "").split(win.delimiter).filter((entry) =>
        win.basename(entry).toLowerCase() !== "modules" || !exists(win.join(win.dirname(entry), "pwsh.exe")));
      if (rest.some(Boolean)) env[key] = rest.join(win.delimiter);
      else delete env[key];
    }
  }
}

/** The home dir the way Node's `os.homedir()` finds it: USERPROFILE on win32 (a stale HOME of a POSIX-style shell is ignored), HOME elsewhere. */
export function homeFor(env: Env, platform: string = process.platform): string {
  return (platform === "win32" ? env.USERPROFILE : env.HOME) || os.homedir();
}

/** Pi agent dir: PI_CODING_AGENT_DIR (tilde expanded) or ~/.pi/agent (Pi config.js getAgentDir). */
export function piAgentDir(env: Env, home: string): string {
  const raw = env.PI_CODING_AGENT_DIR;
  if (raw) {
    if (raw === "~") return home;
    if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(home, raw.slice(2));
    return raw;
  }
  return path.join(home, ".pi", "agent");
}
