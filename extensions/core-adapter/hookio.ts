// What the two hook ports of the ts move (ledger-guard-write.ts, ledger-bind.ts: steps 05) share: which thrown errors stand for a Python exception (the scripts catch
// every Exception and fail open; any other JS error is a bug of the port and is rethrown), the file calls that answer like Python outside the sandbox, the memoized temp
// dir, and the stdout line ending. Temporary migration code (removed with the Python scripts).
import * as path from "node:path";
import type { FileRoot } from "./paritykit.ts";
import { gettempdir } from "./ledgerrules.ts";
import { probeDir } from "./ledgercore.ts";
import { PyOSError, PyUncaught, PyUnicodeDecodeError } from "./pytext.ts";
import { ShlexValueError } from "./pyshlex.ts";

/** The text of the sandbox's refusal (paritykit's `createFileRoot`): a path outside the root, or one that leads out through a symlink. */
const SANDBOX_PREFIX = "file access outside the sandbox: ";
export const isSandboxRefusal = (e: unknown): boolean => e instanceof Error && e.message.startsWith(SANDBOX_PREFIX);

/**
 * True for a thrown error that stands for a Python `Exception`: a failed system call (errno code), a NUL in a path (Node's ERR_INVALID_ARG_VALUE, Python's ValueError),
 * a JSON or shlex or decode error, a sandbox refusal. The hook scripts catch all of those; a TypeError or RangeError of the port itself is not one.
 */
export function isPyException(e: unknown): boolean {
  if (e instanceof PyUncaught || e instanceof PyUnicodeDecodeError || e instanceof PyOSError || e instanceof SyntaxError || e instanceof ShlexValueError || isSandboxRefusal(e)) return true;
  if (e instanceof Error && /^\[Errno \d+\] /.test(e.message)) return true; // ledgerrules.gettempdir: Python raises FileNotFoundError
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && (/^E[A-Z0-9]+$/.test(code) || code === "ERR_INVALID_ARG_VALUE");
}

/** Runs `fn`: a Python-exception error becomes `onPyError`'s answer, any other error is rethrown. */
export function catching<T>(fn: () => T, onPyError: T): T {
  try {
    return fn();
  } catch (e) {
    if (isPyException(e)) return onPyError;
    throw e;
  }
}

/**
 * `os.path.realpath(p)`. A path the sandbox refuses (outside the root, or leading out of it) cannot be looked at: it is answered with its lexical absolute path
 * (candidate parity exception: Python would follow the symlinks there). Other errors are thrown.
 */
export function realpathOf(fs: FileRoot, cwd: string, p: string, platform: string): string {
  try {
    return fs.realpath(p);
  } catch (e) {
    if (isSandboxRefusal(e)) return (platform === "win32" ? path.win32 : path.posix).resolve(cwd, p);
    throw e;
  }
}

/** `os.path.isfile(p)`; a path the sandbox refuses is no file (candidate parity exception: Python would look). */
export function isFileOf(fs: FileRoot, p: string): boolean {
  try {
    return fs.isFile(p);
  } catch (e) {
    if (isSandboxRefusal(e)) return false;
    throw e;
  }
}

/** `tempfile.gettempdir()`: found once per run (Python caches it; the probe of a candidate dir writes and removes a file). */
export function memoTempdir(fs: FileRoot, env: Record<string, string>, cwd: string, platform: string): () => string {
  let dir: string | undefined;
  return () => (dir ??= gettempdir(env, cwd, (d) => probeDir(fs, d), platform));
}

/** `print(text)`: on Windows text mode turns "\n" into "\r\n". */
export const printed = (text: string, platform: string): string => (platform === "win32" ? `${text}\r\n` : `${text}\n`);
