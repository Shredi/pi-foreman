// Ledger hints (item 11): one indented, dated line under a ledger item per foreman_ledger action,
// child launch and reviewer verdict: `  > YYYY-MM-DD <text>`, at most HINT_MAX per item (oldest
// dropped). The core ledger.py ignores such lines (no box, no id), so status, mark, defer,
// add and note keep counting items as before. Pure text logic here; index.ts reads and writes the
// file and keeps the session's recent hints for the compaction digest (retrodigest.ts).
import * as fs from "node:fs";
import { logPathOf } from "./ledgerrules.ts";

export const HINT_MAX = 3;
/** Maximum characters of `> YYYY-MM-DD <text>` (the indent is not counted). */
export const HINT_LEN = 120;
/** Maximum characters of one `.log` line (`YYYY-MM-DD [ids] <text>`). */
export const LOG_LINE_LEN = 260;

const ITEM_LINE = /^(\s*)[-*] \[.\]\s+(?:deferred:.*? — )?(\d+|V)\.(?:\s|$)/;
const HINT_LINE = /^\s*> \d{4}-\d{2}-\d{2} /;

/** `> <date> <text>` on one line, bounded to HINT_LEN characters. */
export function hintText(date: string, text: string): string {
  const one = `> ${date} ${text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim()}`;
  return one.length > HINT_LEN ? `${one.slice(0, HINT_LEN - 1)}…` : one;
}

const cleanLogText = (text: string): string => text.replace(/[\r\n\t\p{Cc}]+/gu, " ").replace(/\s{2,}/g, " ").trim();

/** Format one `.log` line (`YYYY-MM-DD [id1,id2] <text>`), clipped to `LOG_LINE_LEN` characters. */
export function formatLogLine(date: string, ids: readonly string[], text: string): string {
  const clean = cleanLogText(text);
  const line = `${date} [${(ids.length ? ids : ["-"]).join(",")}] ${clean}`;
  return line.length > LOG_LINE_LEN ? `${line.slice(0, LOG_LINE_LEN - 1)}…` : line;
}

/** Item ids present in the ledger (fenced blocks skipped), in file order. */
export function ledgerIds(file: string): string[] {
  const ids: string[] = [];
  let fenced = false;
  for (const line of file.split(/\r?\n/)) {
    if (line.trimStart().startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    const m = fenced ? null : ITEM_LINE.exec(line);
    if (m) ids.push(m[2]);
  }
  return ids;
}

/**
 * Item ids a launch task cites: `item 3`, `items 1, 2 and V`, `#4`, or a line that starts with
 * `N.` / `V.` (a quoted ledger line). Upper-cased, de-duplicated, in order of appearance.
 */
export function citedItems(task: string): string[] {
  const out: string[] = [];
  const add = (id: string): void => {
    const v = id.toUpperCase();
    if (!out.includes(v)) out.push(v);
  };
  for (const m of task.matchAll(/\bitems?\s+((?:\d+|V)\b(?:\s*(?:,|and|&)\s*(?:\d+|V)\b)*)/gi)) for (const id of m[1].split(/\s*(?:,|and|&)\s*/i)) add(id);
  for (const m of task.matchAll(/#(\d+)\b/g)) add(m[1]);
  for (const m of task.matchAll(/^\s*(?:[-*] \[.\]\s+)?(\d+|V)\.\s/gm)) add(m[1]);
  return out;
}

/** The cited ids that exist in the ledger; none -> V (when the ledger has one). */
export function hintTargets(cited: readonly string[], file: string): string[] {
  const ids = ledgerIds(file);
  const hit = cited.filter((c) => ids.includes(c));
  if (hit.length) return hit;
  return ids.includes("V") ? ["V"] : [];
}

/**
 * Append `hint` (from hintText) under each item of `ids`, keeping at most `max` hint lines per
 * item (the oldest dropped). Unknown ids are skipped. The file's line endings are kept.
 */
export function addHints(file: string, ids: readonly string[], hint: string, max = HINT_MAX): { file: string; added: string[] } {
  const eol = file.includes("\r\n") ? "\r\n" : "\n";
  const lines = file.split(/\r?\n/);
  const added: string[] = [];
  for (const id of ids) {
    let fenced = false;
    let at = -1;
    let indent = "";
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trimStart().startsWith("```")) {
        fenced = !fenced;
        continue;
      }
      const m = fenced ? null : ITEM_LINE.exec(lines[i]);
      if (m && m[2] === id) {
        at = i;
        indent = m[1];
        break;
      }
    }
    if (at < 0) continue;
    let end = at + 1;
    while (end < lines.length && HINT_LINE.test(lines[end])) end++;
    const kept = lines.slice(at + 1, end);
    kept.push(`${indent}  ${hint}`);
    lines.splice(at + 1, end - at - 1, ...kept.slice(Math.max(0, kept.length - max)));
    added.push(id);
  }
  return { file: lines.join(eol), added };
}

/**
 * The hint of one foreman_ledger call: its items ("1,2" or "V"; an add's new number from the
 * script output) and text. Null for status (nothing changed).
 */
export function ledgerHint(action: string, items: string, output: string, text: unknown): { ids: string[]; text: string } | null {
  if (action === "status") return null;
  const ids = (items || (/^added (\d+):/m.exec(output)?.[1] ?? "")).split(",").filter(Boolean);
  const t = typeof text === "string" && text.trim() ? `: ${text.trim()}` : "";
  return { ids, text: `ledger ${action}${t}` };
}

/** Recent hints of a session, newest last, bounded (the compaction digest shows the last few). */
export class HintLog {
  private items: string[] = [];
  private readonly cap: number;
  constructor(cap = 32) {
    this.cap = cap;
  }
  push(id: string, hint: string): void {
    this.items.push(`${id}: ${hint.replace(/^> /, "")}`);
    if (this.items.length > this.cap) this.items.splice(0, this.items.length - this.cap);
  }
  last(n: number): string[] {
    return this.items.slice(-n);
  }
}

/** Rename errors that Windows gives while another process holds the ledger open (a test poll, antivirus, an editor). */
const RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Sleep before each retry, ms: 8 rename attempts, 127 ms in all. */
const BACKOFF_MS = [1, 2, 4, 8, 16, 32, 64];

/** A hint the ledger did not take: the error code of the failing step and the rename calls made (0 when the temp file could not be written). */
export interface HintFailure {
  code: string;
  attempts: number;
}

export interface HintWriteOpts {
  /** Date of the hint line (default: now). */
  now?: Date;
  /** The rename (default fs.renameSync); kept for caller compatibility. */
  rename?: (from: string, to: string) => void;
  /** The append (default fs.appendFileSync); injected by tests. */
  append?: (file: string, data: string) => void;
  /** Called once when the hint could not be written. */
  onFail?: (f: HintFailure) => void;
}

/** HintWriteOpts whose give-up is emitted as a `hint_write_failed {code, attempts}` trace record. */
export function hintFailTrace(emit: (rec: Record<string, unknown>) => void): HintWriteOpts {
  return { onFail: (f) => emit({ event: "hint_write_failed", code: f.code, attempts: f.attempts }) };
}

/**
 * fs.renameSync with a bounded, synchronous retry on the sharing errors (EPERM, EACCES, EBUSY). Any
 * other error, or the last retryable one, is returned with the attempts made.
 */
export function renameRetry(from: string, to: string, rename: (a: string, b: string) => void = fs.renameSync): { attempts: number; error?: NodeJS.ErrnoException } {
  for (let attempts = 1; ; attempts++) {
    try {
      rename(from, to);
      return { attempts };
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (!RETRY_CODES.has(e.code ?? "") || attempts > BACKOFF_MS.length) return { attempts, error: e };
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, BACKOFF_MS[attempts - 1]);
    }
  }
}

