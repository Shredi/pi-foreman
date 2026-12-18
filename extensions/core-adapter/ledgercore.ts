// The ledger editor of core/scripts/ledger.py as TypeScript (step 02 of the ts move): resolve the ledger, load it, find items outside ``` fences, and mark, defer,
// add, note or list them in place, with the item-line limit, atomic save (temp file in the same directory, then rename), the file's line endings and trailing
// newline kept. Synchronous over the `io` file root (the parity fuzz needs a sync call; the rename retry sleeps on Atomics.wait). Every outside access goes
// through the `ctx` it is given (file root, env, cwd), none direct. Bug-for-bug with the Python; see ledger-cli.ts for argv handling. Temporary migration code.
import { randomInt } from "node:crypto";
import * as path from "node:path";
import type { FileRoot } from "./paritykit.ts";
import { donePathOf, fenceMask, gettempdir, insertLedgerRefsLines, isLiveLedgerName, ITEM_LINE_MAX, itemLineRefusal, openItemMatch, sessionMarkerPath } from "./ledgerrules.ts";
import { decodeUtf8Strict, PY_SPACE_CLASS, pyCRecursionLimit, pyIntOfDigits, pyJsonLoads, pyLen, pyLstrip, pyOSError, PyUncaught, pySplitlines, pyStrInt, pyStrip } from "./pytext.ts";

const S = `[${PY_SPACE_CLASS}]`;
const END = "(?=\\n?$)";

/** Any item line: indent, bullet, box, optional `deferred: <reason> — `, then the id (`7.` or `V.`). Python `ITEM_RE`. */
export const ITEM_RE = new RegExp(`^(?<pre>${S}*[-*] )\\[(?<box>[^\\n])\\](?<sp>${S}+)(?:deferred:[^\\n]*? — )?(?<id>\\p{Nd}+|V)\\.(?:${S}|${END})`, "u");
/** Python `ID_RE`: the prefix up to the id, and the rest of the line. */
export const ID_RE = new RegExp(`^(?<pre>${S}*[-*] \\[[^\\n]\\]${S}+)(?<rest>(?<id>\\p{Nd}+|V)\\.[^\\n]*)${END}`, "u");
const HINT_RE = new RegExp(`^${S}+>`, "u");
const CLOSED_BOXES = new Set(["x", "X", "~"]);

export class LedgerError extends Error {}

/** What the editor needs from the outside: the port's `io` carries all of it. */
export interface LedgerCtx {
  fs: FileRoot;
  env: Record<string, string>;
  cwd: string;
}

export interface LedgerOpts {
  /** Blocks for `ms` (the rename retry); default `Atomics.wait`. */
  sleep?: (ms: number) => void;
  /** Platform of the rename retry and of the JSON recursion limit; default `process.platform`. */
  platform?: string;
  /** CPU architecture (the JSON recursion limit of CPython differs on Windows ARM64); default `process.arch`. */
  arch?: string;
}

/** `split_eol`: the line without its trailing `\r` / `\n` characters, and those characters. */
export function splitEol(line: string): [string, string] {
  const body = line.replace(/[\r\n]+$/, "");
  return [body, line.slice(body.length)];
}

/** `os.path.abspath`: `path.resolve`, but a POSIX path that starts with exactly two slashes keeps them (posixpath.normpath), three or more collapse to one. */
export const abspath = (cwd: string, p: string): string => {
  const r = path.resolve(cwd, p);
  if (path.sep !== "/") return r;
  // posixpath.join: an absolute p stands alone; else cwd, a "/" unless cwd ends with one, then p
  const joined = p.startsWith("/") ? p : cwd.endsWith("/") ? `${cwd}${p}` : `${cwd}/${p}`;
  return joined.startsWith("//") && !joined.startsWith("///") ? `/${r}` : r;
};

/** `os.path.isfile`: false for anything that is not an existing regular file (a directory has a listing; a missing path or one outside the root is no file). */
function isFile(fs: FileRoot, p: string): boolean {
  try {
    if (!fs.exists(p)) return false;
  } catch {
    return false;
  }
  try {
    fs.readdir(p);
    return false;
  } catch {
    return true;
  }
}

