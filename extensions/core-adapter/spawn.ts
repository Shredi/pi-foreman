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
  /**
   * The most UTF-16 units stdout or stderr may have, a whole number from 0 to MAX_STRING_UNITS. More is an `error` with code `output_cap` and no text: the child
   * is killed as by an abort. Unset, each stream is silently cut near 1 MiB.
   */
  maxOutput?: number;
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
/** V8's longest string; a longer output would throw when it becomes text. */
const MAX_STRING_UNITS = 536_870_888;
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

/**
 * As with setEncoding("utf8"), the default cap counts UTF-16 units before each append. A set `maxOutput` is checked before a chunk is
 * stored: over it, `onOver` is called once and the answer is undefined.
 */
function capture(stream: Readable | null, maxOutput: number | undefined, onOver: () => void): () => Buffer | undefined {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const chunks: Buffer[] = [];
  let length = 0;
  let over = false;
  const full = (): boolean => maxOutput === undefined && length >= MAX_OUTPUT;
  stream?.on("data", (chunk: Buffer | Uint8Array | string) => {
    if (over || full()) return;
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += decoder.decode(buf, { stream: true }).length;
    if (maxOutput !== undefined && length > maxOutput) {
      over = true;
      chunks.length = 0;
      onOver();
      return;
    }
    chunks.push(buf);
  });
  return () => {
    if (over) return undefined;
    const bytes = Buffer.concat(chunks);
    const rest = decoder.decode();
    if ((full() || !stream?.readableEnded) && rest) {
      // An unfinished UTF-8 suffix had not been delivered by setEncoding. Don't report a
      // synthetic decoding error for a split character beyond the capture boundary.
      let i = bytes.length - 1;
      while (i > 0 && (bytes[i]! & 0xc0) === 0x80) i--;
      return bytes.subarray(0, i);
    }
    // An unfinished character at the end becomes a replacement character in the text.
    if (maxOutput !== undefined && length + rest.length > maxOutput) return undefined;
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
      if (!stdout || !stderr) {
        resolve({ ...result, code: null, stdout: "", stderr: "", error: result.error ?? outputCapError() });
        return;
      }
      resolve({ ...result, stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8"),
        ...(isUtf8(stdout) ? {} : { rawStdout: stdout }), ...(isUtf8(stderr) ? {} : { rawStderr: stderr }) });
    };
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let pipeTimer: ReturnType<typeof setTimeout> | undefined;
    let stopped: Error | undefined;
    const abortError = (): Error => new Error("aborted");
    const outputCapError = (): Error => Object.assign(new Error(`more than ${options.maxOutput} characters of output`), { code: "output_cap" });
    const closePipes = (): void => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();
    };
    const stop = (reason: Error): void => {
      if (stopped || settled || timedOut) return;
      stopped = reason;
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
    const onAbort = (): void => stop(abortError());
    // NaN would switch the cap off; a negative cap would fail even an empty output after the child ran.
    if (options.maxOutput !== undefined && !(Number.isInteger(options.maxOutput) && options.maxOutput >= 0 && options.maxOutput <= MAX_STRING_UNITS)) {
      const error = Object.assign(new RangeError(`maxOutput must be a whole number from 0 to ${MAX_STRING_UNITS}`), { code: "ERR_OUT_OF_RANGE" });
      resolve({ code: null, stdout: "", stderr: "", error, timedOut: false });
      return;
    }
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
    const onOver = (): void => stop(outputCapError());
    const capturedStdout = capture(child.stdout, options.maxOutput, onOver);
    const capturedStderr = capture(child.stderr, options.maxOutput, onOver);
    child.on("exit", drainTimedOutPipes);
    child.on("error", (error) => {
      if (!timedOut) finish({ code: null, error, timedOut });
    });
    child.on("close", (code, signal) => finish({ code: timedOut ? null : code, timedOut, ...(signal ? { signal } : {}), ...(stopped ? { error: stopped } : {}) }));
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdin?.on("error", () => {
      // EPIPE when the child exits before reading stdin; the exit code tells the story.
    });
    child.stdin?.end(options.input ?? "");
  });
