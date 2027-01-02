// The shell lexer: a shell line split into pipelines, units and words, the command variants of a unit, and the
// script a shell unit carries. floors.ts splits a line of the powershell tool into the units its `bash.deny` patterns are matched against (psUnitTexts).

import { baseName } from "./patternargs.ts";
import { memoLookup } from "./pathnorm.ts";
import { psCommentEnd, psCommentReadings, psCommentStart, psDoubleQuote, psSingleQuote, psTypographicDash, psWhiteSpace } from "./pschars.ts";

export interface Parsed {
  pipelines: string[][][];
  /** The operator that ended each pipeline: `&&`, `||`, `&`, `.`, `;` (also newline), `(`/`)`, `` ` ``, `{`/`}`, or `end`. */
  seps: string[];
  subs: string[];
  /** The legacy PowerShell reading may differ from the PowerShell character rules. */
  differs?: true;
}

/** The shared PowerShell reading budget ran out. Callers format this reason for their own refusal. */
export class PsNestingError extends Error {
  constructor() {
    super("the sub-expressions of this PowerShell line are nested too deeply to read. Write the inner commands as separate statements");
  }
}

/** Base character budget for distinct nested texts, before the allowance for the input length. */
const NESTED_CHARS = 1 << 20;
/** Base work budget for scans, visits, comparisons and walking the results. */
const NESTED_WORK = 1 << 24;

export interface PsBudget { chars: number; work: number }

/** One budget for all PowerShell lines of a gate call; outside a gate call each line has its own. */
function psBudget(line: string): PsBudget {
  return memoLookup("ps-budget", (): PsBudget => {
    const input = memoLookup<unknown>("ps-input", () => line);
    const length = typeof input === "string" ? input.length : JSON.stringify(input)?.length ?? 0;
    return { chars: NESTED_CHARS + 8 * length, work: NESTED_WORK + 64 * length };
  });
}

/** The budget of this gate call grows with its whole input, not with the first line read. */
export const psInput = (input: unknown): void => void memoLookup("ps-input", () => input);

function spend(budget: PsBudget, kind: keyof PsBudget, n: number): void {
  if ((budget[kind] -= n) < 0) throw new PsNestingError();
}

type Reading = "powershell" | "exact" | "posix" | "spaced" | "glued";

/** A line's reader parses each distinct text once per reading and charges the shared budget. */
export function psReader(line: string, budget = psBudget(line)): (src: string, as?: Reading) => PsSource {
  const read = { powershell: new Map<string, PsSource>(), exact: new Map<string, PsSource>(), posix: new Map<string, PsSource>(), spaced: new Map<string, PsSource>(), glued: new Map<string, PsSource>() };
  // a scan step costs about an eighth of a character put out
  const charge = (chars: number): void => spend(budget, "work", Math.floor(chars / 8));
  return (src, as = "powershell") => {
    let source = read[as].get(src);
    if (!source) {
      // the exact reading repeats a text already counted, and the comment readings have their own limit (psUncommentedLimit)
      if (as === "powershell" || as === "posix") spend(budget, "chars", src.length);
      read[as].set(src, source = as === "posix" ? { src, parsed: parseShell(src, as, false, undefined, charge) } : psSource(src, as !== "powershell", as === "spaced" || as === "glued" ? as : undefined, charge));
      spend(budget, "work", Math.floor(source.parsed.subs.reduce((n, x) => n + x.length, 0) / 64));
    }
    return source;
  };
}

export type PsSource = { src: string; parsed: Parsed; added?: true; uncommented?: true; over?: true };
/** Text budget for each comment-aware reading of a line. */
export const psUncommentedLimit = (line: string): number => 65536 + MAX_DEPTH * line.length;

const singleQuote = (c?: string): boolean => c === "'";
const doubleQuote = (c?: string): boolean => c === '"';
const lineEnd = (c?: string): boolean => c === "\r" || c === "\n";

/** Find the end of a PowerShell string while skipping doubled delimiters and expandable-string escapes. */
function psQuoteEnd(src: string, open: number, single: boolean): number {
  const closes = single ? psSingleQuote : psDoubleQuote;
  let i = open + 1;
  for (; i < src.length; i++) {
    if (closes(src[i])) {
      if (!closes(src[i + 1])) break;
      i++;
    } else if (!single && src[i] === "`") i++;
  }
  return i;
}

