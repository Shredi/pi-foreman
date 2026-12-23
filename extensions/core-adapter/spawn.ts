// Process spawning with a hard timeout. No shell, hidden window on Windows.
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";

export interface SpawnOptions {
  input?: string;
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs: number;
  /** The caller already quoted the Windows command line (cmd.exe /s /c). */
  windowsVerbatimArguments?: boolean;
  /** Redirect stdout and stderr to the null device; inherit stdin unless input is provided. */
  discardOutput?: boolean;
  /** Aborting kills the child (SIGTERM, SIGKILL after 2 s) and resolves once it has closed. */
  signal?: AbortSignal;
}

export interface SpawnResult {
  code: number | null;
  signal?: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** Original captured bytes, present only for a stream that is not valid UTF-8. */
  rawStdout?: Buffer;
  rawStderr?: Buffer;
  /** Set when the process could not be started (ENOENT, EACCES, bad cwd). */
  error?: Error;
  timedOut: boolean;
}

export type Spawner = (command: string, args: string[], options: SpawnOptions) => Promise<SpawnResult>;

const MAX_OUTPUT = 1024 * 1024;
const ABORT_KILL_GRACE_MS = 2000;
const TIMEOUT_PIPE_DRAIN_MS = 100;

function isUtf8(bytes: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** As with setEncoding("utf8"), the cap counts UTF-16 units before each append. */
function capture(stream: Readable | null): () => Buffer {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const chunks: Buffer[] = [];
  let length = 0;
  stream?.on("data", (chunk: Buffer | Uint8Array | string) => {
    if (length >= MAX_OUTPUT) return;
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += decoder.decode(buf, { stream: true }).length;
    chunks.push(buf);
  });
  return () => {
    const bytes = Buffer.concat(chunks);
    if ((length >= MAX_OUTPUT || !stream?.readableEnded) && decoder.decode()) {
      // An unfinished UTF-8 suffix had not been delivered by setEncoding. Don't report a
      // synthetic decoding error for a split character beyond the capture boundary.
      let i = bytes.length - 1;
      while (i > 0 && (bytes[i]! & 0xc0) === 0x80) i--;
      return bytes.subarray(0, i);
    }
    return bytes;
  };
}

export const defaultSpawner: Spawner = (command, args, options) =>
  new Promise((resolve) => {
    let timedOut = false;
    let settled = false;
    const finish = (result: Omit<SpawnResult, "stdout" | "stderr">): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(pipeTimer);
      options.signal?.removeEventListener("abort", onAbort);
      const stdout = capturedStdout(), stderr = capturedStderr();
      resolve({ ...result, stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8"),
        ...(isUtf8(stdout) ? {} : { rawStdout: stdout }), ...(isUtf8(stderr) ? {} : { rawStderr: stderr }) });
    };
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let pipeTimer: ReturnType<typeof setTimeout> | undefined;
    let aborted = false;
    const abortError = (): Error => new Error("aborted");
    const closePipes = (): void => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();
    };
    const onAbort = (): void => {
      if (aborted || settled || timedOut) return;
      aborted = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // already gone
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
        // A descendant can hold the pipes open, but still wait for this child to close.
        closePipes();
      }, ABORT_KILL_GRACE_MS);
    };
    if (options.signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "", error: abortError(), timedOut: false });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: options.windowsVerbatimArguments,
        stdio: options.discardOutput ? [options.input === undefined ? "inherit" : "pipe", "ignore", "ignore"] : ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: "", error: error as Error, timedOut: false });
      return;
    }
    const drainTimedOutPipes = (): void => {
      if (!timedOut || pipeTimer !== undefined) return;
      // On all platforms, a descendant can inherit the pipes. Once the direct child has exited,
      // allow buffered output to drain briefly, then close our ends if EOF has not arrived.
      pipeTimer = setTimeout(closePipes, TIMEOUT_PIPE_DRAIN_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.exitCode !== null || child.signalCode !== null) drainTimedOutPipes();
      try {
        if (process.platform === "win32") child.kill();
        else child.kill("SIGKILL");
      } catch {
        // The child may already have exited; close still accounts for its pipes.
      }
    }, options.timeoutMs);
    const capturedStdout = capture(child.stdout);
    const capturedStderr = capture(child.stderr);
    child.on("exit", drainTimedOutPipes);
    child.on("error", (error) => {
      if (!timedOut) finish({ code: null, error, timedOut });
    });
    child.on("close", (code, signal) => finish({ code: timedOut ? null : code, timedOut, ...(signal ? { signal } : {}), ...(aborted ? { error: abortError() } : {}) }));
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdin?.on("error", () => {
      // EPIPE when the child exits before reading stdin; the exit code tells the story.
    });
    child.stdin?.end(options.input ?? "");
  });
