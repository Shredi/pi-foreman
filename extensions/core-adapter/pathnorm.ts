// R41 gate path normalisation: ONE function (normPath) puts a root and a candidate path into the same comparable long-name form,
// so an 8.3 short spelling (`RUNNER~1`), a different case, a `/` instead of `\` or a drive-less `/tmp` on win32 never hides a root
// match (an allow) nor a floor match (a deny). The resolver is injectable (tests stub it); POSIX keeps lexical resolution plus the
// nearest-existing-parent realpath, case-sensitive and without separator rewriting.
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** realpath of an existing path, null when it does not exist. */
export type Resolver = (p: string) => string | null;

let lookups: Map<string, unknown> | null = null;

/** Run `fn` with the file-system look-ups that go through `memoLookup` answered once per path (one gate call: the file system does not change meanwhile). Nested calls share the cache. */
export function withLookupCache<T>(fn: () => T): T {
  if (lookups) return fn();
  lookups = new Map();
  try {
    return fn();
  } finally {
    lookups = null;
  }
}

/** `look()`, remembered under `key` while a `withLookupCache` scope is open. */
export function memoLookup<T>(key: string, look: () => T): T {
  if (!lookups) return look();
  if (lookups.has(key)) return lookups.get(key) as T;
  const v = look();
  lookups.set(key, v);
  return v;
}

/** No system takes a longer path (Linux 4096 bytes, macOS 1024, Windows 32767 characters). */
const LONGEST_WIN_PATH = 32_767;
const LONGEST_PATH = process.platform === "win32" ? LONGEST_WIN_PATH : 4096;

/** A path that is too long is not looked up or remembered. */
export const nativeResolver: Resolver = (p) =>
  p.length > LONGEST_PATH
    ? null
    : memoLookup(`n:${p}`, () => {
        try {
          return fs.realpathSync.native(p);
        } catch {
          return null;
        }
      });

const px = (platform: string): typeof path.posix => (platform === "win32" ? path.win32 : path.posix);

/** Keep the old walk's look-ups for ordinary paths; at this depth it is bounded. */
const SHALLOW_PATH_PARTS = 32;

/** A proper ancestor of `abs` below which a native disk look-up cannot succeed, and the rest of `abs` as one tail. */
export function firstMissing(abs: string): { head: string; tail: string } | null {
  if (!path.isAbsolute(abs)) return null;
  const win = process.platform === "win32";
  const sep = (c: string): boolean => c === "/" || (win && c === "\\");
  const root = path.parse(abs).root.length;
  let parts = 0;
  for (let i = root; i < abs.length && parts <= SHALLOW_PATH_PARTS; i++) {
    if (!sep(abs[i]) && (i === root || sep(abs[i - 1]))) parts++;
  }
  if (parts <= SHALLOW_PATH_PARTS) return null;
  const darwin = process.platform === "darwin";
  // Dot parts can bring a path back out of a missing prefix; this cut applies to the straight walk only.
  const special = win ? /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/ : darwin ? /(?:^|\/)\.{1,2}(?:\/|$)/ : /(?:^|\/)\.\.(?:\/|$)/;
  if (special.test(abs)) return null;
  let i = root;
  while (i < abs.length && sep(abs[i])) i++;
  let afterFork = false;
  while (i < abs.length) {
    const start = i;
    while (i < abs.length && !sep(abs[i])) i++;
    const partEnd = i;
    while (i + 1 < abs.length && sep(abs[i + 1])) i++;
    if (i + 1 >= abs.length) break;
    // Probe the component, not a trailing slash that would require it to be a directory.
    const prefix = abs.slice(0, partEnd);
    const missing = memoLookup(`m:${prefix}`, () => {
      try {
        fs.lstatSync(prefix);
        return false;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (darwin && code === "ENOTDIR" && abs.slice(start, partEnd) === "..namedfork") return "fork";
        return !win || code === "ENOENT" || code === "ENOTDIR" || code === "ENAMETOOLONG";
      }
    });
    // Darwin can find `rsrc` below an invisible `..namedfork`, but never behind another failed component.
    if (missing && (missing !== "fork" || afterFork)) {
      let end = abs.length;
      while (sep(abs[end - 1])) end--;
      // The last separator of a run is the one dirname removes.
      return { head: abs.slice(0, i), tail: abs.slice(i + 1, end) };
    }
    afterFork = missing === "fork";
    i++;
  }
  return null;
}

