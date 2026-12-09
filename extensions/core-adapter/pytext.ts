// Python text semantics the ported ledger module needs (step 02 of the ts move): `str.splitlines`, `str.strip`, `\s`/`\d` sets, `repr(str)`, `int(str)`,
// code-point length, the strict UTF-8 decoder with CPython's error texts, and the `OSError` text. Pure functions; no I/O. Temporary migration code with the ledger port.
import * as os from "node:os";

/** The characters Python's `str.isspace()` and `re` `\s` (str patterns) accept; JavaScript's `\s` differs (it adds U+FEFF, lacks U+001C-U+001F and U+0085). */
export const PY_SPACE_CLASS = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const LEFT = new RegExp(`^[${PY_SPACE_CLASS}]+`);
const RIGHT = new RegExp(`[${PY_SPACE_CLASS}]+$`);

export const pyLstrip = (s: string): string => s.replace(LEFT, "");
export const pyStrip = (s: string): string => s.replace(LEFT, "").replace(RIGHT, "");

/** `len(s)`: code points, not UTF-16 units. */
export const pyLen = (s: string): number => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};

const BREAKS = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/g;

/** `s.splitlines(keepends=True)` (or without). */
export function pySplitlines(s: string, keepends = false): string[] {
  const out: string[] = [];
  let at = 0;
  BREAKS.lastIndex = 0;
  for (let m = BREAKS.exec(s); m; m = BREAKS.exec(s)) {
    out.push(s.slice(at, keepends ? m.index + m[0].length : m.index));
    at = m.index + m[0].length;
  }
  if (at < s.length) out.push(s.slice(at));
  return out;
}

const NOT_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

/** `repr(s)` for a str. */
export function pyRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (ch === quote || ch === "\\") out += `\\${ch}`;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch !== " " && NOT_PRINTABLE.test(ch)) {
      out += cp < 0x100 ? `\\x${cp.toString(16).padStart(2, "0")}` : cp < 0x10000 ? `\\u${cp.toString(16).padStart(4, "0")}` : `\\U${cp.toString(16).padStart(8, "0")}`;
    } else out += ch;
  }
  return out + quote;
}

const ND = /^\p{Nd}$/u;

/** The decimal value (0-9) of a Unicode `Nd` character: every run of `Nd` code points is made of aligned sets of ten from zero. */
export function digitValue(ch: string): number {
  const cp = ch.codePointAt(0)!;
  let back = 0;
  while (cp - back - 1 >= 0 && ND.test(String.fromCodePoint(cp - back - 1))) back++;
  return back % 10;
}

/**
 * `int(s)` for text: surrounding whitespace (Python's set), an optional sign, decimal digits of any script with single underscores between digits; null where
 * Python raises ValueError (also over the 4300-digit limit).
 */
export function pyIntParse(s: string): bigint | null {
  const m = /^([+-]?)(\p{Nd}+(?:_\p{Nd}+)*)$/u.exec(pyStrip(s));
  if (!m) return null;
  const digits = Array.from(m[2]!.replace(/_/g, ""))
    .map((c) => String(digitValue(c)))
    .join("");
  if (digits.length > INT_MAX_STR_DIGITS) return null;
  const v = BigInt(digits);
  return m[1] === "-" ? -v : v;
}

/** `str(n)` of a big int: CPython refuses more than 4300 digits (ValueError, which no handler of ledger.py catches). */
export function pyStrInt(n: bigint): string {
  const s = n.toString();
  if (s.replace("-", "").length > INT_MAX_STR_DIGITS) {
    throw new PyUncaught("ValueError", `Exceeds the limit (${INT_MAX_STR_DIGITS} digits) for integer string conversion; use sys.set_int_max_str_digits() to increase the limit`);
  }
  return s;
}

/**
 * `json.load` of a text: JSON.parse, with Python's differences made equal. Python accepts `NaN`, `Infinity` and `-Infinity` (JSON.parse does not) and refuses an
 * integer (no fraction, no exponent) of more than 4300 digits with ValueError (JSON.parse takes it). Everything else (duplicate keys: the last wins; big
 * floats; control characters; BOM) already agrees. Throws where Python raises ValueError; a valid document nested 9999 containers deep (CPython 3.13's C
 * recursion limit, measured) is Python's uncaught RecursionError (PyUncaught). Known edge: a syntax error after the 9999th level is reported as the crash.
 */
export function pyJsonLoads(text: string): unknown {
  const fixed = text.replace(/"(?:[^"\\]|\\[\s\S])*"|(?<!-)-?Infinity|(?<!-)NaN|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?/g, (tok) => {
    if (tok.startsWith('"')) return tok;
    if (/^-?(?:Infinity|NaN)$/.test(tok)) return "null";
    if (/^-?\d+$/.test(tok) && tok.replace("-", "").length > INT_MAX_STR_DIGITS) throw new SyntaxError("Exceeds the limit for integer string conversion");
    return tok;
  });
  const doc: unknown = JSON.parse(fixed);
  let depth = 0;
  for (let i = 0; i < fixed.length; i++) {
    const c = fixed[i]!;
    if (c === '"') {
      i++;
      while (fixed[i] !== '"') i += fixed[i] === "\\" ? 2 : 1;
    } else if (c === "[" || c === "{") {
      if (++depth >= 9999) throw new PyUncaught("RecursionError", `maximum recursion depth exceeded while decoding a JSON ${c === "[" ? "array" : "object"} from a unicode string`);
    } else if (c === "]" || c === "}") depth--;
  }
  return doc;
}

