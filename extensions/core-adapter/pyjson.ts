// Python's `json` module for the ports of step 08 and later (CPython 3.13): `json.loads` with its exact `JSONDecodeError` texts, `json.load` of a file as
// `open(path, encoding="utf-8")` reads it, `json.dumps` (default options and `indent=2`), and the Python value semantics a port of a script that handles
// JSON values needs (`==`, `in`, truthiness, `str()`, `repr()`, `%g`). Pure functions; no I/O. Temporary migration code.
//
// VALUE MODEL (what `pyJsonParse` returns and `pyJsonDumps` takes; every helper below works on it):
//   None -> null            True/False -> boolean
//   int  -> bigint          (always, so `1` and `1.0` differ and big ints are exact)
//   float-> number          (always: a JS number in this model is a Python float, even when it holds an integral value; NaN and +-Infinity are floats)
//   str  -> string          list -> array
//   dict -> Map<string, PyValue>   (insertion order as Python's dict keeps it, integer-like keys included; a duplicate key keeps its first position and takes
//                                   the last value, as `dict(pairs)` does)
//
// Exports:
//   types PyValue, PyDict; errors JSONDecodeError (msg, pos, lineno, colno; message is `str(e)`), ValueError
//   pyJsonParse(text, limit?)   `json.loads(text)`; a RecursionError is thrown as `PyUncaught` (pytext.ts)
//   pyJsonReadFile(bytes)       `json.load(open(path, encoding="utf-8"))`: strict UTF-8 (PyUnicodeDecodeError), universal newlines, then pyJsonParse
//   pyJsonDumps(v, {indent?})   `json.dumps(v)` / `json.dumps(v, indent=n)`; ensure_ascii on, NaN allowed
//   pyFloatRepr(x)              `repr(float)` ("1e+16", "1.0", "nan", "inf")
//   guard model (step 06): PyVal (= PyValue), isDict, dict, pyJsonModel(text) (accept/reject by pytext.pyJsonLoads), pyDumps(v), pyFloat(v), pyIntOf(v, parse)
//   pyEq(a, b), pyIn(x, list), pyTruthy(v), pyStr(v), pyValueRepr(v), pyFormatG(x, precision?)
//
// Not matched: a lone surrogate followed by its partner as two separate characters of the input text (a JS string cannot hold them apart); NaN identity is
// modelled as every NaN being the one `json` constant object (so `[nan] == [nan]` and `nan in [nan]` are true, `nan == nan` false, as for loads results);
// `pyJsonDumps` and the repr helpers recurse (a nesting thousands deep ends in a JS RangeError where Python raises RecursionError).
import { DECIMAL_DIGIT_CLASS, INT_SPACE_CLASS, PyUncaught, decodeUtf8Strict, digitValue, pyCRecursionLimit, pyJsonLoads, pyRepr, pyStrInt } from "./pytext.ts";

export type PyDict = Map<string, PyValue>;
export type PyValue = null | boolean | bigint | number | string | PyValue[] | PyDict;

/** `ValueError` (the class name is the Python exception's, for the fuzz bridge). */
export class ValueError extends Error {}

/** `json.JSONDecodeError`: `message` is `str(e)`: `msg: line L column C (char P)` with position counted in code points. */
export class JSONDecodeError extends ValueError {
  readonly msg: string;
  readonly pos: number;
  readonly lineno: number;
  readonly colno: number;
  constructor(msg: string, doc: ArrayLike<number>, pos: number) {
    let lineno = 1;
    let lastNl = -1;
    for (let i = 0; i < pos && i < doc.length; i++) {
      if (doc[i] === 10) {
        lineno++;
        lastNl = i;
      }
    }
    const colno = pos - lastNl;
    super(`${msg}: line ${lineno} column ${colno} (char ${pos})`);
    this.msg = msg;
    this.pos = pos;
    this.lineno = lineno;
    this.colno = colno;
  }
}

const INT_MAX_STR_DIGITS = 4300;
const isDigit = (c: number | undefined): boolean => c !== undefined && c >= 48 && c <= 57;
const isWs = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13;

function hexValue(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  if (c >= 65 && c <= 70) return c - 55;
  return -1;
}

const ESCAPES: Record<number, number> = { 34: 34, 92: 92, 47: 47, 98: 8, 102: 12, 110: 10, 114: 13, 116: 9 };