/** The native DOS-path walk applies only to deep absolute paths with raw dot parts, not verbatim/device paths. */
export function nativeWinDotPath(platform: string, abs: string): boolean {
  if (platform !== "win32" || process.platform !== "win32" || !path.win32.isAbsolute(abs) || /^[\\/]{2}[?.][\\/]/.test(abs) || abs.includes("\0")) return false;
  if (!/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(abs)) return false;
  const parts = /[^\\/]+/g;
  parts.lastIndex = path.win32.parse(abs).root.length;
  for (let i = 0; i <= SHALLOW_PATH_PARTS; i++) if (!parts.test(abs)) return false;
  return true;
}

export type WinEntry = "missing" | "link" | "other";
export function winEntry(p: string): WinEntry {
  return memoLookup(`wl:${p}`, () => {
    try {
      return fs.lstatSync(p).isSymbolicLink() ? "link" : "other";
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "other";
    }
  });
}

interface WinPrefix { text: string; parent: WinPrefix | null; trailingSlash: boolean }
interface WinLookup { real?: string | null; entry?: WinEntry; linkAt?: string }
interface WinLexPrefix {
  parent: WinLexPrefix | null;
  children?: Map<string, WinLexPrefix>;
  lookups?: WinLookup[];
  ambiguous?: boolean;
  hasAlias?: boolean;
  absent?: boolean;
  possibleParentStep?: boolean;
}

type WinVisit = (end: number, real: string | null, unresolved: WinPrefix | null, linkAt: string | undefined, parentLong: () => string) => boolean | void;

/**
 * Walk the raw dirname prefixes root first (extra separators on the root itself do not name another entry).
 * DOS resolves interior separators and dot steps before opening the path. Share direct look-ups only on the
 * same case-exact component stack, final separator (none, `/` or `\`) and length slot. A plain miss without
 * dot/space aliases can also cut descendants across slots, stopping at a component made of only dots and spaces.
 * Fallback tails are not tied to these slots: extend the last successful raw prefix, even if a later `..`
 * pops a link or a look-up reaches its length limit. Only the exact resolved anchor text can be reused.
 */
