import { spawnSync, type SpawnSyncOptions, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from "node:child_process";

// The slowest test with one of these starts took 3.4 s on Windows and 3.8 s on macOS.
// Allow about 30 times that, well below the 50-minute CI job limit.
export const CHILD_LIMIT_MS = 120_000;

export function runChildSync(cmd: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding): SpawnSyncReturns<string>;
export function runChildSync(cmd: string, args: readonly string[], options?: SpawnSyncOptions): SpawnSyncReturns<string | Buffer>;
export function runChildSync(cmd: string, args: readonly string[], options: SpawnSyncOptions = {}): SpawnSyncReturns<string | Buffer> {
  const { timeout = CHILD_LIMIT_MS, encoding } = options;
  const result = spawnSync(cmd, args, { ...options, timeout, killSignal: "SIGKILL" });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
    // V8 can report file URLs, while Bun can report plain paths. The basename works for either and for Windows drives.
    const caller = new Error().stack?.match(/^\s*at (?:.*[/\\])?([^/\\()\r\n]+\.test\.ts:\d+)(?::\d+)?\)?$/m)?.[1] ?? process.argv[1];
    const command = [JSON.stringify(cmd), ...args.map(arg => JSON.stringify(arg.length > 160 ? `${arg.slice(0, 160)}…` : arg))].join(" ");
    const stdoutBytes = typeof result.stdout === "string"
      ? Buffer.byteLength(result.stdout, encoding === "buffer" ? undefined : encoding ?? undefined)
      : result.stdout?.length ?? 0;
    const stderrTail = result.stderr?.slice(-512).toString() ?? "";
    throw new Error(`${caller}: child timed out after ${timeout} ms: ${command}\nstdout: ${stdoutBytes} bytes\nstderr tail: ${stderrTail}`);
  }
  return result;
}