/** `ends` keeps the end of every parenthesis a scan passed outside a string: a later scan that meets one there jumps to its end. */
function matchParen(src: string, open: number, exact: boolean, ends: Map<number, number>, comments?: "spaced" | "glued", charge?: (chars: number) => void): number {
  const stack: number[] = [];
  let jumped = 0;
  const unclosed = (): number => {
    for (const p of stack) ends.set(p, src.length);
    charge?.(src.length - open - jumped);
    return src.length;
  };
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (comments && psCommentStart(src, i, comments === "glued")) i = psCommentEnd(src, i) - 1;
    else if (c === (exact ? "`" : "\\")) i++;
    else if (exact && (psSingleQuote(c) || psDoubleQuote(c))) i = psQuoteEnd(src, i, psSingleQuote(c));
    else if (c === "'") {
      const j = src.indexOf("'", i + 1);
      if (j < 0) return unclosed();
      i = j;
    } else if (c === '"') {
      i++;
      while (i < src.length && src[i] !== '"') i += src[i] === "\\" ? 2 : 1;
    } else if (c === "(") {
      const end = ends.get(i);
      if (end === undefined) stack.push(i);
      else if (end === src.length) {
        jumped += end - i;
        return unclosed();
      } else if (stack.length === 0) return end;
      else {
        jumped += end - i;
        i = end;
      }
    } else if (c === ")") {
      ends.set(stack.pop()!, i);
      if (stack.length === 0) {
        charge?.(i - open - jumped);
        return i;
      }
    }
  }
  return unclosed();
}

/** Inner text of `$( )` and backtick substitutions, also inside double quotes (never inside single quotes). */
function substitutions(src: string, shell: "posix" | "powershell", exact: boolean, comments?: "spaced" | "glued", charge?: (chars: number) => void): string[] {
  const out: string[] = [];
  const ends = new Map<number, number>();
  const single = exact ? psSingleQuote : singleQuote;
  const double = exact ? psDoubleQuote : doubleQuote;
  let inDq = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (comments && !inDq && psCommentStart(src, i, comments === "glued")) i = psCommentEnd(src, i) - 1;
    else if (c === "\\" && shell === "posix") i++;
    else if (c === "`" && shell === "powershell") i++;
    else if (double(c)) {
      if (exact && inDq && double(src[i + 1])) i++;
      else inDq = !inDq;
    } else if (single(c) && !inDq) {
      if (exact) i = psQuoteEnd(src, i, true);
      else {
        const j = src.indexOf("'", i + 1);
        if (j < 0) break;
        i = j;
      }
    } else if (c === "$" && src[i + 1] === "(") {
      const end = matchParen(src, i + 1, exact, ends, comments, charge);
      out.push(src.slice(i + 2, end));
      if (comments) i = end;
    } else if (c === "`" && shell === "posix") {
      const j = src.indexOf("`", i + 1);
      const end = j < 0 ? src.length : j;
      out.push(src.slice(i + 1, end));
      i = end;
    }
  }
  return out;
}

const ANSI: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };

/** Body of `$'...'` from `start` (after the quote) -> [decoded text, index of the closing quote]. */
function ansiC(src: string, start: number): [string, number] {
  let out = "";
  let j = start;
  while (j < src.length) {
    const c = src[j];
    if (c === "'") return [out, j];
    if (c === "\\" && j + 1 < src.length) {
      const e = src[j + 1];
      let m: RegExpExecArray | null;
      if (e in ANSI) {
        out += ANSI[e];
        j += 2;
      } else if ((e === "x" || e === "u" || e === "U") && (m = new RegExp(`^[0-9A-Fa-f]{1,${e === "x" ? 2 : e === "u" ? 4 : 8}}`).exec(src.slice(j + 2)))) {
        const cp = parseInt(m[0], 16);
        out += cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
        j += 2 + m[0].length;
      } else if ((m = /^[0-7]{1,3}/.exec(src.slice(j + 1)))) {
        out += String.fromCharCode(parseInt(m[0], 8) & 0xff);
        j += 1 + m[0].length;
      } else if (e === "c" && j + 2 < src.length) {
        out += String.fromCharCode(src.charCodeAt(j + 2) & 0x1f);
        j += 3;
      } else {
        out += "\\" + e;
        j += 2;
      }
      continue;
    }
    out += c;
    j++;
  }
  return [out, src.length];
}