/** `scanstring_unicode` of CPython's `_json.c` (strict): `end` is the index after the opening quote. */
function scanString(s: Uint32Array, end0: number): [string, number] {
  const len = s.length;
  const begin = end0 - 1;
  const fail = (msg: string, pos: number): never => {
    throw new JSONDecodeError(msg, s, pos);
  };
  let end = end0;
  let out = "";
  for (;;) {
    let next = end;
    let c = 0;
    for (; next < len; next++) {
      c = s[next]!;
      if (c === 34 || c === 92) break;
      if (c <= 0x1f) fail("Invalid control character at", next);
    }
    if (!(c === 34 || c === 92)) fail("Unterminated string starting at", begin);
    if (next > end) out += cpsToString(s, end, next);
    next++;
    if (c === 34) {
      end = next;
      break;
    }
    if (next === len) fail("Unterminated string starting at", begin);
    c = s[next]!;
    if (c !== 117) {
      end = next + 1;
      const e = ESCAPES[c];
      if (e === undefined) fail("Invalid \\escape", end - 2);
      c = e!;
    } else {
      c = 0;
      next++;
      end = next + 4;
      if (end > len) fail("Invalid \\uXXXX escape", next - 1);
      for (; next < end; next++) {
        const h = hexValue(s[next]!);
        if (h < 0) fail("Invalid \\uXXXX escape", end - 5);
        c = (c << 4) | h;
      }
      if (c >= 0xd800 && c <= 0xdbff && end + 6 <= len && s[next++] === 92 && s[next++] === 117) {
        let c2 = 0;
        end += 6;
        for (; next < end; next++) {
          const h = hexValue(s[next]!);
          if (h < 0) fail("Invalid \\uXXXX escape", end - 5);
          c2 = (c2 << 4) | h;
        }
        if (c2 >= 0xdc00 && c2 <= 0xdfff) c = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        else end -= 6;
      }
    }
    out += String.fromCodePoint(c);
  }
  return [out, end];
}

function cpsToString(s: Uint32Array, from: number, to: number): string {
  let out = "";
  for (let i = from; i < to; i += 8192) out += String.fromCodePoint(...s.subarray(i, Math.min(to, i + 8192)));
  return out;
}

