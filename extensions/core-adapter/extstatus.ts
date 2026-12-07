// Helpers that run an untrusted program for the sidebar strip, the PR watch, push notices and scripts: the
// command line is split like a POSIX shell reads it (no expansion), the program is resolved outside the
// workspace, and it runs without a shell in its own process group under a timeout and output caps.
// Labels taken from its output are display data only (control characters and known secrets removed).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { redactCommand } from "./trace.ts";
import { realDeep, under } from "./triage.ts";
import { resolveBin } from "./ghbin.ts";

export const STATUS_TIMEOUT_MS = 10_000;
export const MAX_STDOUT = 16 * 1024;
export const MAX_STDERR = 4 * 1024;

/** Words of a command line as a POSIX shell reads quotes and backslashes (no expansion of any kind); null on an open quote or an empty line. */
export function splitCommandLine(line: string): string[] | null {
  const out: string[] = [];
  let cur: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return null;
      cur = (cur ?? "") + line.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      let j = i + 1;
      let body = "";
      for (; j < line.length && line[j] !== '"'; j++) {
        if (line[j] === "\\" && j + 1 < line.length && '"\\$`'.includes(line[j + 1])) j++;
        body += line[j];
      }
      if (j >= line.length) return null;
      cur = (cur ?? "") + body;
      i = j;
    } else if (c === "\\") {
      if (i + 1 >= line.length) return null;
      cur = (cur ?? "") + line[++i];
    } else if (c === " " || c === "\t" || c === "\n") {
      if (cur !== null) out.push(cur);
      cur = null;
    } else cur = (cur ?? "") + c;
  }
  if (cur !== null) out.push(cur);
  return out.length > 0 ? out : null;
}

export interface ResolveInput {
  workspace: string;
  env: NodeJS.ProcessEnv;
  platform: string;
}

/**
 * The program to run, or null (program_missing). A first word without a path separator is looked up on PATH
 * (PATHEXT on Windows); one with a separator must be absolute. The real path (symlinks resolved) must lie outside
 * the workspace's real path; `.cmd` and `.bat` programs are refused.
 */
export function resolveProgram(first: string, input: ResolveInput): string | null {
  const win = input.platform === "win32";
  if (!first || first.includes("\0")) return null;
  const sep = first.includes("/") || (win && first.includes("\\"));
  let found: string | null;
  if (sep) found = path.isAbsolute(first) ? first : null;
  else found = resolveBin(first, input.workspace, input.env, input.platform, win ? input.env.PATHEXT || ".COM;.EXE" : undefined);
  if (!found) return null;
  if (/\.(cmd|bat)$/i.test(found)) return null;
  let real: string;
  try {
    if (!fs.statSync(found).isFile()) return null;
    if (!win) fs.accessSync(found, fs.constants.X_OK);
    real = fs.realpathSync.native(found);
  } catch {
    return null;
  }
  if (/\.(cmd|bat)$/i.test(real)) return null;
  if (under(realDeep(input.workspace), real, input.platform)) return null;
  return real;
}

const CONTROL = /[\p{Cc}\p{Cf}]/gu;

/** A display label: control characters and known secrets removed, cut to `max` characters. */
export function cleanLabel(raw: string, max: number): string {
  return Array.from(redactCommand(raw.replace(CONTROL, "")).replace(CONTROL, "").trim()).slice(0, max).join("").trim();
}

export interface StatusRunOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxStdout: number;
  maxStderr: number;
  /** Called with the child's pid right after the start (the watch runner kills the group on a signal). */
  onSpawn?: (pid: number | undefined) => void;
}
export interface StatusRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** stdout went over the cap (the process was stopped). */
  overflow: boolean;
  timedOut: boolean;
  error?: Error;
}
export type StatusSpawner = (program: string, args: string[], options: StatusRunOptions) => Promise<StatusRunResult>;

/** Kill the process group of `pid` (POSIX kill(-pgid), Windows taskkill /T). */
export function killGroup(pid: number | undefined, platform: string = process.platform): void {
  if (!pid) return;
  try {
    if (platform === "win32") spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => undefined);
    else process.kill(-pid, "SIGKILL");
  } catch {
    // already gone
  }
}

export const defaultStatusSpawner: StatusSpawner = (program, args, o) =>
  new Promise((resolve) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let overflow = false;
    let timedOut = false;
    let settled = false;
    let child: ReturnType<typeof spawn>;
    const finish = (r: StatusRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const result = (code: number | null): StatusRunResult => ({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), overflow, timedOut });
    try {
      child = spawn(program, args, { cwd: o.cwd, env: o.env, shell: false, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: "", overflow: false, timedOut: false, error: error as Error });
      return;
    }
    o.onSpawn?.(child.pid);
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
      finish(result(null));
    }, o.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (overflow) return;
      outLen += chunk.length;
      if (outLen > o.maxStdout) {
        overflow = true;
        killGroup(child.pid);
        finish(result(null));
        return;
      }
      out.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (errLen >= o.maxStderr) return; // drained, not kept
      err.push(chunk.subarray(0, o.maxStderr - errLen));
      errLen += Math.min(chunk.length, o.maxStderr - errLen);
    });
    child.on("error", (error) => finish({ ...result(null), error }));
    child.on("close", (code) => finish(result(code)));
  });
