// The ledger rules shared by core/scripts/ledger.py, ledger_guard_stop.py and ledger_guard_write.py (step 02 of the ts move): the open-item regex, the ``` fence
// mask, the live-ledger name filter, the session marker path, the item-line limit and the guard's item-line regex. Bug-for-bug with the Python sources:
// `re` and RegExp differ (Unicode `\s`, `\d`; `.` stops at "\n" only; `$` also matches before a final "\n"; `re.M` splits lines at "\n" only), so each
// pattern is spelled out in JavaScript terms that keep the Python meaning. Steps 05 and 06 import this module. Temporary migration code (removed with the Python scripts).
import * as path from "node:path";
import { PY_SPACE_CLASS, pyLen, pyLstrip, pySplitlines } from "./pytext.ts";

const S = `[${PY_SPACE_CLASS}]`;
/** Python `$` without re.M: the end, or before a final "\n". */
const END = "(?=\\n?$)";
/** Python `^` / `$` under re.M: after / before any "\n" (and the text ends). */
const LINE_START = "(?<![^\\n])";
const LINE_END = "(?![^\\n])";

/** One open ledger item, as `ledger_guard_stop.OPEN_ITEM_RE` (`^\s*[-*] \[ \](?:\s.*)?$`, re.M); a search over a text finds it on any line. */
export const OPEN_ITEM_RE = new RegExp(`${LINE_START}${S}*[-*] \\[ \\](?:${S}[^\\n]*)?${LINE_END}`);
const OPEN_ITEM_ANCHORED = new RegExp(`${LINE_START}${S}*[-*] \\[ \\](?:${S}[^\\n]*)?${LINE_END}`, "y");
const OPEN_ITEM_ALL = new RegExp(OPEN_ITEM_RE.source, "g");

/** `OPEN_ITEM_RE.match(text)`: the match must start at index 0. */
export function openItemMatch(text: string): boolean {
  OPEN_ITEM_ANCHORED.lastIndex = 0;
  return OPEN_ITEM_ANCHORED.test(text);
}

/** `OPEN_ITEM_RE.findall(text)`: the matched texts (the pattern has no group). */
export function openItemFindAll(text: string): string[] {
  OPEN_ITEM_ALL.lastIndex = 0;
  return [...text.matchAll(OPEN_ITEM_ALL)].map((m) => m[0]);
}

/** `ledger_guard_stop._fence_mask`: per line, true when it lies outside a ``` fence (the fence lines themselves count as fenced). */
export function fenceMask(lines: readonly string[]): boolean[] {
  const mask: boolean[] = [];
  let fenced = false;
  for (const line of lines) {
    if (pyLstrip(line).startsWith("```")) {
      fenced = !fenced;
      mask.push(false);
    } else {
      mask.push(!fenced);
    }
  }
  return mask;
}

/** `ledger_guard_stop._outside_fences`: the text without its fenced code blocks, lines joined by "\n". */
export function outsideFences(text: string): string {
  const lines = pySplitlines(text);
  const mask = fenceMask(lines);
  return lines.filter((_, i) => mask[i]).join("\n");
}

/** `ledger_guard_write._is_live_ledger_name`: `LEDGER*.md`, case-insensitive, "ledger" a whole segment, not retired via `-archive.md` / `_archive.md` / `.done.md`. */
export function isLiveLedgerName(name: string): boolean {
  const low = name.toLowerCase();
  if (!(low.startsWith("ledger") && low.endsWith(".md"))) return false;
  if (![".", "-", "_"].includes(low.slice(6, 7))) return false;
  if (low.endsWith("-archive.md") || low.endsWith("_archive.md") || low.endsWith(".done.md")) return false;
  return true;
}

/** Sibling `.done.md` path for a ledger path. */
export function donePathOf(ledgerPath: string): string {
  return ledgerPath.toLowerCase().endsWith(".md") ? `${ledgerPath.slice(0, -3)}.done.md` : `${ledgerPath}.done.md`;
}

/** Sibling `.log` path for a ledger path. */
export function logPathOf(ledgerPath: string): string {
  return ledgerPath.toLowerCase().endsWith(".md") ? `${ledgerPath.slice(0, -3)}.log` : `${ledgerPath}.log`;
}

export const REF_HEADER_RE = /^\s*(?:Done|Log)\s*:/;
const TIER_HEADER_RE = /^\s*Tier\s*:/i;
const TITLE_HEADER_RE = /^#\s+/;