/** Word indices of a parsed unit that are redirect targets (`> f`, `2>> f`, `< f`). */
export const REDIRECTS = new WeakMap<string[], Set<number>>();
/** The subset of REDIRECTS written to (`>`, `>>`, `&>`, `>|`, `>&`), not read from. */
export const WRITE_REDIRECTS = new WeakMap<string[], Set<number>>();
/** Word indices of a parsed unit with a `$` or backtick outside single quotes (the shell may expand it, `${N:=v}` binds N). */
export const LIVE_WORDS = new WeakMap<string[], Set<number>>();
/** Source offsets [start, end) of each word of a parsed unit, in the string given to parseShell. */
export const WORD_SPANS = new WeakMap<string[], Array<[number, number]>>();

/** True when a unit parsed by `parseShell` has a redirect (the operators are dropped from its words). */
export function unitHasRedirect(unit: string[]): boolean {
  return REDIRECTS.has(unit);
}

/**
 * pipelines -> units -> words (quotes removed). PowerShell defaults to the legacy reading; exact adds the native character rules.
 * The comment readings use exact and skip comments. They list only the outermost substitutions, whose own readings find the inner ones.
 */
export function parseShell(src: string, shell: "posix" | "powershell" = "posix", exact = false, comments?: "spaced" | "glued", charge?: (chars: number) => void): Parsed {
  const posix = shell === "posix";
  exact &&= !posix;
  let differs = false;
  if (!posix && !exact) for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if ((c > "\x7f" && (psSingleQuote(c) || psDoubleQuote(c) || psWhiteSpace(c))) || c === "\v" || c === "\f" || (c === "\r" && src[i + 1] !== "\n")) {
      differs = true;
      break;
    }
  }
  const single = exact ? psSingleQuote : singleQuote;
  const double = exact ? psDoubleQuote : doubleQuote;
  const pipelines: string[][][] = [];
  const seps: string[] = [];
  let units: string[][] = [];
  let words: string[] = [];
  let cur: string | null = null;
  let redir = new Set<number>();
  let wredir = new Set<number>();
  let redirNext = false;
  let writeNext = false;
  let pos = 0;
  let wordStart = 0;
  let wordLive = false;
  let spans: Array<[number, number]> = [];
  let live = new Set<number>();
  const flush = (): void => {
    if (cur !== null) {
      if (redirNext) {
        redir.add(words.length);
        if (writeNext) wredir.add(words.length);
      }
      redirNext = false;
      writeNext = false;
      spans.push([wordStart, pos]);
      if (wordLive) live.add(words.length);
      words.push(cur);
    }
    cur = null;
    wordLive = false;
  };
  const endUnit = (): void => {
    flush();
    if (words.length) {
      units.push(words);
      if (redir.size) REDIRECTS.set(words, redir);
      if (wredir.size) WRITE_REDIRECTS.set(words, wredir);
      LIVE_WORDS.set(words, live);
      WORD_SPANS.set(words, spans);
    }
    words = [];
    spans = [];
    live = new Set();
    redir = new Set();
    wredir = new Set();
    redirNext = false;
    writeNext = false;
  };
  const endPipe = (sep: string): void => {
    endUnit();
    if (units.length) {
      pipelines.push(units);
      seps.push(sep);
    }
    units = [];
  };
  const add = (s: string): void => {
    cur = (cur ?? "") + s;
  };
  let pipeOpen = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const next = src[i + 1];
    const space = exact ? psWhiteSpace(c) : c === " " || c === "\t";
    const comment = c === "#" && cur === null && (i === 0 || (exact
      ? psWhiteSpace(src[i - 1]) || lineEnd(src[i - 1]) || /[;&|()]/.test(src[i - 1])
      : /\s|[;&|()]/.test(src[i - 1])));
    pos = i;
    if (comments && psCommentStart(src, i, comments === "glued", cur !== null)) {
      flush();
      i = psCommentEnd(src, i) - 1;
      continue;
    }
    if (cur === null) wordStart = i;
    if (!space && !lineEnd(c) && c !== "|" && !(exact && comment)) pipeOpen = false;
    if (c === (posix ? "\\" : "`")) {
      if (next === "\n") i++;
      else if (exact && next === "\r" && src[i + 2] === "\n") i += 2;
      else if (!posix && (cur === null || cur.endsWith("=")) && (exact ? psWhiteSpace(next) || next === "\r" : next === " " || next === "\t")) {
        if (exact) {
          flush();
          i++;
        } else {
          differs = true;
          add(src[++i]);
        }
      } else if (i + 1 < src.length) add(src[++i]);
    } else if (!posix && c === "\\") add(c);
    else if (posix && c === "$" && src[i + 1] === "'") {
      const [text, end] = ansiC(src, i + 2);
      add(text);
      i = end;
    } else if (posix && c === "$" && src[i + 1] === '"') {
      // $"..." (locale translation): the double-quoted string follows
    } else if (!exact && c === "'") {
      const j = src.indexOf("'", i + 1);
      if (!posix && j >= 0 && single(src[j + 1])) differs = true;
      const end = j < 0 ? src.length : j;
      add(src.slice(i + 1, end));
      i = end;
    } else if ((exact && single(c)) || double(c)) {
      const closes = single(c) ? single : double;
      const expandable = closes === double;
      let j = i + 1;
      let s = "";
      while (j < src.length) {
        if (closes(src[j])) {
          if (!closes(src[j + 1])) break;
          if (!exact) {
            if (!posix) differs = true;
            break;
          }
          j++;
        } else if (expandable) {
          if (src[j] === (posix ? "\\" : "`") && j + 1 < src.length && (posix ? '"\\$`\n'.includes(src[j + 1]) : true)) j++;
          else if (src[j] === "$" || (posix && src[j] === "`")) wordLive = true;
        }
        s += src[j++];
      }
      add(s);
      i = j;
      cur = cur ?? "";
    } else if (space || (c === "\r" && (!exact || next === "\n"))) flush();
    else if (lineEnd(c) && pipeOpen && cur === null && words.length === 0) continue; // a line end after a pipe continues the pipeline
    else if (lineEnd(c) || c === ";") endPipe(";");
    else if (!posix && c === "." && (cur === null || cur.endsWith("=")) && (next === "$" || singleQuote(next) || doubleQuote(next) ||
      (psWhiteSpace(next) && (cur !== null || words.length === 0 || words.at(-1)?.endsWith("="))))) {
      if (exact) endPipe(".");
      else {
        differs = true;
        add(c);
      }
    } else if (c === "&" && src[i + 1] === ">" && posix) {
      // `&>file` / `&>>file`: both streams to a file
      flush();
      redirNext = true;
      writeNext = true;
      i++;
      while (src[i + 1] === ">") i++;
    } else if (c === "&") {
      const and = src[i + 1] === "&";
      if (and) i++;
      endPipe(and ? "&&" : "&");
    } else if (c === "|") {
      if (src[i + 1] === "|") {
        i++;
        endPipe("||");
      } else {
        if (src[i + 1] === "&") i++;
        endUnit();
        pipeOpen = true;
      }
    } else if (c === "(" || c === ")" || (posix && c === "`") || (!posix && (c === "{" || c === "}"))) endPipe(c);
    else if (c === "<" || c === ">") {
      if (cur !== null && /^\d+$/.test(cur)) cur = null; // 2>file: the fd number is not a word
      flush();
      redirNext = true;
      writeNext = c === ">";
      while (src[i + 1] === c) i++;
      // `>&2`, `<&-`, `<&3`: an fd dup or close, its operand is no word of the command and `&` is no background operator
      if ((c === ">" || (posix && c === "<")) && src[i + 1] === "&") i++;
      else if (c === ">" && posix && src[i + 1] === "|") i++;
    } else if (comment) {
      while (i < src.length && !(src[i] === "\n" || (exact && src[i] === "\r"))) i++;
      i--;
    } else {
      if (c === "$") wordLive = true;
      add(c);
    }
  }
  pos = src.length;
  endPipe("end");
  return { pipelines, seps, subs: substitutions(src, shell, exact, comments, charge), ...(differs ? { differs: true } : {}) };
}