/** `json.loads(text)` for a str. `limit` is CPython's C recursion limit (default: this platform's; see `pyCRecursionLimit`). */
export function pyJsonParse(text: string, limit: number = pyCRecursionLimit(process.platform, process.arch), rejectDuplicateKeys = false): PyValue {
  const cps: number[] = [];
  for (const ch of text) cps.push(ch.codePointAt(0)!);
  const s = Uint32Array.from(cps);
  const n = s.length;
  const err = (msg: string, pos: number): never => {
    throw new JSONDecodeError(msg, s, pos);
  };
  if (n > 0 && s[0] === 0xfeff) err("Unexpected UTF-8 BOM (decode using utf-8-sig)", 0);
  let i = 0;
  const ws = (): void => {
    while (i < n && isWs(s[i]!)) i++;
  };
  const word = (at: number, rest: string): boolean => {
    for (let k = 0; k < rest.length; k++) if (s[at + k] !== rest.charCodeAt(k)) return false;
    return true;
  };
  /** `scan_once_unicode` for a non-container: string, constant or number; a miss is "Expecting value" at the start. */
  const scalar = (): PyValue => {
    const start = i;
    if (i >= n) return err("Expecting value", start);
    const c = s[i]!;
    if (c === 34) {
      const [str, next] = scanString(s, i + 1);
      i = next;
      return str;
    }
    if (c === 110 && i + 3 < n && word(i + 1, "ull")) return ((i += 4), null);
    if (c === 116 && i + 3 < n && word(i + 1, "rue")) return ((i += 4), true);
    if (c === 102 && i + 4 < n && word(i + 1, "alse")) return ((i += 5), false);
    if (c === 78 && i + 2 < n && word(i + 1, "aN")) return ((i += 3), Number.NaN);
    if (c === 73 && i + 7 < n && word(i + 1, "nfinity")) return ((i += 8), Number.POSITIVE_INFINITY);
    if (c === 45 && i + 8 < n && word(i + 1, "Infinity")) return ((i += 9), Number.NEGATIVE_INFINITY);
    const endIdx = n - 1;
    let idx = i;
    if (s[idx] === 45) {
      idx++;
      if (idx > endIdx) err("Expecting value", start);
    }
    if (s[idx]! >= 49 && s[idx]! <= 57) {
      idx++;
      while (idx <= endIdx && isDigit(s[idx])) idx++;
    } else if (s[idx] === 48) idx++;
    else err("Expecting value", start);
    let isFloat = false;
    if (idx < endIdx && s[idx] === 46 && isDigit(s[idx + 1])) {
      isFloat = true;
      idx += 2;
      while (idx <= endIdx && isDigit(s[idx])) idx++;
    }
    if (idx < endIdx && (s[idx] === 101 || s[idx] === 69)) {
      const eStart = idx;
      idx++;
      if (idx < endIdx && (s[idx] === 45 || s[idx] === 43)) idx++;
      while (idx <= endIdx && isDigit(s[idx])) idx++;
      if (isDigit(s[idx - 1])) isFloat = true;
      else idx = eStart;
    }
    const numText = cpsToString(s, start, idx);
    i = idx;
    if (isFloat) return Number(numText);
    const digits = numText.length - (numText.startsWith("-") ? 1 : 0);
    if (digits > INT_MAX_STR_DIGITS) {
      throw new ValueError(`Exceeds the limit (${INT_MAX_STR_DIGITS} digits) for integer string conversion: value has ${digits} digits; use sys.set_int_max_str_digits() to increase the limit`);
    }
    return BigInt(numText);
  };

  interface Frame {
    arr: PyValue[] | null;
    map: PyDict | null;
    key: string;
  }
  const stack: Frame[] = [];
  const enter = (isArr: boolean): void => {
    if (stack.length >= limit - 2) {
      throw new PyUncaught("RecursionError", `maximum recursion depth exceeded while decoding a JSON ${isArr ? "array" : "object"} from a unicode string`);
    }
  };
  /** The key and the colon of an object member, at `i`. */
  const member = (f: Frame): void => {
    if (i >= n || s[i] !== 34) err("Expecting property name enclosed in double quotes", i);
    const [key, next] = scanString(s, i + 1);
    if (rejectDuplicateKeys && f.map!.has(key)) throw new ValueError("duplicate key");
    f.key = key;
    i = next;
    ws();
    if (i >= n || s[i] !== 58) err("Expecting ':' delimiter", i);
    i++;
    ws();
  };

  ws();
  let result: PyValue = null;
  top: for (;;) {
    let v: PyValue;
    const c = i < n ? s[i]! : -1;
    if (c === 91) {
      enter(true);
      i++;
      ws();
      if (i < n && s[i] === 93) {
        i++;
        v = [];
      } else {
        stack.push({ arr: [], map: null, key: "" });
        continue;
      }
    } else if (c === 123) {
      enter(false);
      i++;
      ws();
      if (i < n && s[i] === 125) {
        i++;
        v = new Map();
      } else {
        const f: Frame = { arr: null, map: new Map(), key: "" };
        stack.push(f);
        member(f);
        continue;
      }
    } else v = scalar();
    for (;;) {
      const f = stack[stack.length - 1];
      if (!f) {
        result = v;
        break top;
      }
      if (f.arr) f.arr.push(v);
      else f.map!.set(f.key, v);
      ws();
      const close = f.arr ? 93 : 125;
      if (i < n && s[i] === close) {
        i++;
        stack.pop();
        v = f.arr ?? f.map!;
        continue;
      }
      if (i >= n || s[i] !== 44) err("Expecting ',' delimiter", i);
      const comma = i;
      i++;
      ws();
      if (i < n && s[i] === close) err(`Illegal trailing comma before end of ${f.arr ? "array" : "object"}`, comma);
      if (f.map) member(f);
      break;
    }
  }
  ws();
  if (i !== n) err("Extra data", i);
  return result;
}

/** `json.load(open(path, "r", encoding="utf-8"))`: strict UTF-8 (a BOM stays and fails in the parser), `\r\n` and `\r` read as `\n`. */
export function pyJsonReadFile(bytes: Uint8Array, limit?: number): PyValue {
  const text = decodeUtf8Strict(bytes).replace(/\r\n?/g, "\n");
  return pyJsonParse(text, limit);
}

// ---------------------------------------------------------------------------------------------------------------------------------- float text