/** Insert `Done: ... | Log: ...` once under Tier:, else # Title, else index 0. */
export function insertLedgerRefsLines(
  lines: string[],
  ledgerPath: string,
  eol: string,
  basenameFn: (p: string) => string = (p) => path.basename(p),
): boolean {
  const head = lines.slice(0, 40);
  if (head.some((line) => REF_HEADER_RE.test(line))) return false;
  const refLine = `Done: ${basenameFn(donePathOf(ledgerPath))} | Log: ${basenameFn(logPathOf(ledgerPath))}${eol}`;
  let idx = head.findIndex((line) => TIER_HEADER_RE.test(line));
  if (idx !== -1) idx += 1;
  else {
    idx = head.findIndex((line) => TITLE_HEADER_RE.test(line));
    idx = idx !== -1 ? idx + 1 : 0;
  }
  if (idx > 0 && idx === lines.length && eol && !lines[idx - 1]!.endsWith("\n") && !lines[idx - 1]!.endsWith("\r")) {
    lines[idx - 1] += eol;
  }
  lines.splice(idx, 0, refLine);
  return true;
}

/**
 * `tempfile.gettempdir()` candidates in Python's order: the env dirs TMPDIR, TEMP, TMP (when set and non-empty; absolute as written, relative to `cwd`), then the
 * platform fallbacks, then the cwd. The first one the caller finds usable (Python creates and removes a probe file in it) is the temp dir.
 */
export function tempdirCandidates(env: Record<string, string | undefined>, cwd: string, platform: string = process.platform): string[] {
  const list: string[] = [];
  for (const name of ["TMPDIR", "TEMP", "TMP"]) {
    const v = env[name];
    if (v) list.push(v);
  }
  if (platform === "win32") {
    // ntpath.expanduser("~\\AppData\\Local\\Temp"): USERPROFILE, else HOMEDRIVE + HOMEPATH (when HOMEPATH is set), else the text as written (HOME is not read)
    let userhome: string | null = null;
    if (env.USERPROFILE !== undefined) userhome = env.USERPROFILE;
    else if (env.HOMEPATH !== undefined) userhome = path.win32.join(env.HOMEDRIVE ?? "", env.HOMEPATH);
    list.push(userhome === null ? "~\\AppData\\Local\\Temp" : `${userhome}\\AppData\\Local\\Temp`);
    // ntpath.expandvars("%SYSTEMROOT%\\Temp"): an unset variable stays as written
    list.push(`${env.SYSTEMROOT ?? "%SYSTEMROOT%"}\\Temp`);
    list.push("c:\\temp", "c:\\tmp", "\\temp", "\\tmp");
  } else {
    list.push("/tmp", "/var/tmp", "/usr/tmp");
  }
  list.push(cwd);
  const p = platform === "win32" ? path.win32 : path.posix;
  return list.map((d) => p.resolve(cwd, d));
}

/** The temp dir: the first candidate `usable` accepts; throws like Python's `FileNotFoundError` when none is. */
export function gettempdir(env: Record<string, string | undefined>, cwd: string, usable: (dir: string) => boolean, platform: string = process.platform): string {
  const list = tempdirCandidates(env, cwd, platform);
  for (const d of list) if (usable(d)) return d;
  throw new Error(`[Errno 2] No usable temporary directory found in [${list.map((d) => `'${d}'`).join(", ")}]`);
}

const ALNUM = /^[\p{L}\p{N}]$/u;

/**
 * `ledger_guard_write.session_marker_path`: `fable-orch-model-<id>.json` in the temp dir, with only the letters, digits, `-` and `_` of the id kept;
 * null without an id. `tempdir` is called only when there is an id (Python's `tempfile.gettempdir()` has a side effect).
 */
export function sessionMarkerPath(sessionId: string | undefined | null, tempdir: () => string): string | null {
  if (!sessionId) return null;
  const safe = Array.from(String(sessionId)).filter((c) => ALNUM.test(c) || c === "-" || c === "_").join("");
  return path.join(tempdir(), `fable-orch-model-${safe}.json`);
}

/** A ledger item's full line (text and notes) holds at most this many characters. */
export const ITEM_LINE_MAX = 1000;

/** `ledger_guard_write._ITEM_LINE_RE`, group `id`: any item line (box any char, optional `deferred: <reason> — `, then `7.` or `V.`). Agrees with `ledgercore.ITEM_RE`. */
export const ITEM_LINE_RE = new RegExp(`^${S}*[-*] \\[[^\\n]\\]${S}+(?:deferred:[^\\n]*? — )?(?<id>\\p{Nd}+|V)\\.(?:${S}|${END})`, "u");

/** `ledger_guard_write.item_line_refusal`: the refusal text for an item line of `length` characters. */
export function itemLineRefusal(ident: string | number | bigint, length: number): string {
  return `item ${ident} would be ${length} characters, over the limit of ${ITEM_LINE_MAX} for an item line (text and notes); keep evidence in a file and link it`;
}

/** `ledger_guard_write._item_lengths`: {id: [line length in characters, ...]} of the item lines outside ``` fences (its own fence toggle, not `fenceMask`'s). */
export function itemLengths(text: string): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  let fenced = false;
  for (const line of pySplitlines(text)) {
    if (pyLstrip(line).startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    const id = fenced ? undefined : ITEM_LINE_RE.exec(line)?.groups?.id;
    if (id !== undefined) (out[id] ??= []).push(pyLen(line));
  }
  return out;
}
