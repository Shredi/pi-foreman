// Seeded random input generator for the parity fuzz kit (scripts/parity_fuzz.mjs). Same seed, same inputs. An input is a token array (`tokens`) joined into
// `text`, so a failing input shrinks by dropping tokens (shrinkList). The alphabet holds the hard cases a ported string function must agree with Python on.
import { mulberry32, shrinkList } from "./_prng.ts";

export type FuzzClass =
  | "quotes" | "nesting" | "empty" | "long" | "crlf" | "loneCr" | "tab" | "combining" | "wide" | "nel" | "lineSep" | "paraSep" | "digits" | "casefold"
  | "shellOps" | "spacePaths" | "backslash" | "drive" | "unc" | "control" | "json";

export const ALPHABET: Record<FuzzClass, string[]> = {
  quotes: ["'", '"', "`", "\u2018", "\u2019", "\u201c", "\u201d", "\u201a", "\u201e", "\u00ab", "\u00bb"],
  nesting: ["$(", ")", "${", "}", "(", "[", "]", "{", "<(", "$((", "))"],
  empty: [""],
  long: ["x".repeat(4096), "\u00e9".repeat(4100), "ab ".repeat(1400), "/a".repeat(2100)],
  crlf: ["\r\n"],
  loneCr: ["\r"],
  tab: ["\t"],
  combining: ["e\u0301", "a\u030a", "\u0301", "n\u0303", "\u200d", "\u200b"],
  wide: ["\u4e2d\u6587", "\u65e5\u672c\u8a9e", "\ud55c", "\ud83d\ude00", "\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67"],
  nel: ["\u0085"],
  lineSep: ["\u2028"],
  paraSep: ["\u2029"],
  digits: ["\u0663", "\u06f5", "\u0967", "\u09e8", "\uff13", "\u00b2", "\u2460"],
  casefold: ["\u00df", "\u0130", "\u0131", "\ufb01", "\u03a3", "\u03c2", "\u1e9e", "\u01c5"],
  shellOps: [";", "|", "||", "&&", "&", ">", ">>", "<", "2>&1", "\n"],
  spacePaths: ["/tmp/my dir/file name", "a b/c d", "~/My Documents/x y.txt", " lead", "trail "],
  backslash: ["\\", "\\\\", "a\\b", "\\n", "\\\""],
  drive: ["C:\\", "c:/", "D:\\Users\\x", "z:rel"],
  unc: ["\\\\server\\share", "\\\\?\\C:\\x", "//server/share", "\\\\.\\pipe\\n"],
  control: ["\u0000", "\u0001", "\u0007", "\u0008", "\u001b", "\u001f", "\u007f"],
  json: ['""', "null", "NaN", "1e309", "-0", "12345678901234567890123", "{}", "[]", "true", "\\ud800", "\\udfff", "\\u0000"],
};

export const FUZZ_CLASSES = Object.keys(ALPHABET) as FuzzClass[];

export interface FuzzInput {
  text: string;
  tokens: string[];
}

export interface GenOptions {
  /** Alphabet classes to draw from (default: all). */
  classes?: readonly FuzzClass[];
  /** Most tokens per input (default 6); a `long` token counts as one. */
  maxTokens?: number;
  /** Keep only accepted text; throw after 1000 consecutive rejected draws. */
  accept?: (text: string) => boolean;
}

/** `n` inputs of 1..maxTokens tokens each, drawn from the chosen classes. Deterministic in (seed, n, options). */
export function genInputs(seed: number, n: number, opts: GenOptions = {}): FuzzInput[] {
  const classes = opts.classes && opts.classes.length > 0 ? opts.classes : FUZZ_CLASSES;
  const maxTokens = Math.max(1, Math.floor(opts.maxTokens ?? 6));
  const rnd = mulberry32(seed * 104729 + 17);
  const out: FuzzInput[] = [];
  let rejected = 0;
  while (out.length < n) {
    const count = 1 + Math.floor(rnd() * maxTokens);
    const tokens: string[] = [];
    for (let k = 0; k < count; k++) {
      const pool = ALPHABET[classes[Math.floor(rnd() * classes.length)]];
      tokens.push(pool[Math.floor(rnd() * pool.length)]);
    }
    const text = tokens.join("");
    if (opts.accept && !opts.accept(text)) {
      if (++rejected >= 1000) throw new Error("genInputs: redraw limit reached (1000 consecutive rejections)");
      continue;
    }
    rejected = 0;
    out.push({ text, tokens });
  }
  return out;
}

/** Drop tokens one at a time while the text stays valid and `fails(text)` still holds. */
export function shrinkInput(input: FuzzInput, fails: (text: string) => boolean, valid?: (text: string) => boolean): FuzzInput {
  const tokens = [...shrinkList(input.tokens, (c) => fails(c.join("")), valid && ((c) => valid(c.join(""))))];
  return { text: tokens.join(""), tokens };
}