/** `repr(x)` of a float. */
export function pyFloatRepr(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const sign = x < 0 ? "-" : "";
  const [mant, exp] = Math.abs(x).toExponential().split("e") as [string, string];
  const digits = mant.replace(".", "");
  const e10 = Number(exp);
  const decpt = e10 + 1;
  let body: string;
  if (decpt <= -4 || decpt > 16) {
    body = `${digits[0]}${digits.length > 1 ? `.${digits.slice(1)}` : ""}e${e10 < 0 ? "-" : "+"}${String(Math.abs(e10)).padStart(2, "0")}`;
  } else if (decpt <= 0) body = `0.${"0".repeat(-decpt)}${digits}`;
  else if (decpt >= digits.length) body = `${digits}${"0".repeat(decpt - digits.length)}.0`;
  else body = `${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
  return sign + body;
}

/** `'%g' % x` (`'%.{precision}g'`): an int converts to float (OverflowError past 1.8e308); ties round to even on the exact value (digits are taken at 21 significant digits, enough for a precision up to 16). */
export function pyFormatG(x: bigint | number | boolean, precision = 6): string {
  const f = typeof x === "bigint" ? Number(x) : typeof x === "boolean" ? (x ? 1 : 0) : x;
  if (typeof x === "bigint" && !Number.isFinite(f)) throw new PyUncaught("OverflowError", "int too large to convert to float");
  if (Number.isNaN(f)) return "nan";
  if (!Number.isFinite(f)) return f > 0 ? "inf" : "-inf";
  const p = precision === 0 ? 1 : precision;
  if (f === 0) return Object.is(f, -0) ? "-0" : "0";
  const sign = f < 0 ? "-" : "";
  const [mant, exp] = Math.abs(f).toExponential(20).split("e") as [string, string];
  const all = mant.replace(".", "");
  let X = Number(exp);
  let head = all.slice(0, p);
  const rest = all.slice(p);
  const up = rest[0]! > "5" || (rest[0] === "5" && (/[1-9]/.test(rest.slice(1)) || Number(head[head.length - 1]) % 2 === 1));
  if (up) {
    head = (BigInt(head) + 1n).toString();
    if (head.length > p) {
      X += 1;
      head = head.slice(0, p);
    }
  }
  if (X < -4 || X >= p) {
    const frac = head.slice(1).replace(/0+$/, "");
    return `${sign}${head[0]}${frac ? `.${frac}` : ""}e${X < 0 ? "-" : "+"}${String(Math.abs(X)).padStart(2, "0")}`;
  }
  if (X >= 0) {
    const frac = head.slice(X + 1).replace(/0+$/, "");
    return `${sign}${head.slice(0, X + 1)}${frac ? `.${frac}` : ""}`;
  }
  const frac = `${"0".repeat(-X - 1)}${head}`.replace(/0+$/, "");
  return `${sign}0.${frac}`;
}

// ---------------------------------------------------------------------------------------------------------------------------------- dumps

function encodeString(s: string): string {
  let out = '"';
  for (let k = 0; k < s.length; k++) {
    const c = s.charCodeAt(k);
    if (c === 34) out += '\\"';
    else if (c === 92) out += "\\\\";
    else if (c === 10) out += "\\n";
    else if (c === 13) out += "\\r";
    else if (c === 9) out += "\\t";
    else if (c === 8) out += "\\b";
    else if (c === 12) out += "\\f";
    else if (c < 0x20 || c > 0x7e) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else out += s[k];
  }
  return `${out}"`;
}

/** `json.dumps(v)` (indent undefined or null) or `json.dumps(v, indent=n)`. A JS number is a float; a bigint an int. */
export function pyJsonDumps(v: PyValue, o: { indent?: number | null } = {}): string {
  const indent = o.indent ?? null;
  const unit = indent === null ? "" : " ".repeat(Math.max(0, indent));
  const itemSep = indent === null ? ", " : ",";
  const enc = (x: PyValue, level: number): string => {
    if (x === null) return "null";
    if (x === true) return "true";
    if (x === false) return "false";
    if (typeof x === "bigint") return pyStrInt(x);
    if (typeof x === "number") return Number.isNaN(x) ? "NaN" : x === Number.POSITIVE_INFINITY ? "Infinity" : x === Number.NEGATIVE_INFINITY ? "-Infinity" : pyFloatRepr(x);
    if (typeof x === "string") return encodeString(x);
    const items = Array.isArray(x) ? x.map((e) => enc(e, level + 1)) : [...x].map(([k, e]) => `${encodeString(k)}: ${enc(e, level + 1)}`);
    const [open, close] = Array.isArray(x) ? ["[", "]"] : ["{", "}"];
    if (items.length === 0) return open + close;
    if (indent === null) return open + items.join(itemSep) + close;
    const nl = `\n${unit.repeat(level + 1)}`;
    return `${open}${nl}${items.join(`${itemSep}${nl}`)}\n${unit.repeat(level)}${close}`;
  };
  return enc(v, 0);
}