const TMP_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789_";
export function randomName(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += TMP_CHARS[randomInt(TMP_CHARS.length)]!;
  return s;
}

/**
 * `_get_default_tempdir`'s test of a candidate: up to 100 random names, each created exclusively (a name that exists is skipped, an existing file is never
 * overwritten), written and removed; any other failure ends the directory. FileRoot has no O_EXCL create, so "exists, then write" stands for it (no race
 * inside one port run). `names` is the name source (tests only).
 */
export function probeDir(fs: FileRoot, dir: string, names: () => string = randomName): boolean {
  for (let seq = 0; seq < 100; seq++) {
    const probe = path.join(dir, `tmp${names()}`);
    try {
      if (fs.exists(probe)) continue;
      fs.writeFile(probe, "blat");
      fs.remove(probe);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** The ledger this session's hooks bound (marker key "ledger"), if it is still a live ledger file; else null. */
function sessionLedger(ctx: LedgerCtx, opts: LedgerOpts): string | null {
  const marker = sessionMarkerPath(ctx.env.CLAUDE_CODE_SESSION_ID, () => gettempdir(ctx.env, ctx.cwd, (d) => probeDir(ctx.fs, d)));
  if (!marker) return null;
  let bound: unknown;
  try {
    const doc: unknown = pyJsonLoads(decodeUtf8Strict(ctx.fs.readFile(marker)), pyCRecursionLimit(opts.platform ?? process.platform, opts.arch ?? process.arch));
    if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return null;
    bound = (doc as Record<string, unknown>).ledger;
  } catch (e) {
    if (e instanceof PyUncaught) throw e; // json.load's RecursionError is no ValueError: the program ends
    return null;
  }
  if (typeof bound !== "string" || !bound) return null;
  const abs = abspath(ctx.cwd, bound);
  if (isLiveLedgerName(path.basename(abs)) && isFile(ctx.fs, abs)) return abs;
  return null;
}

/** `resolve`: `-f PATH`, else env LEDGER, else the session's bound ledger; nothing else. */
export function resolve(pathArg: string | null | undefined, ctx: LedgerCtx, opts: LedgerOpts = {}): string {
  const arg = pathArg || ctx.env.LEDGER || null;
  if (arg) {
    if (!isFile(ctx.fs, arg)) throw new LedgerError(`no such ledger file: ${arg} (ledger never creates one)`);
    return arg;
  }
  const bound = sessionLedger(ctx, opts);
  if (bound) return bound;
  throw new LedgerError(
    "this session has no ledger of its own — write a new " +
      ".workflow/LEDGER-<topic>.md (writing it binds this session; never " +
      "reuse another session's ledger). To continue an existing ledger on " +
      "purpose, Edit it once (that binds it); `-f PATH` for one-off access.",
  );
}

/** The delays between the ten tries of a rename (ms), as bin/ledger-run.mjs retries a run. */
export const RENAME_DELAYS_MS: readonly number[] = [10, 20, 40, 80, 160, 200, 200, 200, 200];
const RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Runs `rename`; on Windows an EPERM/EACCES/EBUSY (a scanner or another reader holds the file) is retried after the delays above, ten tries in all. Other errors end at once. */
export function renameWithRetry(rename: () => void, o: LedgerOpts = {}): void {
  const retry = (o.platform ?? process.platform) === "win32";
  const sleep = o.sleep ?? sleepSync;
  for (let i = 0; ; i++) {
    try {
      rename();
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      if (!retry || typeof code !== "string" || !RETRY_CODES.has(code) || i >= RENAME_DELAYS_MS.length) throw e;
      sleep(RENAME_DELAYS_MS[i]!);
    }
  }
}

/**
 * Creates the temp file with the original's mode (Python: mkstemp 0600, then chmod to the original's mode): copy the original to it, which carries the mode
 * bits, then write the new text into the copy. KNOWN GAP (a parity exception ruled by the parent): FileRoot has no chmod, so for an original the owner cannot
 * write (mode 0444, not root) the write into the copy fails and the temp file is written plainly, with the default mode instead of the original's.
 */
function writeTempLike(fs: FileRoot, orig: string, tmp: string, data: string): void {
  if (!isFile(fs, orig)) {
    fs.writeFile(tmp, data);
    return;
  }
  try {
    fs.copyFile(orig, tmp);
    fs.writeFile(tmp, data);
  } catch {
    try {
      if (fs.exists(tmp)) fs.remove(tmp); // a half-made copy only
    } catch {
      // not created
    }
    fs.writeFile(tmp, data);
  }
}

function itemRest(line: string): string | null {
  const body = splitEol(line)[0];
  const m = ITEM_RE.exec(body);
  if (!m) return null;
  const rawId = m.groups!.id!;
  const normId = rawId.toUpperCase() === "V" ? "V" : pyStrInt(pyIntOfDigits(rawId));
  return `${normId}.${pyStrip(body.slice(m[0].length))}`;
}

function restMatches(doneRest: string, liveRest: string): boolean {
  return doneRest === liveRest || doneRest.startsWith(`${liveRest} — `) || liveRest.startsWith(`${doneRest} — `);
}

export type LedgerHit = { kind: "live" | "done"; i: number };

export class Ledger {
  readonly text: string;
  lines: string[];
  mask: boolean[];
  readonly eol: string;

  readonly path: string;
  readonly donePath: string;
  doneLines: string[];
  doneMask: boolean[];
  readonly doneEol: string;
  readonly doneExists: boolean;
  liveDirty = false;
  doneDirty = false;
  private readonly ctx: LedgerCtx;
  private readonly opts: LedgerOpts;

  constructor(file: string, ctx: LedgerCtx, opts: LedgerOpts = {}) {
    this.path = file;
    this.ctx = ctx;
    this.opts = opts;
    const path0 = file;
    let buf: Buffer;
    try {
      buf = ctx.fs.readFile(path0);
    } catch (e) {
      throw pyOSError(e, [path0]);
    }
    this.text = decodeUtf8Strict(buf);
    this.lines = pySplitlines(this.text, true);
    this.mask = fenceMask(this.lines);
    this.eol = this.text.includes("\r\n") ? "\r\n" : "\n";
    this.donePath = donePathOf(this.path);
    const fs = ctx.fs;
    const linkTarget = fs.readlink?.(this.donePath) ?? null;
    if (linkTarget !== null) throw new LedgerError(`done file is not a regular file: ${this.donePath}`);
    const exists = fs.lexists ? fs.lexists(this.donePath) : fs.exists(this.donePath);
    if (exists) {
      if (!fs.isFile(this.donePath)) throw new LedgerError(`done file is not a regular file: ${this.donePath}`);
      let doneBuf: Buffer;
      try {
        doneBuf = fs.readFile(this.donePath);
      } catch (e) {
        throw pyOSError(e, [this.donePath]);
      }
      const doneText = decodeUtf8Strict(doneBuf);
      this.doneLines = pySplitlines(doneText, true);
      this.doneMask = fenceMask(this.doneLines);
      this.doneEol = doneText.includes("\r\n") ? "\r\n" : this.eol;
      this.doneExists = true;
    } else {
      this.doneLines = [];
      this.doneMask = [];
      this.doneEol = this.eol;
      this.doneExists = false;
    }
  }

  private itemsIn(lines: string[], mask: boolean[]): { i: number; m: RegExpExecArray }[] {
    const out: { i: number; m: RegExpExecArray }[] = [];
    lines.forEach((line, i) => {
      if (!mask[i]) return;
      const m = ITEM_RE.exec(splitEol(line)[0]);
      if (m) out.push({ i, m });
    });
    return out;
  }

  /** (index, match) for every item line outside fences in live. */
  items(): { i: number; m: RegExpExecArray }[] {
    return this.itemsIn(this.lines, this.mask);
  }

  /** (index, match) for every item line outside fences in .done.md. */
  doneItems(): { i: number; m: RegExpExecArray }[] {
    return this.itemsIn(this.doneLines, this.doneMask);
  }

  blockEnd(lines: string[], mask: boolean[], i: number): number {
    let j = i + 1;
    while (j < lines.length && mask[j]) {
      const line = lines[j]!;
      const body = splitEol(line)[0];
      if (HINT_RE.test(body) && !ITEM_RE.test(body) && !pyLstrip(line).startsWith("```")) {
        j += 1;
      } else {
        break;
      }
    }
    return j;
  }

  find(ident0: string, preferLive = false): [LedgerHit, string] {
    const ident = ident0.toLowerCase() === "v" ? ident0.toUpperCase() : pyIntOfDigits(ident0).toString();
    const liveHits = this.items().filter(({ m }) => m.groups!.id === ident).map(({ i }) => i);
    const doneHits = this.doneItems().filter(({ m }) => m.groups!.id === ident).map(({ i }) => i);
    if (liveHits.length > 1) throw new LedgerError(`item ${ident} is ambiguous in ${this.path} (lines ${liveHits.map((i) => i + 1).join(", ")})`);
    if (liveHits.length === 0 && doneHits.length === 0) throw new LedgerError(`item ${ident} not found in ${this.path}`);
    if (liveHits.length === 0) {
      if (doneHits.length > 1) throw new LedgerError(`item ${ident} is ambiguous in ${this.donePath} (lines ${doneHits.map((i) => i + 1).join(", ")})`);
      return [{ kind: "done", i: doneHits[0]! }, ident];
    }
    if (doneHits.length === 0) return [{ kind: "live", i: liveHits[0]! }, ident];
    if (preferLive) return [{ kind: "live", i: liveHits[0]! }, ident];
    const li = liveHits[0]!;
    if (this.isOpen(li, "live")) return [{ kind: "live", i: li }, ident];
    if (doneHits.length === 1) {
      const di = doneHits[0]!;
      if (restMatches(itemRest(this.doneLines[di]!)!, itemRest(this.lines[li]!)!)) {
        return [{ kind: "live", i: li }, ident];
      }
    }
    if (doneHits.length > 1) throw new LedgerError(`item ${ident} is ambiguous in ${this.donePath} (lines ${doneHits.map((i) => i + 1).join(", ")})`);
    throw new LedgerError(`item ${ident} is ambiguous (in ${this.path} line ${li + 1} and ${this.donePath} line ${doneHits[0]! + 1})`);
  }

  isOpen(i: number, kind: "live" | "done" = "live"): boolean {
    const lines = kind === "live" ? this.lines : this.doneLines;
    return openItemMatch(splitEol(lines[i]!)[0]);
  }

  setLine(i: number, body: string, kind: "live" | "done" = "live"): void {
    const lines = kind === "live" ? this.lines : this.doneLines;
    lines[i] = body + splitEol(lines[i]!)[1];
  }

  sweepClosed(): boolean {
    this.mask = fenceMask(this.lines);
    const extracted: { normId: string; itemLine: string; blockLines: string[] }[] = [];
    const kept: string[] = [];
    let i = 0;
    const n = this.lines.length;
    while (i < n) {
      const line = this.lines[i]!;
      if (this.mask[i]) {
        const m = ITEM_RE.exec(splitEol(line)[0]);
        if (m && CLOSED_BOXES.has(m.groups!.box!)) {
          const end = this.blockEnd(this.lines, this.mask, i);
          const rawId = m.groups!.id!;
          const normId = rawId.toUpperCase() === "V" ? "V" : pyStrInt(pyIntOfDigits(rawId));
          extracted.push({ normId, itemLine: line, blockLines: this.lines.slice(i, end) });
          i = end;
          continue;
        }
      }
      kept.push(line);
      i += 1;
    }
    if (extracted.length === 0) return false;
    this.lines = kept;
    for (const { normId, itemLine, blockLines } of extracted) {
      const normBlock = blockLines.map((l) => splitEol(l)[0] + this.doneEol);
      const ir = itemRest(itemLine)!;
      let replaced = false;
      for (const { i: di, m: dm } of this.doneItems()) {
        const dRaw = dm.groups!.id!;
        const dNorm = dRaw.toUpperCase() === "V" ? "V" : pyStrInt(pyIntOfDigits(dRaw));
        if (dNorm === normId && restMatches(itemRest(this.doneLines[di]!)!, ir)) {
          const dj = this.blockEnd(this.doneLines, this.doneMask, di);
          this.doneLines.splice(di, dj - di, ...normBlock);
          this.doneMask = fenceMask(this.doneLines);
          replaced = true;
          break;
        }
      }
      if (!replaced) {
        if (this.doneLines.length > 0) {
          const last = this.doneLines[this.doneLines.length - 1]!;
          if (!last.endsWith("\n") && !last.endsWith("\r")) this.doneLines[this.doneLines.length - 1] = last + this.doneEol;
        }
        this.doneLines.push(...normBlock);
        this.doneMask = fenceMask(this.doneLines);
      }
    }
    const baseFn = (p: string): string => ((this.opts.platform ?? process.platform) === "win32" ? path.win32.basename(p) : path.basename(p));
    insertLedgerRefsLines(this.lines, this.path, this.eol, baseFn);
    this.mask = fenceMask(this.lines);
    this.doneMask = fenceMask(this.doneLines);
    this.liveDirty = true;
    this.doneDirty = true;
    return true;
  }

  private saveFile(filePath: string, lines: string[]): void {
    const fs = this.ctx.fs;
    const dir = path.dirname(abspath(this.ctx.cwd, filePath));
    let tmp = path.join(dir, `.ledger-${randomName()}.tmp`);
    for (let n = 0; n < 100; n++) {
      let taken = false;
      try {
        taken = fs.exists(tmp);
      } catch {
        // a dir outside the root fails below with the real error
      }
      if (!taken) break;
      tmp = path.join(dir, `.ledger-${randomName()}.tmp`);
    }
    const st: { phase: "create" | "write" | "rename" } = { phase: "create" };
    try {
      try {
        writeTempLike(fs, filePath, tmp, lines.join(""));
      } catch (e) {
        // the temp file exists: the failure came from the write (ENOSPC, EIO), which Python's OSError prints without a file name; else mkstemp's, naming the temp file
        let created = false;
        try {
          created = fs.exists(tmp);
        } catch {
          // outside the root: not created
        }
        if (created) st.phase = "write";
        throw e;
      }
      st.phase = "rename";
      renameWithRetry(() => fs.rename(tmp, filePath), this.opts);
    } catch (e) {
      // Python unlinks after a failed write or rename, never after a failed mkstemp (nothing was created)
      if (st.phase !== "create") {
        try {
          fs.remove(tmp);
        } catch {
          // already gone
        }
      }
      throw pyOSError(e, st.phase === "rename" ? [tmp, filePath] : st.phase === "write" ? [] : [tmp]);
    }
  }

  /** Atomic save: .done.md first, then live .md; temp file next to each ledger, then rename over it. */
  save(): void {
    if (this.doneDirty) {
      this.saveFile(this.donePath, this.doneLines);
      this.doneDirty = false;
    }
    if (this.liveDirty) {
      this.saveFile(this.path, this.lines);
      this.liveDirty = false;
    }
  }
}

/** Refuse an item line over the limit (text and notes together). */
export function checkLen(body: string, ident: string | bigint): void {
  const n = pyLen(body);
  if (n > ITEM_LINE_MAX) throw new LedgerError(itemLineRefusal(ident, n));
}

function requireOpen(led: Ledger, loc: LedgerHit, ident: string, verb: string): void {
  if (loc.kind !== "live" || !led.isOpen(loc.i, "live")) {
    const lines = loc.kind === "live" ? led.lines : led.doneLines;
    const box = ITEM_RE.exec(splitEol(lines[loc.i]!)[0])!.groups!.box!;
    const state = box === "x" || box === "X" ? "already done" : box === "~" ? "deferred" : `[${box}]`;
    throw new LedgerError(`item ${ident} is not open (${state}); cannot ${verb} it`);
  }
}

export interface Args {
  n?: string | null;
  note?: string | null;
  reason?: string | null;
  text?: string | null;
  verifier?: boolean;
}

/** Each command returns the message to print after the save, or null when it prints for itself and writes nothing (`status`). */
export function cmdStatus(led: Ledger, print: (s: string) => void): null {
  const rows = led.lines.filter((l, i) => led.mask[i] && openItemMatch(splitEol(l)[0])).map((l) => pyStrip(splitEol(l)[0]));
  print(`${led.path}: ${rows.length} open item(s)`);
  for (const r of rows) print(`  ${r}`);
  return null;
}

export function cmdMark(led: Ledger, a: Args): string {
  const [loc, ident] = led.find(a.n!, true);
  if (ident === "V" && !a.verifier) throw new LedgerError("V. is closed only by the fresh verifier — it runs `ledger mark V --verifier`");
  requireOpen(led, loc, ident, "mark");
  let body = splitEol(led.lines[loc.i]!)[0].replace("[ ]", "[x]");
  if (a.note) {
    body += ` — ${a.note}`;
    checkLen(body, ident);
  }
  led.setLine(loc.i, body, "live");
  led.liveDirty = true;
  led.sweepClosed();
  return `marked ${ident}: ${pyStrip(body)}`;
}

export function cmdDefer(led: Ledger, a: Args): string {
  const [loc, ident] = led.find(a.n!, true);
  requireOpen(led, loc, ident, "defer");
  const m = ID_RE.exec(splitEol(led.lines[loc.i]!)[0]);
  // An open line like `- [ ] deferred: x — 3. t` matches ITEM_RE but not ID_RE: Python's `m.group` on None ends in an uncaught AttributeError (exit 1).
  if (!m) throw new PyUncaught("AttributeError", "'NoneType' object has no attribute 'group'");
  const pre = m.groups!.pre!.replace("[ ]", "[~]");
  const body = `${pre}deferred: ${a.reason} — ${m.groups!.rest}`;
  checkLen(body, ident);
  led.setLine(loc.i, body, "live");
  led.liveDirty = true;
  led.sweepClosed();
  return `deferred ${ident}: ${pyStrip(body)}`;
}

export function cmdAdd(led: Ledger, a: Args): string {
  const items = led.items();
  const doneItems = led.doneItems();
  let max = 0n;
  for (const { m } of [...items, ...doneItems]) {
    if (m.groups!.id === "V") continue;
    const v = pyIntOfDigits(m.groups!.id!);
    if (v > max) max = v;
  }
  const newN = max + 1n;
  const v = items.find(({ m }) => m.groups!.id === "V");
  let at: number;
  let indent: string;
  if (v) {
    at = v.i;
    indent = v.m.groups!.pre!.slice(0, -2);
  } else if (items.length > 0) {
    const last = items[items.length - 1]!;
    at = led.blockEnd(led.lines, led.mask, last.i);
    indent = last.m.groups!.pre!.slice(0, -2);
  } else {
    at = led.lines.length;
    indent = "";
  }
  const line = `${indent}- [ ] ${pyStrInt(newN)}. ${a.text}`;
  checkLen(line, newN);
  if (at === led.lines.length) {
    if (led.lines.length > 0 && !splitEol(led.lines[led.lines.length - 1]!)[1]) {
      led.lines[led.lines.length - 1] += led.eol;
      led.lines.push(line);
    } else {
      led.lines.push(line + led.eol);
    }
  } else {
    led.lines.splice(at, 0, line + led.eol);
  }
  led.liveDirty = true;
  led.sweepClosed();
  return `added ${newN}: ${pyStrip(line)}`;
}

export function cmdNote(led: Ledger, a: Args): string {
  const [loc, ident] = led.find(a.n!, false);
  const lines = loc.kind === "live" ? led.lines : led.doneLines;
  const body = `${splitEol(lines[loc.i]!)[0]} — ${a.text}`;
  checkLen(body, ident);
  led.setLine(loc.i, body, loc.kind);
  if (loc.kind === "live") {
    led.liveDirty = true;
    led.sweepClosed();
  } else {
    led.doneDirty = true;
  }
  return `noted ${ident}: ${pyStrip(body)}`;
}