/** A Python exception that no handler of the program catches: the program ends with exit 1 and the last traceback line. */
export class PyUncaught extends Error {
  readonly type: string;
  constructor(type: string, message: string) {
    super(message);
    this.type = type;
  }
}

const INT_MAX_STR_DIGITS = 4300;

/** `int(s)` for a string of decimal digits of any script (what `\d+` matched); the 4300-digit limit of CPython raises ValueError. */
export function pyIntOfDigits(s: string): bigint {
  const digits = Array.from(s).map((c) => String(digitValue(c))).join("");
  if (digits.length > INT_MAX_STR_DIGITS) {
    throw new PyUncaught(
      "ValueError",
      `Exceeds the limit (${INT_MAX_STR_DIGITS} digits) for integer string conversion: value has ${digits.length} digits; use sys.set_int_max_str_digits() to increase the limit`,
    );
  }
  return BigInt(digits);
}

/** `UnicodeDecodeError` text of CPython's utf-8 decoder: the message is `str(error)`. */
export class PyUnicodeDecodeError extends Error {}

const isCont = (b: number | undefined): boolean => b !== undefined && (b & 0xc0) === 0x80;

/** Strict UTF-8 decode like `bytes.decode("utf-8")` (a BOM stays); throws `PyUnicodeDecodeError` with CPython's message for the first bad sequence. */
export function decodeUtf8Strict(buf: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    // fall through to find the first error the way CPython reports it
  }
  const n = buf.length;
  let i = 0;
  const fail = (start: number, end: number, why: string): never => {
    const where = end - start === 1 ? `byte 0x${buf[start]!.toString(16).padStart(2, "0")} in position ${start}` : `bytes in position ${start}-${end - 1}`;
    throw new PyUnicodeDecodeError(`'utf-8' codec can't decode ${where}: ${why}`);
  };
  while (i < n) {
    const c = buf[i]!;
    if (c < 0x80) {
      i++;
    } else if (c < 0xc2 || c > 0xf4) {
      fail(i, i + 1, "invalid start byte");
    } else if (c < 0xe0) {
      if (n - i < 2) fail(i, n, "unexpected end of data");
      if (!isCont(buf[i + 1])) fail(i, i + 1, "invalid continuation byte");
      i += 2;
    } else if (c < 0xf0) {
      if (n - i < 2) fail(i, n, "unexpected end of data");
      const c2 = buf[i + 1]!;
      if (!isCont(c2) || (c2 < 0xa0 ? c === 0xe0 : c === 0xed)) fail(i, i + 1, "invalid continuation byte");
      if (n - i < 3) fail(i, n, "unexpected end of data");
      if (!isCont(buf[i + 2])) fail(i, i + 2, "invalid continuation byte");
      i += 3;
    } else {
      if (n - i < 2) fail(i, n, "unexpected end of data");
      const c2 = buf[i + 1]!;
      if (!isCont(c2) || (c2 < 0x90 ? c === 0xf0 : c === 0xf4)) fail(i, i + 1, "invalid continuation byte");
      if (n - i < 3) fail(i, n, "unexpected end of data");
      if (!isCont(buf[i + 2])) fail(i, i + 2, "invalid continuation byte");
      if (n - i < 4) fail(i, n, "unexpected end of data");
      if (!isCont(buf[i + 3])) fail(i, i + 3, "invalid continuation byte");
      i += 4;
    }
  }
  throw new PyUnicodeDecodeError("'utf-8' codec: invalid data");
}

/** An OSError as Python prints it: `[Errno N] strerror: 'name'` (`'a' -> 'b'` for two names); Windows spells `[WinError N] text`. */
export class PyOSError extends Error {}

const POSIX_TEXT: Record<string, string> = {
  EPERM: "Operation not permitted",
  ENOENT: "No such file or directory",
  EIO: "Input/output error",
  EACCES: "Permission denied",
  EBUSY: "Device or resource busy",
  EEXIST: "File exists",
  EXDEV: "Invalid cross-device link",
  ENOTDIR: "Not a directory",
  EISDIR: "Is a directory",
  EINVAL: "Invalid argument",
  ENOSPC: "No space left on device",
  EROFS: "Read-only file system",
  ENAMETOOLONG: "File name too long",
  ENOTEMPTY: "Directory not empty",
  ELOOP: "Too many levels of symbolic links",
};
const WIN_TEXT: Record<string, [number, string]> = {
  ENOENT: [2, "The system cannot find the file specified"],
  EPERM: [5, "Access is denied"],
  EACCES: [5, "Access is denied"],
  EBUSY: [32, "The process cannot access the file because it is being used by another process"],
  EEXIST: [183, "Cannot create a file when that file already exists"],
  ENOTDIR: [267, "The directory name is invalid"],
};

/** The OSError Python would raise for a Node file-system error on `names` (the paths as the program passed them); other errors pass through unchanged. */
export function pyOSError(e: unknown, names: string[], platform: string = process.platform): unknown {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code !== "string") return e;
  const win = platform === "win32" ? WIN_TEXT[code] : undefined;
  const posix = POSIX_TEXT[code];
  const errno = (os.constants.errno as Record<string, number>)[code];
  let label: string;
  let text: string;
  if (win) {
    label = `[WinError ${win[0]}]`;
    text = win[1];
  } else if (posix && errno !== undefined) {
    label = `[Errno ${errno}]`;
    text = posix;
  } else return e;
  return new PyOSError(`${label} ${text}: ${names.map(pyRepr).join(" -> ")}`);
}
