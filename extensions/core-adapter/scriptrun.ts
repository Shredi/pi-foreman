// Runner of an owner-approved script. Only the harness spawns it: the approved BYTES go to a new file created exclusively
// (mode 0700) in a new private temp dir, that file runs under POSIX sh with a fixed argv and environment, and file and dir are
// removed in every outcome. The path in the scratch dir is never executed. Nothing here inspects the script's text.
import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getShellConfig as piGetShellConfig } from "@earendil-works/pi-coding-agent";
import { bgSpawnFlags } from "./bg.ts";
import type { ShellConfigFn } from "./bg.ts";
import { stripChildIntercomEnv } from "./childenv.ts";
import { msysEnv } from "./env.ts";
import { killGroup } from "./extstatus.ts";
import { redactCommand } from "./trace.ts";

export type ScriptRunKind = "dry" | "run" | "undo";

export const SCRIPT_TIMEOUT_DEFAULT_S = 600;
export const SCRIPT_TIMEOUT_MAX_S = 3600;
/** A background job (`detach: true`): default 1 hour, at most 24 hours. */
export const SCRIPT_DETACH_TIMEOUT_DEFAULT_S = 3600;
export const SCRIPT_DETACH_TIMEOUT_MAX_S = 86400;
export const SCRIPT_TAIL_LINES = 40;
export const SCRIPT_TAIL_BYTES = 4 * 1024;
export const SCRIPT_DRY_ARG = "--dry-run";
export const SCRIPT_UNDO_ARG = "undo";

/** `<scratch root>/script-<name>-<hash8>-<dry|run|undo>-<n>.log`; the name keeps letters, digits, `.`, `_`, `-`; `n` counts per kind. */
export function scriptLogPath(scratchRoot: string, name: string, hash: string, kind: ScriptRunKind, n: number): string {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "script";
  return path.join(scratchRoot, `script-${safe}-${hash.slice(0, 8)}-${kind}-${n}.log`);
}

/** scriptLogPath with the first `n` from `from` on that names no existing file, so no run writes into an earlier log. */
export function freshScriptLogPath(scratchRoot: string, name: string, hash: string, kind: ScriptRunKind, from: number = 1): string {
  let n = Math.max(1, Math.floor(from));
  while (n < from + 10_000 && fs.existsSync(scriptLogPath(scratchRoot, name, hash, kind, n))) n++;
  return scriptLogPath(scratchRoot, name, hash, kind, n);
}

/** The time limit in seconds: default 600, at most 3600. */
export function scriptTimeoutSeconds(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(value, SCRIPT_TIMEOUT_MAX_S) : SCRIPT_TIMEOUT_DEFAULT_S;
}

/** The time limit of a background job in seconds: default 3600, at most 86400. */
export function scriptDetachTimeoutSeconds(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(value, SCRIPT_DETACH_TIMEOUT_MAX_S) : SCRIPT_DETACH_TIMEOUT_DEFAULT_S;
}

/** What the script left in its process group when it ended (POSIX only). */
export interface GroupLeftovers {
  /** Members found and ended (the script's own shell excluded), at most 20. */
  ended: Array<{ pid: number; command: string }>;
  /** Members beyond the 20 listed. */
  more?: number;
  /** The group existed but its members could not be listed. */
  unknown?: true;
  /** The group was still there 1 s after the kill. */
  stillPresent?: true;
}

export type GroupExec = (program: string, args: string[], timeoutMs: number) => Promise<{ code: number | null; stdout: string; failed?: boolean }>;

export interface EndGroupDeps {
  /** Runs pgrep and ps (tests inject a runner); `failed`: the binary is missing or the call timed out. */
  exec?: GroupExec;
  /** `process.kill` (tests inject one that fails with EPERM). */
  kill?: (pid: number, signal: NodeJS.Signals | number) => unknown;
}

const GROUP_LIST_TIMEOUT_MS = 2000;
const GROUP_PROBE_MS = 1000;
const GROUP_LIST_MAX = 20;
const GROUP_COMMAND_MAX = 120;

const defaultGroupExec: GroupExec = (program, args, timeoutMs) =>
  new Promise((resolve) => {
    try {
      execFile(program, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
        if (!err) return resolve({ code: 0, stdout: String(stdout) });
        const code = (err as { code?: unknown }).code;
        const killed = (err as { killed?: boolean }).killed === true;
        resolve(typeof code === "number" && !killed ? { code, stdout: String(stdout ?? "") } : { code: null, stdout: "", failed: true });
      });
    } catch {
      resolve({ code: null, stdout: "", failed: true });
    }
  });

const groupGone = (pid: number): boolean => {
  try {
    process.kill(-pid, 0);
    return false;
  } catch (err) {
    return (err as { code?: string }).code === "ESRCH";
  }
};