// ---------------------------------------------------------------------------------------------------------------------------------- Python semantics of values

type Num = bigint | number | boolean;
const isNum = (v: PyValue): v is Num => typeof v === "bigint" || typeof v === "number" || typeof v === "boolean";

function numEq(a: Num, b: Num): boolean {
  const x = typeof a === "boolean" ? (a ? 1n : 0n) : a;
  const y = typeof b === "boolean" ? (b ? 1n : 0n) : b;
  if (typeof x === "bigint" && typeof y === "bigint") return x === y;
  if (typeof x === "number" && typeof y === "number") return x === y;
  const f = (typeof x === "number" ? x : y) as number;
  const i = (typeof x === "bigint" ? x : y) as bigint;
  return Number.isFinite(f) && Number.isInteger(f) && BigInt(f) === i;
}

function eq(a: PyValue, b: PyValue, nested: boolean): boolean {
  if (a === null || b === null) return a === b;
  if (isNum(a) && isNum(b)) return nested && typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b) ? true : numEq(a, b);
  if (typeof a === "string" || typeof b === "string") return a === b;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((e, k) => eq(e, b[k]!, true));
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [k, e] of a) {
      if (!b.has(k) || !eq(e, b.get(k)!, true)) return false;
    }
    return true;
  }
  return false;
}

/** `a == b`: `True == 1 == 1.0`, ints and floats compare exactly, lists and dicts by content (dicts ignore order). */
export const pyEq = (a: PyValue, b: PyValue): boolean => eq(a, b, false);

/** `x in list`: identity or equality per element (so a NaN is found in a list holding one). */
export const pyIn = (x: PyValue, list: readonly PyValue[]): boolean => list.some((e) => eq(x, e, true));

/** `bool(v)`: None, False, 0, 0.0, "", [] and {} are false (NaN is true); an absent value (`dict.get` miss) is false too, as the guards use it. */
export function pyTruthy(v: PyValue | undefined): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === "boolean") return v;
  if (typeof v === "bigint") return v !== 0n;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return v.length > 0;
  return Array.isArray(v) ? v.length > 0 : v.size > 0;
}

/** `repr(v)`. */
export function pyValueRepr(v: PyValue): string {
  if (v === null) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "bigint") return pyStrInt(v);
  if (typeof v === "number") return pyFloatRepr(v);
  if (typeof v === "string") return pyRepr(v);
  if (Array.isArray(v)) return `[${v.map(pyValueRepr).join(", ")}]`;
  return `{${[...v].map(([k, e]) => `${pyRepr(k)}: ${pyValueRepr(e)}`).join(", ")}}`;
}

/** `str(v)`: a str as it is, everything else as its repr. */
export const pyStr = (v: PyValue): string => (typeof v === "string" ? v : pyValueRepr(v));

// ---------------------------------------------------------------------------------------------------------------------------------- step 06 guard model
// The JSON model of the two ledger guards (step 06): the same value model under the name PyVal. Kept apart from pyJsonParse/pyJsonDumps on purpose: the guards
// decide accept/reject by pytext.pyJsonLoads and dump with their own string escaping, bug for bug as their parity tests pin it.
export type PyVal = PyValue;
export const isDict = (v: unknown): v is PyDict => v instanceof Map;

const NUMBER = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;
const SIMPLE: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/**
 * `json.load` of a text into the model. The text is first checked by `pytext.pyJsonLoads` (the same accept/reject decision and the same RecursionError), which
 * throws for anything Python refuses; then the model is built by an explicit-stack parser (no recursion, so a deep document costs no JS stack).
 */
export function pyJsonModel(text: string): PyVal {
  return pyJsonModelLimit(text);
}

