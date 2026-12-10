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

/**
 * The decimal digits of CPython 3.13 (`unicodedata.decimal(ch, None) is not None`, which `int()` and `float()` accept): 680 code points of Unicode 15.1.0, as runs of whole
 * sets of ten, each run starting at a digit zero. NOT `\p{Nd}`: Node's tables are newer (Unicode 17: 770 digits), and CPython 3.13 refuses the 90 later ones.
 * Generated with python3.13 (unidata_version 15.1.0): `runs = merge consecutive c in range(0x110000) with unicodedata.decimal(chr(c), None) is not None`, asserting that every
 * run has a multiple of ten code points and that `decimal(chr(start + i)) == i % 10`. A sweep test (py-digits-sweep.test.ts) repeats the probe against the local Python.
 */
export const DECIMAL_DIGIT_RUNS: readonly (readonly [number, number])[] = [
  [0x30, 0x39], [0x660, 0x669], [0x6f0, 0x6f9], [0x7c0, 0x7c9], [0x966, 0x96f], [0x9e6, 0x9ef], [0xa66, 0xa6f], [0xae6, 0xaef], [0xb66, 0xb6f], [0xbe6, 0xbef],
  [0xc66, 0xc6f], [0xce6, 0xcef], [0xd66, 0xd6f], [0xde6, 0xdef], [0xe50, 0xe59], [0xed0, 0xed9], [0xf20, 0xf29], [0x1040, 0x1049], [0x1090, 0x1099],
  [0x17e0, 0x17e9], [0x1810, 0x1819], [0x1946, 0x194f], [0x19d0, 0x19d9], [0x1a80, 0x1a89], [0x1a90, 0x1a99], [0x1b50, 0x1b59], [0x1bb0, 0x1bb9],
  [0x1c40, 0x1c49], [0x1c50, 0x1c59], [0xa620, 0xa629], [0xa8d0, 0xa8d9], [0xa900, 0xa909], [0xa9d0, 0xa9d9], [0xa9f0, 0xa9f9], [0xaa50, 0xaa59],
  [0xabf0, 0xabf9], [0xff10, 0xff19], [0x104a0, 0x104a9], [0x10d30, 0x10d39], [0x11066, 0x1106f], [0x110f0, 0x110f9], [0x11136, 0x1113f], [0x111d0, 0x111d9],
  [0x112f0, 0x112f9], [0x11450, 0x11459], [0x114d0, 0x114d9], [0x11650, 0x11659], [0x116c0, 0x116c9], [0x11730, 0x11739], [0x118e0, 0x118e9],
  [0x11950, 0x11959], [0x11c50, 0x11c59], [0x11d50, 0x11d59], [0x11da0, 0x11da9], [0x11f50, 0x11f59], [0x16a60, 0x16a69], [0x16ac0, 0x16ac9],
  [0x16b50, 0x16b59], [0x1d7ce, 0x1d7ff], [0x1e140, 0x1e149], [0x1e2f0, 0x1e2f9], [0x1e4f0, 0x1e4f9], [0x1e950, 0x1e959], [0x1fbf0, 0x1fbf9],
];

/** The runs as the inside of a regex character class (for the `u` flag). */
export const DECIMAL_DIGIT_CLASS = DECIMAL_DIGIT_RUNS.map(([a, b]) => `\\u{${a.toString(16)}}-\\u{${b.toString(16)}}`).join("");

const ND = /^\p{Nd}$/u;

/**
 * The decimal value (0-9) of a decimal digit character: from the runs above, and for a newer `Nd` character (the item-id patterns of the ledger port still use `\p{Nd}`)
 * from its position in its run of Node's `Nd` code points (every run is made of aligned sets of ten from zero).
 */
export function digitValue(ch: string): number {
  const cp = ch.codePointAt(0)!;
  for (const [a, b] of DECIMAL_DIGIT_RUNS) if (cp >= a && cp <= b) return (cp - a) % 10;
  let back = 0;
  while (cp - back - 1 >= 0 && ND.test(String.fromCodePoint(cp - back - 1))) back++;
  return back % 10;
}

/**
 * The whitespace `int(str)` strips at both ends, probed over every code point of CPython 3.13 (a sweep test repeats it): `str.strip`'s set without
 * U+001C-U+001F (`int()` tests Unicode White_Space, `str.strip` the Python space test, which adds those four).
 */
export const INT_SPACE_CLASS = "\\t\\n\\v\\f\\r \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const INT_TEXT = new RegExp(`^[${INT_SPACE_CLASS}]*([+-]?)([${DECIMAL_DIGIT_CLASS}]+(?:_[${DECIMAL_DIGIT_CLASS}]+)*)[${INT_SPACE_CLASS}]*$`, "u");

/**
 * `int(s)` for text: surrounding whitespace (the set above), an optional sign, decimal digits of any script with single underscores between digits; null where
 * Python raises ValueError (also over the 4300-digit limit).
 */