/**
 * End a script's process group and say what was in it. POSIX: SIGSTOP freezes the group (ESRCH: empty, nothing to report; EPERM with an empty `pgrep -g`: a group of unreaped zombies, empty too), pgrep -g lists it,
 * ps names the members (no environment read), SIGKILL ends it always (also when the listing failed), then up to 1 s of probes.
 * win32: the tree kill as before, nothing reported. Never throws.
 */
export async function endGroup(pid: number | undefined, platform: string = process.platform, deps: EndGroupDeps = {}): Promise<GroupLeftovers | undefined> {
  if (!pid) return undefined;
  if (platform === "win32") {
    killGroup(pid, platform);
    return undefined;
  }
  const exec = deps.exec ?? defaultGroupExec;
  const kill = deps.kill ?? ((p: number, sig: NodeJS.Signals | number) => process.kill(p, sig));
  let stopped = false;
  let unknown = false;
  let members: number[] = [];
  let commands = new Map<number, string>();
  try {
    try {
      kill(-pid, "SIGSTOP");
      stopped = true;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "ESRCH") return undefined;
      unknown = true; // cannot freeze or list: still kill below
      if (code === "EPERM") {
        // macOS answers EPERM for a group whose only members are unreaped zombies: an empty listing means the group is empty
        try {
          const listed = await exec("pgrep", ["-g", String(pid)], GROUP_LIST_TIMEOUT_MS);
          if (!listed.failed && listed.code === 1 && listed.stdout.trim() === "") return undefined;
        } catch {
          // unknown stays
        }
      }
    }
    if (stopped) {
      try {
        const listed = await exec("pgrep", ["-g", String(pid)], GROUP_LIST_TIMEOUT_MS);
        if (listed.failed || (listed.code !== 0 && listed.code !== 1)) unknown = true;
        else if (listed.code === 0) members = listed.stdout.split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n !== pid);
        if (members.length > 0) {
          const named = await exec("ps", ["-o", "pid=,command=", "-p", members.slice(0, GROUP_LIST_MAX).join(",")], GROUP_LIST_TIMEOUT_MS);
          if (!named.failed) {
            for (const line of named.stdout.split(/\r?\n/)) {
              const m = /^\s*(\d+)\s+(.*)$/.exec(line);
              if (m) commands.set(Number(m[1]), m[2]);
            }
          }
        }
      } catch {
        unknown = true;
      }
    }
  } finally {
    try {
      kill(-pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  const deadline = Date.now() + GROUP_PROBE_MS;
  let gone = groupGone(pid);
  while (!gone && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    gone = groupGone(pid);
  }
  const ended = members.slice(0, GROUP_LIST_MAX).map((m) => ({ pid: m, command: redactCommand(commands.get(m) ?? "(command unknown)").slice(0, GROUP_COMMAND_MAX) }));
  const more = members.length - ended.length;
  if (ended.length === 0 && !unknown && gone) return undefined;
  return { ended, ...(more > 0 ? { more } : {}), ...(unknown ? { unknown: true as const } : {}), ...(gone ? {} : { stillPresent: true as const }) };
}

/** The line(s) a result adds for what the script left in its process group; empty when there is nothing to say. */
export function leftoversText(l: GroupLeftovers | undefined): string {
  if (!l) return "";
  const parts: string[] = [];
  if (l.ended.length > 0) parts.push(`Processes still running in the script's process group were ended: ${l.ended.map((e) => `${e.pid} ${e.command}`).join(", ")}${l.more ? ` (${l.more} more)` : ""}.`);
  if (l.unknown) parts.push("The script's process group was ended at its end; its members could not be listed.");
  if (l.stillPresent) parts.push("Part of the process group was still present after the kill.");
  if (parts.length === 0) return "";
  return `${parts.join(" ")} A process that must outlive the script needs its own service (systemd, launchd); detach: true keeps the whole script running as a background job.`;
}

/** The POSIX shell that runs the run file: `/bin/sh`; on win32 Git Bash (Pi's shell config), never cmd.exe. Null when there is none. */
export function scriptShell(platform: string = process.platform, opts: { getShellConfig?: ShellConfigFn; shellPath?: string } = {}): string | null {
  if (platform !== "win32") return "/bin/sh";
  try {
    const cfg = (opts.getShellConfig ?? piGetShellConfig)(opts.shellPath || undefined);
    if (cfg.commandTransport === "stdin") return null;
    return path.win32.isAbsolute(cfg.shell) && /(^|[\\/])(bash|sh)(\.exe)?$/i.test(cfg.shell) ? cfg.shell : null;
  } catch {
    return null;
  }
}

/** The fixed argv after the shell: the run file, plus `--dry-run` on a dry run and the single argument `undo` on an undo run. */
export function scriptArgv(file: string, kind: ScriptRunKind): string[] {
  return kind === "dry" ? [file, SCRIPT_DRY_ARG] : kind === "undo" ? [file, SCRIPT_UNDO_ARG] : [file];
}

/** The environment of a run: `env` without the intercom identity, with the MSYS switches on win32; DRY_RUN=1 on a dry run, no DRY_RUN on a real run. */
export function scriptEnv(env: NodeJS.ProcessEnv, kind: ScriptRunKind, platform: string = process.platform, config?: unknown): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, ...msysEnv(platform, config) };
  stripChildIntercomEnv(out);
  for (const k of Object.keys(out)) if ((platform === "win32" ? k.toUpperCase() : k) === "DRY_RUN") delete out[k];
  if (kind === "dry") out.DRY_RUN = "1";
  return out;
}

