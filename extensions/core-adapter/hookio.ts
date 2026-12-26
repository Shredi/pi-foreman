// What the two hook ports of the ts move (ledger-guard-write.ts, ledger-bind.ts: steps 05) share: which thrown errors stand for a Python exception (the scripts catch
// every Exception and fail open; any other JS error is a bug of the port and is rethrown), the file calls that answer like Python outside the sandbox, the memoized temp
// dir, and the stdout line ending. Temporary migration code (removed with the Python scripts).
import { constants } from "node:os";
import { getSystemErrorMessage } from "node:util";
import { encodeSurrogateEscapes, isUtf8, LoneSurrogatePathError, type FileRoot, type PortOutput } from "./paritykit.ts";
import { gettempdir } from "./ledgerrules.ts";
import { probeDir } from "./ledgercore.ts";
import { decodeUtf8Strict, PyOSError, pyOSError, pyRepr, PyUncaught, PyUnicodeDecodeError } from "./pytext.ts";
import { ShlexValueError } from "./pyshlex.ts";

/** Python text-stream newline translation, applied once to the complete output stream. */
export function pyTextLines(text: string, platform: string): string {
  return platform === "win32" ? text.replace(/\n/g, "\r\n") : text;
}

/** Python's stderr uses backslashreplace even when stdout uses surrogateescape. */
export function pyStderrLines(text: string, platform: string): string {
  return pyTextLines(text.replace(/[\ud800-\udfff]/gu, (ch) => `\\u${ch.charCodeAt(0).toString(16)}`), platform);
}

function utf8Error(text: string, surrogateescape = false): PyUncaught | undefined {
  if (!/[\ud800-\udfff]/u.test(text)) return undefined;
  const chars = Array.from(text);
  const lone = (ch: string): boolean => /^[\ud800-\udfff]$/u.test(ch);
  const start = chars.findIndex((ch) => lone(ch) && !(surrogateescape && /^[\udc80-\udcff]$/.test(ch)));
  if (start === -1) return undefined;
  let end = start;
  // CPython consumes escapable bytes at the start of a run; after the first bad surrogate it reports the whole remaining run.
  while (end + 1 < chars.length && lone(chars[end + 1]!)) end++;
  const where = end === start ? `character '\\u${chars[start]!.charCodeAt(0).toString(16)}' in position ${start}` : `characters in position ${start}-${end}`;
  return new PyUncaught("UnicodeEncodeError", `'utf-8' codec can't encode ${where}: surrogates not allowed`);
}

/** subprocess text mode: strict decoding before universal newlines. Step 12 uses UTF-8 even in legacy libc locales. */
export function pyChildText(output: Buffer | string): string {
  return (typeof output === "string" ? output : decodeUtf8Strict(output)).replace(/\r\n?/g, "\n");
}

/** Encode stdout per print call. A failed print leaves anything already written to the stream intact. */
export function pyOutput(result: PortOutput, platform: string, laterWrites: readonly string[] = [], surrogateescape = false): PortOutput {
  let stdout = "";
  const chunks: Buffer[] = [];
  let { exit } = result;
  let stderr = pyStderrLines(result.stderr, platform);
  for (const write of [result.stdout, ...laterWrites]) {
    const text = pyTextLines(write, platform);
    const err = utf8Error(text, surrogateescape);
    if (err) {
      exit = 1;
      stderr += pyStderrLines(`${err.type}: ${err.message}\n`, platform);
      break;
    }
    if (surrogateescape) chunks.push(encodeSurrogateEscapes(text));
    else stdout += text;
  }
  if (!surrogateescape) return { exit, stdout, stderr };
  const bytes = Buffer.concat(chunks);
  return isUtf8(bytes) ? { exit, stdout: bytes.toString("utf8"), stderr }
    : { exit, stdout: bytes.toString("latin1"), stderr, rawStdout: bytes };
}

/** Python path predicates treat an unencodable name as absent, but containment refusals still propagate. */
export function pyPathPredicate<T>(probe: () => T, missing: T): T {
  try { return probe(); }
  catch (e) {
    if (e instanceof LoneSurrogatePathError) return missing;
    throw e;
  }
}