/** `pyJsonModel` with the nesting `limit` of another platform (default the running one); for the ports that model a platform's RecursionError. */
export function pyJsonModelLimit(text: string, limit?: number): PyVal {
  pyJsonLoads(text, limit);
  const n = text.length;
  let i = 0;
  const ws = (): void => {
    while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  };
  const str = (): string => {
    i++; // the opening quote
    let out = "";
    for (;;) {
      const c = text[i]!;
      if (c === '"') {
        i++;
        return out;
      }
      if (c !== "\\") {
        out += c;
        i++;
        continue;
      }
      const e = text[i + 1]!;
      if (e === "u") {
        out += String.fromCharCode(Number.parseInt(text.slice(i + 2, i + 6), 16));
        i += 6;
      } else {
        out += SIMPLE[e]!;
        i += 2;
      }
    }
  };
  const scalar = (): PyVal => {
    const c = text[i];
    if (c === '"') return str();
    for (const [word, val] of [["null", null], ["true", true], ["false", false], ["NaN", Number.NaN], ["Infinity", Number.POSITIVE_INFINITY], ["-Infinity", Number.NEGATIVE_INFINITY]] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return val;
      }
    }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(text)!;
    i += m[0].length;
    return m[1] === undefined && m[2] === undefined ? BigInt(m[0]) : Number(m[0]);
  };
  type Frame = { arr: PyVal[] | null; obj: PyDict | null; key: string };
  const stack: Frame[] = [];
  const put = (f: Frame, v: PyVal): void => {
    if (f.arr) f.arr.push(v);
    else f.obj!.set(f.key, v);
  };
  const key = (f: Frame): void => {
    ws();
    f.key = str();
    ws();
    i++; // the colon
  };
  ws();
  for (;;) {
    ws();
    const c = text[i];
    let value: PyVal;
    let have = false;
    if (c === "[" || c === "{") {
      i++;
      ws();
      const isArr = c === "[";
      const f: Frame = { arr: isArr ? [] : null, obj: isArr ? null : new Map(), key: "" };
      if (text[i] === (isArr ? "]" : "}")) {
        i++;
        value = isArr ? f.arr! : f.obj!;
        have = true;
      } else {
        stack.push(f);
        if (!isArr) key(f);
        continue;
      }
    } else {
      value = scalar();
      have = true;
    }
    // a finished value: hand it up, closing every container that ends right after it
    while (have) {
      const top = stack[stack.length - 1];
      if (!top) return value!;
      put(top, value!);
      ws();
      if (text[i] === ",") {
        i++;
        if (top.obj) key(top);
        have = false;
      } else {
        i++; // the closer
        stack.pop();
        value = top.arr ?? top.obj!;
      }
    }
  }
}

/** `json.dumps` default (ensure_ascii, `", "` and `": "`, NaN and Infinity as words). */
export function pyDumps(v: PyVal): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "bigint") return pyStrInt(v);
  if (typeof v === "number") return Number.isNaN(v) ? "NaN" : v === Number.POSITIVE_INFINITY ? "Infinity" : v === Number.NEGATIVE_INFINITY ? "-Infinity" : pyFloatRepr(v);
  if (typeof v === "string") return dumpStr(v);
  if (Array.isArray(v)) return `[${v.map(pyDumps).join(", ")}]`;
  return `{${[...v].map(([k, x]) => `${dumpStr(k)}: ${pyDumps(x)}`).join(", ")}}`;
}

function dumpStr(s: string): string {
  let out = '"';
  for (let k = 0; k < s.length; k++) {
    const c = s[k]!;
    const code = s.charCodeAt(k);
    if (c === '"') out += '\\"';
    else if (c === "\\") out += "\\\\";
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else if (c === "\t") out += "\\t";
    else if (c === "\b") out += "\\b";
    else if (c === "\f") out += "\\f";
    else if (code < 0x20 || code > 0x7e) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += c;
  }
  return `${out}"`;
}

/** True for the error `pyJsonModel` throws for a text `json.load` refuses (ValueError: a syntax error, a too long int) or cannot nest (RecursionError). */
export const isJsonFailure = (e: unknown): boolean => e instanceof SyntaxError || e instanceof PyUncaught;

/** Nesting of containers CPython 3.13's pure-Python `json.dump` encoder survives under `ledger_bind.main` (measured: 995 open containers pass, the 996th raises RecursionError). */
export const DUMP_MAX_DEPTH = 995;