export const WRAPPERS = new Set(["sudo", "doas", "env", "command", "builtin", "exec", "nohup", "time", "nice", "ionice", "timeout", "stdbuf", "setsid", "xargs", "watch", "chroot"]);
export const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "ash"]);

export const MAX_DEPTH = 4;

/** Reserved words that precede a command (`do cat x`, `then grep y`, `! find`). */
export const LEAD_KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "}"]);

/** The unit as written, then with env assignments / wrapper commands / the path prefix stripped; `env` lists the stripped assignments. */
export function variants(words: string[]): { texts: string[]; core: string[]; env: string[] } {
  let w = words.slice();
  const texts: string[] = [];
  const env: string[] = [];
  for (let n = 0; n < 8 && w.length; n++) {
    texts.push(w.join(" "));
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) {
      env.push(w[0]);
      w = w.slice(1);
      continue;
    }
    const base = baseName(w[0]);
    if (base !== w[0]) {
      w = [base, ...w.slice(1)];
      texts.push(w.join(" "));
    }
    if (!WRAPPERS.has(base)) break;
    let k = 1;
    while (k < w.length && (w[k].startsWith("-") || /^\d+(\.\d+)?[smhd]?$/.test(w[k]))) k++;
    w = w.slice(k);
  }
  return { texts, core: w, env };
}

