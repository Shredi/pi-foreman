// Python's data model for JSON, for the hook ports of the ts move (steps 05 and 06): `json.load` into ints (bigint), floats (number), `None` (null), dicts (Map, in
// insertion order), `json.dumps` / `json.dump` with their defaults (ensure_ascii, ", " and ": "), `str()`, `repr()` and the truthiness of such values. The parser is
// pytext's `pyJsonLoads` in its `exact` mode. Temporary migration code (removed with the Python scripts).
import { PyUncaught, pyJsonLoadsExact, pyRepr } from "./pytext.ts";

export type PyDict = Map<string, unknown>;

export const isPyDict = (v: unknown): v is PyDict => v instanceof Map;

/** The shortest-repr digits and decimal exponent of a finite non-zero float: value = 0.DIGITS * 10^decpt. */
function floatDigits(x: number): { digits: string; decpt: number } {
  const [mant, exp] = Math.abs(x).toExponential().split("e") as [string, string];
  return { digits: mant.replace(".", ""), decpt: Number(exp) + 1 };
}

/** Python's `repr(float)`: shortest digits; exponent form for an exponent below -4 or from 16 up (`1e+16`, `1e-05`), else plain with a `.0` for a whole number. */
export function pyFloatRepr(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (x === Infinity) return "inf";
  if (x === -Infinity) return "-inf";
  const sign = x < 0 || Object.is(x, -0) ? "-" : "";
  if (x === 0) return `${sign}0.0`;
  const { digits, decpt } = floatDigits(x);
  if (decpt <= -4 || decpt > 16) {
    const e = decpt - 1;
    const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    return `${sign}${m}e${e < 0 ? "-" : "+"}${String(Math.abs(e)).padStart(2, "0")}`;
  }
  if (decpt <= 0) return `${sign}0.${"0".repeat(-decpt)}${digits}`;
  if (decpt >= digits.length) return `${sign}${digits}${"0".repeat(decpt - digits.length)}.0`;
  return `${sign}${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
}

/** `repr(value)` of a value `pyJsonLoads(..., exact)` can return. */
export function pyValueRepr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") return pyFloatRepr(v);
  if (typeof v === "string") return pyRepr(v);
  if (Array.isArray(v)) return `[${v.map(pyValueRepr).join(", ")}]`;
  if (isPyDict(v)) return `{${[...v].map(([k, x]) => `${pyRepr(k)}: ${pyValueRepr(x)}`).join(", ")}}`;
  throw new TypeError(`not a JSON value: ${typeof v}`);
}

/** `str(value)`: the text itself for a string, else its repr (floats `nan` / `inf` included). */
export const pyStr = (v: unknown): string => (typeof v === "string" ? v : pyValueRepr(v));

/** `bool(value)`: None, False, 0, 0.0 (and -0.0), "", [] and {} are false; a NaN is true. */
export function pyTruthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false) return false;
  if (typeof v === "bigint") return v !== 0n;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (isPyDict(v)) return v.size > 0;
  return true;
}

/** `json.load` of a text in Python's data model; a syntax error throws a SyntaxError, a nesting too deep a PyUncaught (RecursionError), like `pyJsonLoads`. */
export const pyJsonLoadExact = (text: string, limit?: number): unknown => pyJsonLoadsExact(text, limit);

/** True for the error `pyJsonLoads` throws for a text `json.load` refuses (ValueError: a syntax error, a too long int) or cannot nest (RecursionError). */
export const isJsonFailure = (e: unknown): boolean => e instanceof SyntaxError || e instanceof PyUncaught;

function dumpString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    const code = s.charCodeAt(i);
    if (c === '"') out += '\\"';
    else if (c === "\\") out += "\\\\";
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else if (c === "\t") out += "\\t";
    else if (c === "\b") out += "\\b";
    else if (c === "\f") out += "\\f";
    else if (code >= 0x20 && code <= 0x7e) out += c;
    else out += `\\u${code.toString(16).padStart(4, "0")}`; // ensure_ascii: also DEL, and a non-BMP character as its surrogate pair
  }
  return `${out}"`;
}

/** `json.dumps(value)` with the defaults: ensure_ascii, separators ", " and ": ", allow_nan (`NaN`, `Infinity`), keys in insertion order. Plain objects are dicts too. */
export function pyJsonDumps(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (v === true) return "true";
  if (v === false) return "false";
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") return Number.isNaN(v) ? "NaN" : v === Infinity ? "Infinity" : v === -Infinity ? "-Infinity" : pyFloatRepr(v);
  if (typeof v === "string") return dumpString(v);
  if (Array.isArray(v)) return `[${v.map(pyJsonDumps).join(", ")}]`;
  const entries = isPyDict(v) ? [...v] : Object.entries(v as Record<string, unknown>);
  return `{${entries.map(([k, x]) => `${dumpString(k)}: ${pyJsonDumps(x)}`).join(", ")}}`;
}

/** Nesting of containers CPython 3.13's pure-Python `json.dump` encoder survives under `ledger_bind.main` (measured: 995 open containers pass, the 996th raises RecursionError). */
export const DUMP_MAX_DEPTH = 995;

/**
 * `json.dump(value, f)` as the stream sees it: `json.dump` runs the pure-Python chunked encoder, one generator frame per container, so a value nested deeper than
 * `maxDepth` containers writes everything before the first container that does not fit and then raises RecursionError. `ok` is false then, `text` the partial file.
 */
export function pyJsonDumpStream(v: unknown, maxDepth: number = DUMP_MAX_DEPTH): { text: string; ok: boolean } {
  const out: string[] = [];
  class Overflow extends Error {}
  const walk = (x: unknown, depth: number): void => {
    if (!Array.isArray(x) && !isPyDict(x) && !(x !== null && typeof x === "object")) {
      out.push(pyJsonDumps(x));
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
    const entries = isPyDict(x) ? [...x] : Object.entries(x as Record<string, unknown>);
    if (entries.length === 0) return void out.push("{}");
    out.push("{");
    entries.forEach(([k, e], i) => {
      if (i > 0) out.push(", ");
      out.push(`${pyJsonDumps(k)}: `);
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