/**
 * `json.dump(value, f)` as the stream sees it: `json.dump` runs the pure-Python chunked encoder, one generator frame per container, so a value nested deeper than
 * `maxDepth` containers writes everything before the first container that does not fit and then raises RecursionError. `ok` is false then, `text` the partial file.
 */
export function pyJsonDumpStream(v: PyVal, maxDepth: number = DUMP_MAX_DEPTH): { text: string; ok: boolean } {
  const out: string[] = [];
  class Overflow extends Error {}
  const walk = (x: PyVal, depth: number): void => {
    if (!Array.isArray(x) && !isDict(x)) {
      out.push(pyDumps(x));
      return;
    }
    if (depth > maxDepth) throw new Overflow();
    if (Array.isArray(x)) {
      if (x.length === 0) return void out.push("[]");
      out.push("[");
      x.forEach((e, i) => {
        if (i > 0) out.push(", ");
        walk(e, depth + 1);
      });
      out.push("]");
      return;
    }
    if (x.size === 0) return void out.push("{}");
    out.push("{");
    [...x].forEach(([k, e], i) => {
      if (i > 0) out.push(", ");
      out.push(`${dumpStr(k)}: `);
      walk(e, depth + 1);
    });
    out.push("}");
  };
  try {
    walk(v, 1);
    return { text: out.join(""), ok: true };
  } catch (e) {
    if (e instanceof Overflow) return { text: out.join(""), ok: false };
    throw e;
  }
}

/** An ordered dict from pairs (the dicts the guards write). */
export const dict = (pairs: [string, PyVal][]): PyDict => new Map(pairs);

const FLOAT_TEXT = new RegExp(
  `^[${INT_SPACE_CLASS}]*([+-]?)(?:(inf|infinity)|(nan)|((?:[${DECIMAL_DIGIT_CLASS}]+(?:_[${DECIMAL_DIGIT_CLASS}]+)*)(?:\\.(?:[${DECIMAL_DIGIT_CLASS}]+(?:_[${DECIMAL_DIGIT_CLASS}]+)*)?)?|\\.[${DECIMAL_DIGIT_CLASS}]+(?:_[${DECIMAL_DIGIT_CLASS}]+)*)(?:[eE]([+-]?[${DECIMAL_DIGIT_CLASS}]+(?:_[${DECIMAL_DIGIT_CLASS}]+)*))?)[${INT_SPACE_CLASS}]*$`,
  "iu",
);

/** `float(value)` of a JSON value: a float, an int (OverflowError beyond the float range), a bool, or text; anything else is a TypeError. Throws like Python. */
export function pyFloat(v: PyVal): number {
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "bigint") {
    const f = Number(v);
    if (!Number.isFinite(f)) throw new Error("OverflowError: int too large to convert to float");
    return f;
  }
  if (typeof v !== "string") throw new Error("TypeError: float() argument must be a string or a real number");
  const m = FLOAT_TEXT.exec(v);
  if (!m) throw new Error("ValueError: could not convert string to float");
  const sign = m[1] === "-" ? -1 : 1;
  if (m[2] !== undefined) return sign * Number.POSITIVE_INFINITY;
  if (m[3] !== undefined) return Number.NaN;
  const dig = (s: string): string => Array.from(s.replace(/_/g, "")).map((c) => (c === "." ? "." : String(digitValue(c)))).join("");
  const body = dig(m[4]!) + (m[5] !== undefined ? `e${m[5].startsWith("-") || m[5].startsWith("+") ? m[5][0] : ""}${dig(m[5].replace(/^[+-]/, ""))}` : "");
  return sign * Number(body);
}

/** `int(value)` of a JSON value as the guards call it (`int(state.get("count") or 0)`): bigint, or null where Python raises TypeError / ValueError (OverflowError throws). */
export function pyIntOf(v: PyVal, parse: (s: string) => bigint | null): bigint | null {
  if (typeof v === "bigint") return v;
  if (typeof v === "boolean") return v ? 1n : 0n;
  if (typeof v === "number") {
    if (Number.isNaN(v)) return null;
    if (!Number.isFinite(v)) throw new Error("OverflowError: cannot convert float infinity to integer");
    return BigInt(Math.trunc(v));
  }
  if (typeof v === "string") return parse(v);
  return null;
}