/** The script a shell-ish unit carries in an argument (`bash -c '...'`, `eval ...`, `pwsh -c ...`). */
export function innerScript(core: string[]): { script: string; shell: "posix" | "powershell" } | null {
  if (!core.length) return null;
  const cmd = baseName(core[0]);
  if (SHELLS.has(cmd)) {
    const i = core.findIndex((x, k) => k > 0 && /^-[A-Za-z]+$/.test(x) && x.includes("c"));
    return i > 0 && core[i + 1] !== undefined ? { script: core[i + 1], shell: "posix" } : null;
  }
  if (cmd === "eval") return core.length > 1 ? { script: core.slice(1).join(" "), shell: "posix" } : null;
  if (cmd === "pwsh" || cmd === "powershell") {
    const i = core.findIndex((x, k) => k > 0 && /^-(c|command)$/i.test(x));
    return i > 0 && core[i + 1] !== undefined ? { script: core.slice(i + 1).join(" "), shell: "powershell" } : null;
  }
  if (cmd === "cmd") {
    const i = core.findIndex((x, k) => k > 0 && /^\/[ck]$/i.test(x));
    return i > 0 ? { script: core.slice(i + 1).join(" "), shell: "powershell" } : null;
  }
  return null;
}

/**
 * A PowerShell line with an en dash, em dash or horizontal bar (U+2013..U+2015) at the start of a word read as the `-` PowerShell takes
 * it for (`Remove-Item \u2013Recurse`, `Set-Item \u2013Path $p`), so parameter, rule and path checks see the parameter.
 */
export function psDashes(s: string, exact = true): string {
  let out = "";
  let runStart = 0;
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "-") continue;
    if (!psTypographicDash(s[i])) runStart = i + 1;
    else if (runStart === 0 || /[\s;|({}=,&!]/.test(s[runStart - 1]) || (exact && psWhiteSpace(s[runStart - 1]))) {
      out += s.slice(from, i) + "-";
      from = i + 1;
    }
  }
  return from ? out + s.slice(from) : s;
}

/** `${env:USERPROFILE}` as `$env:USERPROFILE`: the braces would split the word in the PowerShell parse (same variable). */
export const psProfile = (s: string): string => s.replace(/\$\{env:USERPROFILE\}(?=[\\/])/gi, "$env:USERPROFILE");

/** Read one literal, not a string that PowerShell has to expand or concatenate. */
export function iexBody(arg: string): string | null {
  const single = /^'((?:[^']|'')*)'$/.exec(arg);
  if (single) return single[1].replace(/''/g, "'");
  return /^"([^"`$]*)"$/.exec(arg)?.[1] ?? null;
}

/** Read one string with plain outer quotes and nothing to expand. A doubled delimiter retains its second character. */
export function psFixedText(arg: string): string | null {
  const single = arg[0] === "'";
  if ((!single && arg[0] !== '"') || arg.at(-1) !== arg[0] || (!single && (arg.includes("$") || arg.includes("`")))) return null;
  const closes = single ? psSingleQuote : psDoubleQuote;
  let out = "", from = 1;
  for (let i = 1; i < arg.length; i++) if (closes(arg[i])) {
    if (!closes(arg[i + 1])) return i === arg.length - 1 ? out + arg.slice(from, i) : null;
    out += arg.slice(from, i);
    from = ++i;
  }
  return null;
}