export function walkWinDotAncestors(abs: string, real: Resolver, entry: (p: string) => WinEntry, visit?: WinVisit): string {
  const x = path.win32;
  const rootEnd = x.parse(abs).root.length;
  // Bun validates the raw UTF-8 argument. For a leading separator it also encodes the
  // path (with its current volume, if needed) into a wide buffer before DOS normalization.
  const bun = process.versions.bun !== undefined;
  const countBytes = bun && abs.length > LONGEST_WIN_PATH;
  let rawBytes = countBytes ? Buffer.byteLength(abs.slice(0, rootEnd)) : 0;
  let wideLimit = bun && /^[\\/]/.test(abs) ? LONGEST_WIN_PATH : Infinity;
  if (rootEnd === 1 && wideLimit !== Infinity) {
    try { wideLimit -= x.parse(process.cwd()).root.length - 1; } catch { /* No current volume to add. */ }
  }
  // Each length slot holds the three separator spellings. Node namespaces the resolved DOS path
  // regardless of raw length; isolate MAX_PATH for dot/space aliases on other runtimes as well.
  const lengthSlot = (node: WinLexPrefix, end: number, bytes: number): number => {
    if (end >= wideLimit || bytes > 3 * LONGEST_WIN_PATH) return 9;
    if (end > LONGEST_WIN_PATH) return 6;
    return node.hasAlias && end >= 260 ? 3 : 0;
  };
  const words = /[^\\/]+/g;
  words.lastIndex = rootEnd;
  // Only used for a real anchor and its parents. Missing descendants extend this chain without re-normalising it.
  const anchor = (text: string): WinPrefix => {
    let parent: WinPrefix | null | undefined;
    return { text, trailingSlash: text.endsWith("\\"), get parent() {
      if (parent === undefined) {
        const dir = x.dirname(text);
        parent = dir === text ? null : anchor(dir);
      }
      return parent;
    } };
  };
  const anchors = new Map<string, WinPrefix>();
  let lex: WinLexPrefix = { parent: null };
  let lastReal: string | null = null;
  let lastTail: WinPrefix | null = null;
  let priorEnd = rootEnd;
  let part: string | null = null;
  for (let next = words.exec(abs); ; next = words.exec(abs)) {
    const end = part === null ? rootEnd : next ? next.index - 1 : abs.length;
    const raw = abs.slice(0, end);
    if (countBytes) rawBytes += Buffer.byteLength(abs.slice(priorEnd, end));
    const slot = lengthSlot(lex, end, rawBytes);
    const sep = raw.endsWith("\\") ? 1 : raw.endsWith("/") ? 2 : 0;
    const lookups = lex.lookups ??= [];
    const lookup = lookups[slot + sep] ??= {};
    const parent = lex.parent;
    if (parent && !parent.ambiguous && parent.lookups?.[lengthSlot(parent, end, rawBytes)]?.entry === "missing") {
      (lookups[slot] ??= {}).entry = "missing";
      lookup.entry = "missing";
    }
    const belowAbsent = parent?.absent && !lex.possibleParentStep;
    let resolved: string | null = null;
    if (!belowAbsent && lookup.entry !== "missing" && end <= LONGEST_WIN_PATH) {
      if (lookup.real === undefined) lookup.real = real(raw);
      resolved = lookup.real;
    }
    if (!belowAbsent && resolved === null && lookup.entry === undefined && (end <= LONGEST_WIN_PATH || visit)) {
      lookup.entry = entry(raw);
      if (lookup.entry === "link") lookup.linkAt = raw;
    }
    if (!belowAbsent && sep && lookup.entry === "missing" && !lex.ambiguous && next && next[0] !== "." && next[0] !== "..") {
      // A trailing miss doesn't establish that even the entry itself is absent. Probe the plain spelling
      // before cutting a subtree (including one in which every raw ancestor ends in a separator).
      let plainEnd = end;
      while (plainEnd > rootEnd && (abs[plainEnd - 1] === "\\" || abs[plainEnd - 1] === "/")) plainEnd--;
      if (plainEnd > rootEnd && lengthSlot(lex, plainEnd, rawBytes - (end - plainEnd)) === slot) {
        const plain = lookups[slot] ??= {};
        if (plain.real == null && plain.entry === undefined) {
          plain.entry = entry(abs.slice(0, plainEnd));
          if (plain.entry === "link") plain.linkAt = abs.slice(0, plainEnd);
        }
      }
    }
    if (belowAbsent || (!lex.hasAlias && lookups[slot]?.entry === "missing")) lex.absent = true;
    const prevReal = lastReal;
    const prevTail: WinPrefix | null = lastTail;
    const prevEnd = priorEnd;
    lastReal = resolved;
    lastTail = null;
    if (resolved === null) {
      let from: WinPrefix | null = prevTail;
      if (prevReal !== null) {
        from = anchors.get(prevReal) ?? anchor(x.normalize(prevReal));
        anchors.set(prevReal, from);
      }
      if (from && part !== null) {
        lastTail = part === "." ? from : part === ".." ? (from.parent ?? from) : {
          text: from.text + (from.trailingSlash ? "" : "\\") + part, parent: from, trailingSlash: false,
        };
      }
    }
    const stop = visit?.(end, resolved, lastTail, resolved === null ? lookup.linkAt : undefined, () => prevReal === null ? (prevTail?.text ?? abs.slice(0, prevEnd)) : x.normalize(prevReal));
    if (stop || !next) return resolved === null ? (lastTail?.text ?? raw) : x.normalize(resolved);
    priorEnd = end;
    part = next[0];
    if (part === "..") lex = lex.parent ?? lex;
    else if (part !== ".") {
      const children = lex.children ??= new Map();
      let child = children.get(part);
      if (!child) {
        const ambiguous = /[. ]$/.test(part);
        child = { parent: lex, ambiguous, hasAlias: lex.hasAlias || ambiguous, possibleParentStep: ambiguous && !/[^. ]/.test(part) };
        children.set(part, child);
      }
      lex = child;
    }
  }
}

/** `abs` with its deepest existing ancestor through `real` (8.3 names expanded by the native realpath), the missing rest appended. */
export function longForm(platform: string, abs: string, real: Resolver): string {
  const x = px(platform);
  if (real === nativeResolver && nativeWinDotPath(platform, abs)) {
    const r = real(abs);
    return r === null ? walkWinDotAncestors(abs, real, winEntry) : x.normalize(r);
  }
  const cut = platform === process.platform && real === nativeResolver ? firstMissing(abs) : null;
  const tail: string[] = cut ? [cut.tail] : [];
  let e = cut?.head ?? abs;
  for (;;) {
    const r = real(e);
    if (r !== null) return x.join(r, ...tail.reverse());
    const d = x.dirname(e);
    if (d === e) return abs;
    tail.push(x.basename(e));
    e = d;
  }
}

/**
 * The comparable form of `p`: resolved against `base` (so a drive-less `/tmp` gets the same drive as the other side), long name
 * form, and on win32 backslash separators and lower case. Both roots and candidates go through here.
 */