/** Windows environment names are case-insensitive even when copied into a plain object. */
export function envGet(env: Record<string, string>, name: string, platform: string): string | undefined {
  if (Object.hasOwn(env, name)) return env[name];
  if (platform !== "win32") return undefined;
  const folded = name.toUpperCase();
  return Object.entries(env).find(([key]) => key.toUpperCase() === folded)?.[1];
}

/** The text of the sandbox's refusal (paritykit's `createFileRoot`): a path outside the root, or one that leads out through a symlink. */
const SANDBOX_PREFIX = "file access outside the sandbox: ";
export const isSandboxRefusal = (e: unknown): boolean => e instanceof Error && e.message.startsWith(SANDBOX_PREFIX);

/** Format the common Python filesystem errors, and retain native errno and names for other libuv errors. */
export function pyFsError(e: unknown, names: string[], platform: string): unknown {
  if (e instanceof PyOSError || isSandboxRefusal(e)) return e;
  if (e instanceof LoneSurrogatePathError && platform !== "win32") {
    // The error ends with the original path as a JSON string, including escaped surrogates.
    const path = /^file access refused: lone surrogate U\+[\dA-F]+ in the path (.*)$/s.exec(e.message)?.[1];
    if (path !== undefined) return utf8Error(JSON.parse(path) as string, true) ?? e;
  }
  const { code, errno, syscall } = (e ?? {}) as NodeJS.ErrnoException;
  if (code === "ESPECIALFILE" && e instanceof Error) return new PyOSError(e.message);
  const formatted = pyOSError(e, names, platform);
  if (formatted !== e) return formatted;
  const number = code && (constants.errno as Record<string, number>)[code];
  if (!number || typeof errno !== "number" || errno >= 0) return e;
  const text = code === "EOPNOTSUPP" && platform === "darwin" && syscall === "copyfile" ? "Operation not supported on socket"
    : code === "EILSEQ" && platform === "linux" ? "Invalid or incomplete multibyte or wide character" : getSystemErrorMessage(errno);
  return new PyOSError(`[Errno ${number}] ${text[0]?.toUpperCase()}${text.slice(1)}${names.length ? `: ${names.map(pyRepr).join(" -> ")}` : ""}`);
}

/** `pyFsError` for a file Python opens, reads, writes or closes: on Windows these calls give the errno of the C runtime, never a WinError. */
export function pyOpenError(e: unknown, names: string[], platform: string): unknown {
  const { code = "" } = (e ?? {}) as NodeJS.ErrnoException;
  if (platform !== "win32" || !code) return pyFsError(e, names, platform);
  const crt = { EPERM: "EACCES", EBUSY: "EACCES", EISDIR: "EACCES", ENOTDIR: "ENOENT" }[code];
  return pyFsError(crt ? { code: crt } : e, names, "linux");
}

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

/**
 * Runs `fn`: a Python-exception error becomes `onPyError`'s answer, any other error is rethrown. A rethrown error (a bug of the port) makes `main` REJECT where Python
 * would have failed open (no output, exit 0): step 07, which wires the ports in, must turn a rejected `main` into that fail-open answer.
 */
export function catching<T>(fn: () => T, onPyError: T): T {
  try {
    return fn();
  } catch (e) {
    if (isPyException(e)) return onPyError;
    throw e;
  }
}

/**
 * A string Python's POSIX file calls cannot encode: a lone surrogate other than U+DC80..U+DCFF (those are `surrogateescape` bytes). `os.path.realpath` raises
 * UnicodeEncodeError on it (a ValueError, so `os.path.isfile` answers false). On Windows the wide-character API takes it, so nothing raises there.
 */
export function pyUnencodable(p: string, platform: string): boolean {
  if (platform === "win32") return false;
  for (const ch of p) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff && !(cp >= 0xdc80 && cp <= 0xdcff)) return true;
  }
  return false;
}

/**
 * A POSIX path with a `surrogateescape` character (U+DC80..U+DCFF): Python's file calls turn it into a raw non-UTF-8 byte of the name, which `io.fs` (strings, UTF-8)
 * cannot address. Stricter than Python: the binder treats such a file as missing (no bind), the guard denies the Write (ledger-guard-write.ts).
 */
export function pyRawByteName(p: string, platform: string): boolean {
  return platform !== "win32" && /[\udc80-\udcff]/.test(p.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ""));
}