/** The last lines of a log (at most 40 lines and 4 KiB), secrets redacted as in the trace. The log file itself stays as written. */
export function scriptLogTail(logPath: string): string {
  try {
    const fd = fs.openSync(logPath, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, SCRIPT_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      let lines = buf.toString("utf8").replace(/\r?\n$/, "").split(/\r?\n/);
      if (size > len && lines.length > 1) lines = lines.slice(1); // the first line is cut
      return redactCommand(lines.slice(-SCRIPT_TAIL_LINES).join("\n"));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

export interface ScriptRunInput {
  /** The bytes that run (approved, or an allowed fix of them). */
  bytes: Buffer;
  kind: ScriptRunKind;
  /** Workspace root. */
  cwd: string;
  logPath: string;
  /** Default 600, at most 3600 (a background job: 3600, at most 86400). */
  timeoutSeconds?: number;
  signal?: AbortSignal;
  platform?: string;
  env?: NodeJS.ProcessEnv;
  /** The config object for `msysEnv`. */
  config?: unknown;
  getShellConfig?: ShellConfigFn;
  shellPath?: string;
  /** Parent of the private run dir (default: the OS temp dir). */
  tmpDir?: string;
  /** Return a ScriptRunDetached right after the spawn (a background job); for a real run (kind "run") the time limit is the job's (default 3600, at most 86400), any other kind keeps the normal limit. */
  detachAtStart?: boolean;
  /** An abort after the script started detaches it instead of killing it: runScript returns a ScriptRunDetached and the run goes on (the time limit still kills). */
  detachOnAbort?: boolean;
}

/** A started run that outlived its tool call's abort. `finished` resolves once, with the real outcome; `stop` kills the process group (`why` says whether the owner agent stopped it or the session ended). */
export interface ScriptRunDetached {
  detached: true;
  pid: number | undefined;
  finished: Promise<ScriptRunResult>;
  stop: (why: "stopped" | "aborted") => void;
}

export interface ScriptRunResult {
  kind: ScriptRunKind;
  exitCode: number | null;
  signal: string | null;
  seconds: number;
  /** The time limit was hit and the process group killed. */
  timedOut: boolean;
  aborted: boolean;
  /** What the script left in its process group (POSIX; absent when nothing). */
  leftovers?: GroupLeftovers;
  /** A detached run ended by the `stop` action. */
  stopped?: boolean;
  logPath: string;
  /** Last lines of the log, redacted. */
  tail: string;
  /** Set when the shell could not be started. */
  error?: string;
  /** The script process was really spawned (an abort or timeout after that still counts; an abort before it, a refusal or a spawn error does not). */
  started: boolean;
}

export interface ScriptRunRefusal {
  code: "no_posix_shell";
  error: string;
}

/** Run `bytes` once and wait for its exit; an abort kills the group. Never rejects. */
export function runScript(input: ScriptRunInput): Promise<ScriptRunResult | ScriptRunRefusal> {
  return runScriptInner({ ...input, detachOnAbort: false }, () => undefined);
}

/** runScript, except that with `detachAtStart` it returns a ScriptRunDetached right after the spawn, and with `detachOnAbort` an abort after the script started returns a ScriptRunDetached at once and the run goes on. Never rejects. */
export async function runScriptDetachable(input: ScriptRunInput): Promise<ScriptRunResult | ScriptRunRefusal | ScriptRunDetached> {
  let detach: (d: ScriptRunDetached) => void = () => undefined;
  const detachedP = new Promise<ScriptRunDetached>((resolve) => (detach = resolve));
  const box: { finished?: Promise<ScriptRunResult | ScriptRunRefusal> } = {};
  box.finished = runScriptInner(input, (pid, stop) =>
    detach({
      detached: true,
      pid,
      // read later: with detachAtStart this callback runs before runScriptInner returns its promise
      get finished() {
        return box.finished as Promise<ScriptRunResult>;
      },
      stop,
    }),
  );
  return input.detachOnAbort || input.detachAtStart ? Promise.race([box.finished, detachedP]) : box.finished;
}

async function runScriptInner(input: ScriptRunInput, onDetach: (pid: number | undefined, stop: ScriptRunDetached["stop"]) => void): Promise<ScriptRunResult | ScriptRunRefusal> {
  const platform = input.platform ?? process.platform;
  const shell = scriptShell(platform, input);
  if (!shell) return { code: "no_posix_shell", error: "pi-foreman: foreman_script refused (no_posix_shell): no POSIX shell found (on Windows the script runs in Git Bash; cmd.exe is never used). Install Git for Windows or set Pi's shellPath." };
  const started = Date.now();
  const done = (r: Partial<ScriptRunResult>): ScriptRunResult => ({ kind: input.kind, exitCode: null, signal: null, seconds: Math.round((Date.now() - started) / 100) / 10, timedOut: false, aborted: false, started: false, logPath: input.logPath, tail: scriptLogTail(input.logPath), ...r });
  // aborted before the start: nothing spawns, no run file, no log
  if (input.signal?.aborted) return done({ aborted: true, tail: "" });
  let dir: string | null = null;
  let logFd: number | null = null;
  try {
    dir = fs.mkdtempSync(path.join(input.tmpDir ?? os.tmpdir(), "pi-foreman-script-"));
    const file = path.join(dir, "run.sh");
    const fd = fs.openSync(file, "wx", 0o700);
    try {
      fs.writeFileSync(fd, input.bytes);
    } finally {
      fs.closeSync(fd);
    }
    fs.mkdirSync(path.dirname(input.logPath), { recursive: true, mode: 0o700 });
    // "wx": a log is new per run (freshScriptLogPath); on win32 it also grants the write access the MSYS runtime needs (bg.ts)
    logFd = fs.openSync(input.logPath, "wx", 0o600);
    const arg = platform === "win32" ? file.split("\\").join("/") : file;
    const child = spawn(shell, scriptArgv(arg, input.kind), { cwd: input.cwd, ...bgSpawnFlags(platform), windowsHide: true, stdio: ["ignore", logFd, logFd], env: scriptEnv(input.env ?? process.env, input.kind, platform, input.config) });
    const end = await new Promise<Partial<ScriptRunResult>>((resolve) => {
      let timedOut = false;
      let aborted = false;
      let stopped = false;
      let detached = false;
      let ending: Promise<GroupLeftovers | undefined> | null = null;
      const kill = (): Promise<GroupLeftovers | undefined> => (ending ??= endGroup(child.pid, platform));
      const timer = setTimeout(() => {
        timedOut = true;
        void kill();
      }, (input.detachAtStart && input.kind === "run" ? scriptDetachTimeoutSeconds(input.timeoutSeconds) : scriptTimeoutSeconds(input.timeoutSeconds)) * 1000);
      const detachNow = (): boolean => {
        if (child.pid === undefined || detached) return false;
        // the tool call is aborted (or the run was asked for in the background), the script is not: it runs on and its outcome is read from `finished`
        detached = true;
        input.signal?.removeEventListener("abort", onAbort);
        onDetach(child.pid, (why) => {
          if (why === "stopped") stopped = true;
          else aborted = true;
          void kill();
        });
        return true;
      };
      const onAbort = (): void => {
        if (input.detachOnAbort && detachNow()) return;
        aborted = true;
        void kill();
      };
      const finish = (r: Partial<ScriptRunResult>): void => {
        clearTimeout(timer);
        input.signal?.removeEventListener("abort", onAbort);
        // POSIX: what the script left in its process group ends with it (and is named); win32: the tree kill needs a live root, so nothing after a normal exit
        const ended = platform !== "win32" ? kill() : ending ?? Promise.resolve(undefined);
        void ended.then(
          (leftovers) => resolve({ ...r, timedOut, aborted, ...(stopped ? { stopped } : {}), ...(leftovers ? { leftovers } : {}) }),
          () => resolve({ ...r, timedOut, aborted, ...(stopped ? { stopped } : {}) }),
        );
      };
      child.on("error", (err) => finish({ error: `could not start ${shell}: ${err.message}`, started: child.pid !== undefined }));
      child.on("exit", (code, sig) => finish({ exitCode: code, signal: sig, started: true }));
      if (input.signal?.aborted) onAbort();
      else input.signal?.addEventListener("abort", onAbort, { once: true });
      if (input.detachAtStart) detachNow();
    });
    return done(end);
  } catch (err) {
    return done({ error: `could not run the script: ${(err as Error).message}` });
  } finally {
    if (logFd !== null) {
      try {
        fs.closeSync(logFd);
      } catch {
        // already closed
      }
    }
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // left for the OS temp cleanup
      }
    }
  }
}