export function normPath(platform: string, p: string, base: string, real: Resolver = nativeResolver): string {
  const x = px(platform);
  const long = longForm(platform, x.resolve(base, p), real);
  return platform === "win32" ? long.replace(/\//g, "\\").toLowerCase() : long;
}

// ------------------------------------------------------------------ win32 8.3 short names

/** A win32 8.3 short name: up to six characters, `~N`, an optional extension of up to three. */
export const SHORT_NAME = /^[^~\\/]{1,6}~[0-9]+(\.[^\\/]{0,3})?$/i;

/**
 * Could the 8.3 short name `short` stand for `long`? Windows builds it from the long name with
 * dots and spaces removed, upper case, `+,;=[]` as `_`: the first six characters (`~1`..`~4`) or
 * two characters plus a 4-hex hash (`~5` on). The extension is not compared (more matches, never fewer).
 */
export function shortNameFits(short: string, long: string): boolean {
  const base = short.slice(0, short.indexOf("~")).toUpperCase();
  const norm = (s: string): string => s.toUpperCase().replace(/[. ]/g, "").replace(/[+,;=[\]]/g, "_");
  const lastDot = long.lastIndexOf(".");
  const forms = [norm(long), ...(lastDot > 0 ? [norm(long.slice(0, lastDot))] : [])];
  return forms.some((f) => f.length > 0 && (f.slice(0, 6) === base || (/^..[0-9A-F]{4}$/.test(base) && f.slice(0, 2) === base.slice(0, 2))));
}

/**
 * The other spellings of the win32 path `p` with each short-name segment replaced by the protected `names` it could abbreviate
 * (the original is not in the result, the separator style of `p` is kept). A short name where no protected name sits, or that fits
 * none, yields nothing; off win32 it is always empty (a file really named `CLAUDE~1` on Linux is an ordinary name).
 */
export function shortNameSpellings(platform: string, p: string, names: readonly string[]): string[] {
  if (platform !== "win32") return [];
  const segs = p.split(/[\\/]/);
  if (!segs.some((s) => SHORT_NAME.test(s))) return [];
  const sep = p.includes("\\") ? "\\" : "/";
  let variants: string[][] = [[]];
  for (const seg of segs) {
    const alts = SHORT_NAME.test(seg) ? [seg, ...names.filter((n) => shortNameFits(seg, n))] : [seg];
    variants = variants.flatMap((v) => alts.map((a) => [...v, a])).slice(0, 64);
  }
  return variants.map((v) => v.join(sep)).filter((v) => v !== p);
}

// ------------------------------------------------------------------ lexical forms (r79: the one place for slash and case rules)

/**
 * `p` with the separators of `platform` unified to `/` (win32 only: backslashes become `/`), runs of `/` collapsed (a UNC `//host` prefix
 * on win32 keeps its two slashes) and a trailing `/` cut (a root such as `/` or `c:/` keeps it). Case is untouched; see `foldCase`.
 */
export function slashForm(platform: string, p: string): string {
  const win = platform === "win32";
  let s = win ? p.replace(/\\/g, "/") : p;
  const unc = win && /^\/\/[^/]/.test(s);
  s = s.replace(/\/{2,}/g, "/");
  if (unc) s = `/${s}`;
  if (s.length > 1 && s.endsWith("/") && !/^[A-Za-z]:\/$/.test(s)) s = s.slice(0, -1);
  return s;
}

/** Case folding of a path: win32 file systems are case-insensitive, POSIX (darwin included) ones are compared as spelled. */
export function foldCase(platform: string, s: string): string {
  return platform === "win32" ? s.toLowerCase() : s;
}

/** The null device: `/dev/null` everywhere, `NUL` (any case) on win32 only (on POSIX `> NUL` creates a file). */
export function nullDevice(platform: string, target: string): boolean {
  return target === "/dev/null" || (platform === "win32" && target.toLowerCase() === "nul");
}

/** `comparable` for permission rules and floors: darwin's default file system is case-insensitive too, so it folds like win32 (the floors' own rule). */
export function comparableFs(platform: string, p: string): string {
  const s = slashForm(platform, p);
  return platform === "win32" || platform === "darwin" ? s.toLowerCase() : s;
}

/** The lexical comparable form of an absolute path: `slashForm` then `foldCase`. */
export function comparable(platform: string, p: string): string {
  return foldCase(platform, slashForm(platform, p));
}

/** Lexical containment: `p` is `root` or below it (both absolute, compared through `comparable`). */
export function lexUnder(platform: string, root: string, p: string): boolean {
  const r = comparable(platform, root);
  const c = comparable(platform, p);
  return c === r || c.startsWith(r.endsWith("/") ? r : `${r}/`);
}

/**
 * A word the shell would tilde-expand: `~` at its start or after `=` / `:` (an assignment-like word). A `~` inside a name (the 8.3 short
 * name `C:/Users/RUNNER~1/x`) is a plain character, so such a path is still a literal word.
 */
export function tildeWord(w: string): boolean {
  return /^~|[=:]~/.test(w);
}

// ------------------------------------------------------------------ the path of a Pi file tool

/** Pi's `normalizeWindowsShellPath` (dist/utils/paths.js): a Git Bash, MSYS, Cygwin or WSL drive path as a Windows path. */
function winShellPath(p: string): string {
  if (!p.startsWith("/") || p.startsWith("//") || p.includes("\\")) return p;
  const m = p.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  return m ? `${m[1].toUpperCase()}:\\${m[2]?.replaceAll("/", "\\") ?? ""}` : p;
}

/** Pi 1.11's `normalizePath` for file tools: Windows drive spelling, tilde expansion, then file URLs. */
function piNormalize(input: string, home: string, platform: string): string {
  const n = platform === "win32" ? winShellPath(input) : input;
  if (n === "~") return home;
  if (n.startsWith("~/") || (platform === "win32" && n.startsWith("~\\"))) return px(platform).join(home, n.slice(2));
  if (n.startsWith("file://")) return fileURLToPath(n);
  return n;
}

/** Pi 1.11's `resolveToCwd`: the path `write` uses and the first path tried by the other file tools. Null where Pi throws. */
export function toolPath(raw: string, cwd: string, home: string, platform: string): string | null {
  try {
    const n = piNormalize(raw, home, platform);
    const base = piNormalize(cwd, home, platform);
    const x = px(platform);
    return x.isAbsolute(n) ? x.resolve(n) : x.resolve(base, n);
  } catch {
    return null;
  }
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

function fileForms(raw: string): string[] {
  const variants = (s: string): string[] => {
    const nfd = s.normalize("NFD");
    return [s, s.replace(/ (AM|PM)\./gi, "\u202F$1."), nfd, s.replace(/'/g, "\u2019"), nfd.replace(/'/g, "\u2019")];
  };
  return [...variants(raw), ...variants(raw.replace(UNICODE_SPACES, " "))];
}

function fileSpellings(raw: string): string[] {
  if (!raw.startsWith("file://")) return fileForms(raw);
  // Vary the decoded URL names in lockstep. Re-encode each one so delimiters and encoded slashes keep their meaning.
  const url = new URL(raw);
  const names = url.pathname.split("/").map((name) => fileForms(decodeURIComponent(name)));
  const changed = new Set([raw]);
  for (let i = 1; i < names[0].length; i++) {
    if (names.every((name) => name[i] === name[0])) continue;
    const variant = new URL(url);
    variant.pathname = names.map((name) => encodeURIComponent(name[i]).replace(/%3A/gi, ":")).join("/");
    changed.add(variant.href);
  }
  return [...changed];
}

/** Pi 1.11's `readCandidates` (dist/core/tools/path-utils.js). Vary only the supplied spelling, without probing which entry exists. */
export function toolPathCandidates(raw: string, cwd: string, home: string, platform: string): string[] | null {
  try {
    const candidates = new Set<string>();
    for (const spelling of fileSpellings(raw)) {
      const p = toolPath(spelling, cwd, home, platform);
      if (p === null) return null;
      candidates.add(p);
    }
    return [...candidates];
  } catch {
    return null;
  }
}

/** `\\?\C:\x` -> `C:\x` (Win32 verbatim prefix); `\\?\UNC\...` is left as is. */
export function stripVerbatim(p: string): string {
  return /^\\\\\?\\(?!UNC\\)/i.test(p) ? p.slice(4) : p;
}

/** Symlinks and short names resolved; a missing tail is kept below its nearest existing ancestor. */
export function realDeep(abs: string): string {
  const tail: string[] = [];
  let cur = stripVerbatim(abs);
  for (let n = 0; n < 128; n++) {
    try {
      let real: string;
      try {
        real = fs.realpathSync.native(cur);
      } catch {
        real = fs.realpathSync(cur);
      }
      real = stripVerbatim(real);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  return abs;
}

/** `p` is `root` or below it, both normalised with `normPath`. */
export function sameOrUnder(platform: string, root: string, p: string, base: string, real: Resolver = nativeResolver): boolean {
  const r = normPath(platform, root, base, real);
  const c = normPath(platform, p, base, real);
  const sep = px(platform).sep;
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
}