export function pyIntParse(s: string): bigint | null {
  const m = INT_TEXT.exec(s);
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
 * CPython 3.13's `Py_C_RECURSION_LIMIT` (include/cpython/pystate.h) for a release build: 10000, but 3000 on Windows and Android, 1000 on Windows ARM64, 800 on
 * s390x. (Debug and sanitizer builds, and wasm, cannot be told apart here.)
 */
export function pyCRecursionLimit(platform: string, arch: string): number {
  if (arch === "s390x") return 800;
  if (platform === "win32") return arch === "arm64" ? 1000 : 3000;
  if (platform === "android") return 3000;
  return 10000;
}

/** A JSON number of the C scanner (sticky: matched at `lastIndex`). */
const NUMBER = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;

/**
 * `json.load` of a text, parsed left to right like CPython's C scanner so that the first problem wins: a syntax error (ValueError: null is the caller's
 * answer, here a thrown SyntaxError), an integer of more than 4300 digits (ValueError), or a container nested too deep (RecursionError, thrown as PyUncaught).
 * The scanner fails when a container is entered with `limit - 2` containers open already (measured on 3.13: 9998 nested containers pass, 9999 fail, with limit
 * 10000). With `exact` (Python's data model): ints are bigint, floats number, objects Map in insertion order (a dict). Accepts `NaN`, `Infinity` and `-Infinity`; strict strings (no control characters); the last of duplicate keys wins; objects have no prototype.
 */
export function pyJsonLoads(text: string, limit: number = pyCRecursionLimit(process.platform, process.arch)): unknown {
  return parseJson(text, limit, false);
}

/** `pyJsonLoads` in its `exact` mode (Python's data model: bigint ints, Map objects); same errors and limit. */
export function pyJsonLoadsExact(text: string, limit: number = pyCRecursionLimit(process.platform, process.arch)): unknown {
  return parseJson(text, limit, true);
}

function parseJson(text: string, limit: number, exact: boolean): unknown {
  const n = text.length;
  let i = 0;
  const bad = (): never => {
    throw new SyntaxError(`invalid JSON at ${i}`);
  };
  const ws = (): void => {
    while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  };
  const str = (): string => {
    // text[i] is the opening quote
    i++;
    let out = "";
    for (;;) {
      if (i >= n) bad();
      const c = text[i]!;
      if (c === '"') {
        i++;
        return out;
      }
      if (c < " ") bad();
      if (c !== "\\") {
        out += c;
        i++;
        continue;
      }
      const e = text[i + 1];
      const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
      if (e !== undefined && Object.hasOwn(simple, e)) {
        out += simple[e];
        i += 2;
      } else if (e === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        out += String.fromCharCode(Number.parseInt(text.slice(i + 2, i + 6), 16));
        i += 6;
      } else bad();
    }
  };
  const scalar = (): unknown => {
    const c = text[i];
    if (c === '"') return str();
    for (const [word, val] of [["null", null], ["true", true], ["false", false], ["NaN", Number.NaN], ["Infinity", Number.POSITIVE_INFINITY], ["-Infinity", Number.NEGATIVE_INFINITY]] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return val;
      }
    }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(text);
    if (!m) return bad();
    if (m[1] === undefined && m[2] === undefined && m[0].replace("-", "").length > INT_MAX_STR_DIGITS) bad();
    i += m[0].length;
    // exact: Python's data model (an int is a bigint, a float a number, so 1 and 1.0 stay apart and a big int keeps its digits)
    return exact && m[1] === undefined && m[2] === undefined ? BigInt(m[0]) : Number(m[0]);
  };
  type Frame = { arr: unknown[] | null; obj: Record<string, unknown> | Map<string, unknown> | null; key: string | null };
  const stack: Frame[] = [];
  const put = (f: Frame, v: unknown): void => {
    if (f.arr) f.arr.push(v);
    else if (f.obj instanceof Map) f.obj.set(f.key!, v);
    else Object.defineProperty(f.obj!, f.key!, { value: v, enumerable: true, writable: true, configurable: true });
  };
  const open = (isArr: boolean): void => {
    if (stack.length >= limit - 2) {
      throw new PyUncaught("RecursionError", `maximum recursion depth exceeded while decoding a JSON ${isArr ? "array" : "object"} from a unicode string`);
    }
    stack.push({ arr: isArr ? [] : null, obj: isArr ? null : exact ? new Map() : Object.create(null), key: null });
    i++;
  };
  let result: unknown;
  // `want`: a value is expected at i; otherwise a `,` or closer
  let want = true;
  ws();
  for (;;) {
    if (want) {
      ws();
      const c = text[i];
      const top = stack[stack.length - 1];
      if (c === "[") {
        open(true);
        ws();
        if (text[i] === "]") {
          i++;
          const done = stack.pop()!;
          if (stack.length === 0) {
            result = done.arr;
            break;
          }
          put(stack[stack.length - 1]!, done.arr);
          want = false;
        }
        continue;
      }
      if (c === "{") {
        open(false);
        ws();
        if (text[i] === "}") {
          i++;
          const done = stack.pop()!;
          if (stack.length === 0) {
            result = done.obj;
            break;
          }
          put(stack[stack.length - 1]!, done.obj);
          want = false;
        } else {
          if (text[i] !== '"') bad();
          stack[stack.length - 1]!.key = str();
          ws();
          if (text[i] !== ":") bad();
          i++;
        }
        continue;
      }
      const v = scalar();
      if (!top) {
        result = v;
        break;
      }
      put(top, v);
      want = false;
      continue;
    }
    // after a value inside a container
    ws();
    const top = stack[stack.length - 1]!;
    const c = text[i];
    if (c === ",") {
      i++;
      if (top.obj) {
        ws();
        if (text[i] !== '"') bad();
        top.key = str();
        ws();
        if (text[i] !== ":") bad();
        i++;
      }
      want = true;
    } else if ((c === "]" && top.arr) || (c === "}" && top.obj)) {
      i++;
      const done = stack.pop()!;
      const val = done.arr ?? done.obj;
      if (stack.length === 0) {
        result = val;
        break;
      }
      put(stack[stack.length - 1]!, val);
    } else bad();
  }
  ws();
  if (i < n) bad();
  return result;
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

/** An OSError as Python prints it: `[Errno N] strerror: 'name'` (`'a' -> 'b'` for two names, no name for a failed write); Windows spells `[WinError N] text`. */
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
  return new PyOSError(names.length === 0 ? `${label} ${text}` : `${label} ${text}: ${names.map(pyRepr).join(" -> ")}`);
}