/**
 * fs.appendFileSync with a bounded, synchronous retry on the sharing errors (EPERM, EACCES, EBUSY). Any
 * other error, or the last retryable one, is returned with the attempts made.
 */
export function appendRetry(file: string, data: string, append: (file: string, data: string) => void = (f, d) => fs.appendFileSync(f, d, "utf8")): { attempts: number; error?: NodeJS.ErrnoException } {
  for (let attempts = 1; ; attempts++) {
    try {
      append(file, data);
      return { attempts };
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (!RETRY_CODES.has(e.code ?? "") || attempts > BACKOFF_MS.length) return { attempts, error: e };
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, BACKOFF_MS[attempts - 1]);
    }
  }
}

/**
 * Append a log entry to the sibling `.log` file of `ledgerPath` (`targets` defaults to `["V"]` when `cited` is empty).
 * Best effort: a missing or non-regular `ledgerPath` is skipped. Returns the target item ids written.
 * A symlink/non-file `.log` or a failed append after retries is reported through `opts.onFail`, never swallowed.
 */
export function writeHint(ledgerPath: string | null, cited: readonly string[], text: string, log?: HintLog, opts: HintWriteOpts = {}): string[] {
  if (!ledgerPath) return [];
  let ledgerOk = false;
  try {
    ledgerOk = fs.statSync(ledgerPath, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    ledgerOk = false;
  }
  if (!ledgerOk) return [];
  const targets: string[] = [];
  for (const c of cited) {
    const id = c.trim().toUpperCase();
    if (id && !targets.includes(id)) targets.push(id);
  }
  if (targets.length === 0) targets.push("V");
  const logFile = logPathOf(ledgerPath);
  const st = fs.lstatSync(logFile, { throwIfNoEntry: false });
  if (st && !st.isFile()) {
    opts.onFail?.({ code: st.isSymbolicLink() ? "ELOOP" : "EISDIR", attempts: 0 });
    return [];
  }
  const date = (opts.now ?? new Date()).toISOString().slice(0, 10);
  const line = formatLogLine(date, targets, text);
  const r = appendRetry(logFile, `${line}\n`, opts.append);
  if (r.error) {
    opts.onFail?.({ code: r.error.code ?? "UNKNOWN", attempts: r.attempts });
    return [];
  }
  const logEntry = `${date} ${cleanLogText(text)}`;
  for (const id of targets) log?.push(id, logEntry);
  return targets;
}
