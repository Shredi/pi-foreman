// The JSON values of the two ledger guards (step 06 of the ts move), as Python holds them: a lossless model for what `json.load` returns and `json.dumps` writes.
// A JS object cannot stand for a Python dict (integer-like keys reorder) and a JS number cannot tell `1` from `1.0`, and the guards write the marker and the
// sidecars back, so the model is: null, boolean, bigint (int), number (float), string, array (list), Map (dict, insertion order). Pure functions; no I/O.
// Temporary migration code (removed with the Python scripts).
import { DECIMAL_DIGIT_CLASS, digitValue, pyJsonLoads, pyRepr, pyStrInt, INT_SPACE_CLASS, PyUncaught } from "./pytext.ts";

export type PyVal = null | boolean | bigint | number | string | PyVal[] | PyDict;
export type PyDict = Map<string, PyVal>;

export const isDict = (v: unknown): v is PyDict => v instanceof Map;

/** Python truthiness of a JSON value. */
export function pyTruthy(v: PyVal | undefined): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === "boolean") return v;
  if (typeof v === "bigint") return v !== 0n;
  if (typeof v === "number") return v !== 0; // nan is truthy: nan !== 0
  if (typeof v === "string") return v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return v.size > 0;
}

/** `repr(float)`: shortest round-trip digits, fixed notation for exponents -4..15, else `d.ddde+XX`. */
export function pyFloatRepr(n: number): string {
  if (Number.isNaN(n)) return "nan";
  if (n === Number.POSITIVE_INFINITY) return "inf";
  if (n === Number.NEGATIVE_INFINITY) return "-inf";
  if (n === 0) return Object.is(n, -0) ? "-0.0" : "0.0";
  const sign = n < 0 ? "-" : "";
  const [mant, expText] = Math.abs(n).toExponential().split("e") as [string, string];
  const exp = Number(expText);
  const digits = mant.replace(".", "");
  if (exp >= -4 && exp < 16) {
    if (exp >= 0) {
      const intPart = digits.slice(0, exp + 1).padEnd(exp + 1, "0");
      const frac = digits.slice(exp + 1);
      return `${sign}${intPart}.${frac || "0"}`;
    }
    return `${sign}0.${"0".repeat(-exp - 1)}${digits}`;
  }
  const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
  const e = Math.abs(exp).toString().padStart(2, "0");
  return `${sign}${m}e${exp < 0 ? "-" : "+"}${e}`;
}

/** `str(value)` of a JSON value (containers by `repr`). */
export function pyStr(v: PyVal): string {
  return typeof v === "string" ? v : pyReprVal(v);
}

function pyReprVal(v: PyVal): string {
  if (v === null) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "bigint") return pyStrInt(v);
  if (typeof v === "number") return pyFloatRepr(v);
  if (typeof v === "string") return pyRepr(v);
  if (Array.isArray(v)) return `[${v.map(pyReprVal).join(", ")}]`;
  return `{${[...v].map(([k, x]) => `${pyRepr(k)}: ${pyReprVal(x)}`).join(", ")}}`;
}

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