/**
 * THE gate every path passes before it reaches `io.fs` (file_path, marker ledger, `-f` targets, Bash cwd, temp dir, metrics dir): Node would turn a lone surrogate into
 * U+FFFD and reach another entry. A lone U+D800..U+DC7F throws what `os.fsencode` raises (a Python exception: the hook scripts fail open on it, or swallow it).
 * A raw-byte one (U+DC80..U+DCFF; on Windows any lone surrogate, which the kit refuses too) answers "raw": a name `io.fs` cannot address, each caller fails CLOSED
 * (stricter than Python). Else "ok". The kit refuses a lone surrogate it cannot hand to Node (paritykit `refuseLoneSurrogate`): a route that skips this gate throws there, a loud bug.
 */
export function gatePath(p: string, platform: string): "ok" | "raw" {
  if (pyUnencodable(p, platform)) throw new PyUncaught("UnicodeEncodeError", "'utf-8' codec can't encode character: surrogates not allowed");
  if (pyRawByteName(p, platform)) return "raw";
  if (platform === "win32" && /[\ud800-\udfff]/.test(p.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ""))) return "raw"; // Windows: Python takes a lone surrogate, the kit cannot hand it to Node
  return "ok";
}

/**
 * `os.path.realpath(p)`. A path the sandbox refuses (outside the root, or leading out of it through a link) or a raw-byte name cannot be looked at: the answer is null
 * and each caller fails CLOSED (a stricter-than-Python case: Python would follow the link). A lone surrogate Python cannot encode throws like Python. Other errors are thrown.
 */
export function realpathOf(fs: FileRoot, p: string, platform: string): string | null {
  if (gatePath(p, platform) === "raw") return null;
  try {
    return fs.realpath(p);
  } catch (e) {
    if (isSandboxRefusal(e)) return null;
    throw e;
  }
}

/**
 * `os.path.isfile(p)` with the sandbox refusal told apart: "refused" when the root will not look at the path (outside the root, or a link leading out of it), "file"
 * or "none" otherwise. A raw-byte file name is "none" (parity exception: it cannot be looked at).
 */
export function fileProbe(fs: FileRoot, p: string, platform: string): "file" | "none" | "refused" {
  try {
    if (gatePath(p, platform) === "raw") return "none";
    return fs.isFile(p) ? "file" : "none";
  } catch (e) {
    if (isSandboxRefusal(e)) return "refused";
    if (e instanceof PyUncaught) return "none"; // Python's isfile answers false on a ValueError
    throw e;
  }
}

/** `os.path.isfile(p)`; a path the sandbox refuses is no file (the callers pass paths `realpathOf` or the marker rule already placed inside the root). */
export function isFileOf(fs: FileRoot, p: string, platform: string): boolean {
  return fileProbe(fs, p, platform) === "file";
}

/** The session marker's temp dir lies outside the root `io.fs` can read (a Windows temp dir on another drive): Python would use it, the port cannot look. */
export class MarkerOutsideRoot extends Error {
  /** True when the temp dir name holds a raw non-UTF-8 byte (`io.fs` cannot address it), not when it lies on another drive. */
  readonly rawName: boolean;
  constructor(dir: string, rawName = false) {
    super(`the session marker's directory lies outside the file root: ${dir}`);
    this.rawName = rawName;
  }
}

/**
 * `tempfile.gettempdir()`: found once per run (Python caches it; the probe of a candidate dir writes and removes a file). A candidate the root refuses cannot be
 * probed, and Python might pick it: the run then throws MarkerOutsideRoot (candidates before it are still tried first, in Python's order).
 */
export function memoTempdir(fs: FileRoot, env: Record<string, string>, cwd: string, platform: string): () => string {
  let dir: string | undefined;
  const usable = (d: string): boolean => {
    try {
      if (gatePath(d, platform) === "raw") throw new MarkerOutsideRoot(d, true); // Python would use it, io cannot address it: fail closed
      fs.realpath(d);
    } catch (e) {
      if (e instanceof MarkerOutsideRoot) throw e;
      if (isSandboxRefusal(e)) throw new MarkerOutsideRoot(d);
      return false; // any other failure: the candidate is unusable, like probeDir's own
    }
    return probeDir(fs, d);
  };
  return () => (dir ??= gettempdir(env, cwd, usable, platform));
}

/** `print(text)`: on Windows text mode turns "\n" into "\r\n". */
export const printed = (text: string, platform: string): string => (platform === "win32" ? `${text}\r\n` : `${text}\n`);