/** Exact texts can lead to more exact texts. Keep the legacy checks on misreadings without branching into new readings from them. */
export function iexReadings(calls: { bodies: string[]; fixed: string[] }, misread: boolean): Map<string, boolean> {
  const out = new Map<string, boolean>();
  if (!misread) for (const body of calls.fixed) out.set(body, false);
  for (const body of calls.bodies) if (!out.has(body)) out.set(body, true);
  return out;
}

// `${env:X}` is read as `$env:X` before lexing (the lexer cuts a braced name into a block).
const psEnvNames = (line: string) => line.replace(/\$\{env:(\w+)\}/gi, "$$env:$1");

/** The lexer units, including nested scripts and substitutions; whole lines and pipelines that still hold separators are not units. */
export function psUnits(line: string, intact?: string[][], sources?: PsSource[]): string[][] {
  return psUnitTexts(psEnvNames(line), intact, sources).filter((t) => !/[;|&\n]/.test(t.replace(/'[^']*'|"[^"]*"/g, ""))).map((t) => t.trim().split(/\s+/).filter(Boolean)).filter((w) => w.length > 0);
}

/** The PowerShell callers share their existing pre-lexer normalizations, including backtick-CRLF as backtick-LF. */
export function psSource(text: string, exact = false, comments?: "spaced" | "glued", charge?: (chars: number) => void): PsSource {
  const src = psProfile(psDashes(text, exact)).replace(/`\r\n/g, "`\n");
  return { src, parsed: parseShell(src, "powershell", exact, comments, charge) };
}

interface View { size: number; key: string; line: string; texts: string[]; core: string[]; inner: ReturnType<typeof innerScript>; exec: string[] | null }

/** What one unit gives: the texts of its variants, its core words, the script it carries and the command of a `-exec`. */
function unitView(allWords: string[]): View {
  let lead = 0;
  while (lead < allWords.length && LEAD_KEYWORDS.has(allWords[lead])) lead++;
  const v = variants(lead ? allWords.slice(lead) : allWords);
  const line = allWords.join(" ");
  const at = v.core.findIndex((x) => x === "-exec" || x === "-execdir" || x === "-ok" || x === "-okdir");
  const rest = at < 0 ? null : v.core.slice(at + 1);
  const end = rest ? rest.findIndex((x) => x === ";" || x === "+") : -1;
  const key = JSON.stringify(allWords), texts = lead ? [line, ...v.texts] : v.texts;
  return { size: key.length + texts.reduce((n, x) => n + x.length, 0), key, line, texts, core: v.core, inner: innerScript(v.core), exec: rest && end >= 0 ? rest.slice(0, end) : rest };
}

/**
 * The texts the old layer matched its `bash.deny` patterns against for a line of the powershell tool (its text part):
 * the line as written and whitespace-collapsed, every pipeline joined, every unit (a leading keyword kept, then the variants: env assignments,
 * wrappers and the path prefix and `.exe` stripped), the units of each `$( )` substitution, the script of each `pwsh -c` / `cmd /c` unit, and
 * the command of a `-exec`. `units` keeps the core words; `sources` keeps the text that the PowerShell word spans index.
 */
export function psUnitTexts(rawCommand: string, units?: string[][], sources?: PsSource[]): string[] {
  let fresh = false;
  const read = memoLookup(`ps:${rawCommand}`, () => {
    fresh = true;
    const units: string[][] = [], sources: PsSource[] = [];
    const texts = readUnitTexts(rawCommand, units, sources);
    return { texts, units, sources, size: texts.reduce((n, x) => n + x.length + 1, sources.length) };
  });
  // the caller goes through the result again
  if (!fresh) spend(psBudget(rawCommand), "work", read.size);
  for (const u of read.units) units?.push(u);
  for (const s of read.sources) sources?.push(s);
  return read.texts;
}

function readUnitTexts(rawCommand: string, units: string[][], sources: PsSource[]): string[] {
  const command = psDashes(rawCommand, false);
  const out: string[] = [command.trim(), command.trim().replace(/\s+/g, " ")];
  const pending: Array<{ src: string; depth: number }> = [];
  const sets = () => Array.from({ length: MAX_DEPTH + 1 }, () => ({ posix: new Set<string>(), powershell: new Set<string>() }));
  // The added pass skips only its own repeats: a text the legacy pass visited is visited again as added, or its texts would miss the added set.
  const seen = sets();
  let seenAdded: typeof seen | undefined;
  const budget = psBudget(command);
  const reader = psReader(command, budget);
  // Each unit text -> how many different ones stood in the result when it was last put there. While that number stays, putting it again tells the callers nothing
  // new: the only state they carry from text to text is which texts they have seen (moved in psUnknownDeletes).
  const put = new Map<string, number>();
  const news = (key: string): boolean => {
    if (put.get(key) === put.size) return false;
    put.set(key, put.size);
    return true;
  };
  const listed = [new Set<Parsed>(), new Set<Parsed>()];
  const views = new Map<string[], View>();
  const viewOf = (allWords: string[]): View => {
    let view = views.get(allWords);
    if (!view) views.set(allWords, view = unitView(allWords));
    return view;
  };
  const visits = () => Array.from({ length: MAX_DEPTH + 1 }, () => ({ posix: new Map<string, number>(), powershell: new Map<string, number>() }));
  let visited = visits();
  // In each comment reading the set serves as a queue, so each text is visited once regardless of depth.
  let uncommented: Set<string> | undefined;
  const collect = (src: string, shell: "posix" | "powershell", depth: number, added = false): void => {
    // the maps below hash and compare the whole text
    spend(budget, "work", 1 + Math.floor(src.length / 64));
    if (uncommented && shell === "powershell") {
      uncommented.add(src);
      return;
    }
    const repeated = seen[depth][shell].has(src);
    const texts = (added ? (seenAdded ??= sets()) : seen)[depth][shell];
    if (added && texts.has(src)) return;
    texts.add(src);
    if (!added) {
      if (visited[depth][shell].get(src) === put.size) return;
      visited[depth][shell].set(src, put.size);
    }
    const source = reader(src, shell);
    if (source.parsed.differs && !repeated) pending.push({ src: source.src, depth });
    visitSource(source, shell, depth, added);
  };
  const visitSource = (source: PsSource, shell: "posix" | "powershell", depth: number, added: boolean): void => {
    const { parsed } = source;
    if (shell === "powershell" && uncommented) sources.push({ ...source, uncommented: true });
    else if (shell === "powershell" && (sources.length === 1 || !listed[+added].has(parsed))) {
      listed[+added].add(parsed);
      sources.push(added ? { ...source, added: true } : source);
    }
    for (const inner of parsed.subs) if (depth < MAX_DEPTH) collect(inner, shell, depth + 1, added);
    const visit = (allWords: string[]): void => {
      const { size, key, texts, core, inner, exec } = viewOf(allWords);
      spend(budget, "work", size);
      if (news(`${shell} ${key}`)) {
        out.push(...texts);
        if (shell === "powershell") units.push(core);
      }
      if (depth >= MAX_DEPTH) return;
      if (inner) collect(inner.script, inner.shell, depth + 1, added);
      if (exec) visit(exec);
    };
    for (const pipe of parsed.pipelines) {
      const text = pipe.length === 1 ? viewOf(pipe[0]).line : pipe.map((u) => viewOf(u).line).join(" | ");
      spend(budget, "work", text.length + 1);
      if (news(`| ${text}`)) out.push(text);
      for (const u of pipe) visit(u);
    }
  };
  collect(command, "powershell", 0);
  // Finish the legacy tree before adding its exact twins, keeping the legacy sources in first-seen order.
  for (const { src, depth } of pending) visitSource(reader(src, "exact"), "powershell", depth, true);
  if (!command.includes("#")) return out;
  // Keep the earlier readings' texts in order; append only new texts from the readings that skip comments.
  const known = new Set(out), from = out.length;
  for (const comments of psCommentReadings(command)) {
    uncommented = new Set([command]);
    // a posix text that an earlier reading visited is visited again: its PowerShell scripts go into the queue of this reading
    visited = visits();
    let left = psUncommentedLimit(command);
    for (const src of uncommented) {
      if ((left -= src.length) < 0) {
        if (sources[0]) sources[0] = { ...sources[0], over: true };
        break;
      }
      visitSource(reader(src, comments), "powershell", 0, false);
    }
  }
  const extra = new Set(out.splice(from));
  for (const text of extra) if (!known.has(text)) out.push(text);
  return out;
}

/** Snapshot for the work-count assertions in ps-nested-reader.test.ts and gate-ps-nesting.test.ts. */
export const remainingPsBudget = (line: string): Readonly<PsBudget> => ({ ...psBudget(line) });
