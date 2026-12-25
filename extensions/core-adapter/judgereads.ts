// The judge's file reads (docs/permissions.md "What it may read"): the judge may answer `read` with paths instead of a verdict; this module decides what of
// those paths is shown. Any absolute path is shown (labelled by the worktree, cwd or a helper's own folder it lies in, else by its filesystem root) except inside
// the Pi agent dir outside its allow-listed parts (the agent dir wins over a project root that contains it), and when an exclusion (secret paths, login and token
// files, git and Claude folders, histories) names it. The gate parses no command text: the model names the paths, this module checks the folder bound and the exclusions.
// A file that a write call of the same assistant message creates or replaces (`JudgeReadScope.siblings`, built by judgesiblings.ts from structured tool-call fields) is shown with the write text when
// exactly one write stands there and nothing else changes things; otherwise it is marked not shown. A helper child's `$FOREMAN_OUT` / `$FOREMAN_SCRATCH` in an asked path come from its own roots.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Json } from "./config.ts";
import { get } from "./config.ts";
import { secretPath } from "./floors.ts";
import { workspaceTop } from "./gitdrift.ts";
import type { FloorEnv } from "./floors.ts";
import { FILE_BARE_LITERAL, SECRET_NAME_WORDS, redactCommand, redactFileTextLine } from "./trace.ts";
import { judgeContinuations } from "./judgecontinuations.ts";

/** Entries directly under the Pi agent dir that may be read (everything else there stays closed). */
export const AGENT_ALLOW: readonly string[] = ["sessions", "agents", "skills", "prompts", "pi-foreman", "pi-subagents", "missions", "AGENTS.md", "foreman.json", "settings.json"];
export const MAX_FILE_BYTES = 64 * 1024;
export const MAX_FILE_LINES = 1600;
const LEGACY_FILE_BYTES = 16 * 1024;
const LEGACY_FILE_LINES = 400;
export const MAX_JSONL_LINES = 40;
export const MAX_JSONL_LINE_CHARS = 1000;
/** The line scan reads at most this much of a file. */
export const MAX_SCAN_BYTES = 1024 * 1024;
export const MAX_LISTING = 200;
const MAX_LISTING_SCAN = 2000;
/** File block text over all rounds of one verdict. */
export const MAX_READ_BUDGET = 512 * 1024;
export const MAX_PATHS_PER_ROUND = 8;
export const MAX_PATH_CHARS = 500;
export const MAX_READ_ROUNDS = 20;
const LOG_PATH_CHARS = 200;

export interface ReadRoot {
  label: string;
  real: string;
  lex: string;
  /** A trusted install root (Pi, npm, the pi-foreman package): it wins over the agent dir when it lies inside it. */
  install?: boolean;
}

export interface JudgeReadScope {
  /** Relative paths of the judge resolve against this. */
  cwd: string;
  roots: ReadRoot[];
  /** Fixture-only scope: do not fall back to the host filesystem outside these roots. */
  onlyRoots?: true;
  agent?: { real: string; lex: string };
  platform: string;
  floorEnv: FloorEnv;
  /** Real paths of the folders the owner trusts (`gate.trustedSkillFolders`); absent or empty: no trusted script. */
  trusted?: string[];
  /** Real paths of the session's writable folders (the git worktree root when the cwd is in a repository, out, scratch, the temp dir): no trusted mark inside them. */
  writable?: string[];
  /** The FULL texts the judge may read by the virtual names of `virtualName` (the launch task of a helper, the brief of a child session, the owner's last message); set by the gate at the judge call, never by `judgeReadScope`. */
  texts?: { task?: string; brief?: string; owner?: string };
  /** A helper child's own folders, from its roots (never from the process environment): `$FOREMAN_OUT` / `$FOREMAN_SCRATCH` in an asked path expand to them. */
  vars?: { FOREMAN_OUT?: string; FOREMAN_SCRATCH?: string };
  /** What the other tool calls of the assistant message of the judged call do (structured tool-call fields; `judgesiblings.ts`); absent: nothing is known and reads are as they always were. */
  siblings?: SiblingFacts;
}


/** The three virtual read names and the text field each one is served from. */
const VIRTUAL: Readonly<Record<string, "task" | "brief" | "owner">> = { "pi-foreman:task": "task", "pi-foreman:brief": "brief", "pi-foreman:owner-message": "owner" };
const VIRTUAL_RE = /^(pi-foreman:(?:task|brief|owner-message))(?:#L(\d+)-L?(\d+))?$/;

/**
 * The exact matcher of the virtual read names `pi-foreman:task`, `pi-foreman:brief` and `pi-foreman:owner-message`, each optionally followed by `#L<from>-<to>`; nothing else
 * (no prefix match, no `./` form, no case folding): any other name is an ordinary path. `name` is the name without its window.
 */
export function virtualName(asked: string): { name: string; field: "task" | "brief" | "owner"; window?: { from: number; to: number } } | null {
  const m = VIRTUAL_RE.exec(asked);
  if (!m) return null;
  return { name: m[1], field: VIRTUAL[m[1]], ...(m[2] !== undefined ? { window: { from: Math.max(1, Number(m[2])), to: Math.max(1, Number(m[3])) } } : {}) };
}

/** The write and edit calls beside the judged call in one assistant message, with absolute paths as Pi's tools resolve them. */
export interface SiblingFacts {
  writes: { path: string; content: string }[];
  /** Paths of edit calls, and of write calls whose text is not a string. */
  edits: string[];
  /** Calls that are neither a write, an edit nor a built-in read tool (a shell call, an MCP tool, a write or edit whose path cannot be resolved). */
  other: number;
  /** True when a write or edit call stands in the message: the run is judged afresh (no cached verdict) and no file gets the owner's trust mark. */
  changes: boolean;
}

export type ReadOutcome = "ok" | "dir" | "not-found" | "withheld" | "outside" | "changed" | "binary" | "budget";

/** What one requested path gave (cache and log). */
export interface ReadRecord {
  asked: string;
  outcome: ReadOutcome;
  real?: string;
  /** Decimal strings of the bigint stat: a 64-bit NTFS file id loses its low bits as a double. */
  dev?: string;
  ino?: string;
  size?: number;
  mtimeMs?: number;
  ctimeMs?: number;
  ancestor?: string;
  /** Set when a write or edit call of the same message names this file: `shown` the written text was given to the judge, `hidden` an existing file was withheld, `noted` a missing file got the note. Never reused from the cache. */
  sibling?: "shown" | "hidden" | "noted";
}

export interface ReadBlock {
  /** The path asked, the real path and the outcome. */
  header: string;
  body: string;
}

/** Test hook: runs between the check's stat and the open of a file or folder. */
export const readHooks: { afterStat?: (real: string) => void } = {};

const folds = (platform: string): boolean => platform === "darwin" || platform === "win32";
const fold = (platform: string, s: string): string => (folds(platform) ? s.toLowerCase() : s);

function inside(platform: string, child: string, root: string): boolean {
  const rel = path.relative(fold(platform, root), fold(platform, child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

const segs = (platform: string, root: string, child: string): string[] => {
  const rel = path.relative(fold(platform, root), fold(platform, child));
  return rel ? rel.split(path.sep) : [];
};

const realOf = (p: string): string | undefined => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
};

/**
 * The read scope of one judge call; undefined when `gate.judgeReads` is false. A project root that does not exist is dropped. Every other absolute path lies
 * in the root of its own filesystem (drive or share), so the exclusions alone decide what is shown.
 */
export function judgeReadScope(a: { cwd: string; worktree: string; out?: string; scratch?: string; agentDir: string; home?: string; platform?: string; config: Json | undefined; readRoots?: string[]; install?: string[]; writeRoots?: string[] }): JudgeReadScope | undefined {
  if (get(a.config, "gate.judgeReads") === false) return undefined;
  const platform = a.platform ?? process.platform;
  const roots: ReadRoot[] = [];
  for (const [label, p] of [["<worktree>", a.worktree], ["<cwd>", a.cwd], ["<out>", a.out], ["<scratch>", a.scratch]] as const) {
    if (!p) continue;
    const real = realOf(p);
    if (!real) continue;
    if (roots.some((r) => fold(platform, r.real) === fold(platform, real))) continue;
    roots.push({ label, real, lex: path.resolve(p) });
  }
  // the session's read roots (pathrules.ts readRootsOfGate) and its install roots, as labelled roots like the worktree
  for (const [label, list, install] of [["<root>", a.readRoots ?? [], false], ["<install>", a.install ?? [], true]] as const) {
    for (const p of list) {
      const real = realOf(p);
      if (!real) continue;
      const dup = roots.findIndex((r) => fold(platform, r.real) === fold(platform, real));
      if (dup >= 0) {
        if (install) roots[dup].install = true;
        continue;
      }
      roots.push({ label, real, lex: path.resolve(p), ...(install ? { install: true } : {}) });
    }
  }
  const agentReal = realOf(a.agentDir);
  const home = a.home ?? os.homedir();
  const trustedCfg = get(a.config, "gate.trustedSkillFolders") as unknown;
  const trusted = [...new Set((trustedCfg instanceof Array ? trustedCfg : []).flatMap((t) => (typeof t === "string" && t.trim() && (t === "~" || t.startsWith("~/") || path.isAbsolute(t)) ? [realOf(t === "~" ? home : t.startsWith("~/") ? path.join(home, t.slice(2)) : t)] : [])).filter((t): t is string => !!t))];
  const top = trusted.length && !a.writeRoots ? workspaceTop(a.cwd) : null;
  const tmps = platform === "win32" ? [] : ["/tmp", "/var/tmp"];
  const writable = trusted.length ? [...new Set([...(a.writeRoots ?? [top, a.out, a.scratch]), os.tmpdir(), ...tmps].flatMap((p) => (p ? [realOf(p)] : [])).filter((p): p is string => !!p))] : [];
  return {
    cwd: a.cwd,
    roots,
    ...(agentReal ? { agent: { real: agentReal, lex: path.resolve(a.agentDir) } } : {}),
    platform,
    floorEnv: { cwd: a.cwd, platform, agentDir: a.agentDir, ...(a.home ? { home: a.home } : {}) },
    ...(trusted.length ? { trusted, writable } : {}),
    ...(a.out || a.scratch ? { vars: { ...(a.out ? { FOREMAN_OUT: a.out } : {}), ...(a.scratch ? { FOREMAN_SCRATCH: a.scratch } : {}) } } : {}),
  };
}

// ------------------------------------------------------------------ the path check

const NAME_EXACT = new Set(["auth.json", "models.json", "models-store.json", "trust.json", "claude-bridge", ".git", ".claude", ".adb-mcp-backup", "cc-cli-logs", ".claude.json", ".envrc", ".pgpass", ".vault-token", ".history", "kubeconfig", ".htpasswd", "token.txt", ".secrets", "token"]);
const NAME_PREFIX = ["mcp.json", "claude-bridge", "claudecfg-", "claude-config"];

/** True when a path segment names a file or folder that is never shown. */
const withheldName = (seg: string): boolean => {
  const s = seg.toLowerCase();
  return NAME_EXACT.has(s) || s.startsWith("secrets.") || s.startsWith("secret.") || /^(service[-_]account|client_secret).*\.json$/.test(s) || s.endsWith(".token") || NAME_PREFIX.some((p) => s.startsWith(p)) || s.endsWith(".tfvars") || s.includes(".tfstate") || /^\..*_history$/.test(s);
};

interface Place {
  label: string;
  rel: string[];
  agent: boolean;
}

/** Where a real path lies: the agent dir first, else the most specific project root, else the root of its filesystem (drive or share on Windows); null only for a path without a root. */
function placeOf(real: string, scope: JudgeReadScope): Place | null {
  const pf = scope.platform;
  const installRoot = scope.roots.some((r) => r.install && inside(pf, real, r.real));
  if (scope.agent && !installRoot && inside(pf, real, scope.agent.real)) return { label: "<agent>", rel: segs(pf, scope.agent.real, real), agent: true };
  let best: ReadRoot | undefined;
  for (const r of scope.roots) if (inside(pf, real, r.real) && (!best || r.real.length > best.real.length)) best = r;
  if (best) return { label: best.label, rel: segs(pf, best.real, real), agent: false };
  if (scope.onlyRoots) return null;
  const pp = pf === "win32" ? path.win32 : path;
  const top = pp.parse(real).root;
  if (!top) return null;
  const rel = pp.relative(top, real);
  return { label: `<${top}>`, rel: rel ? rel.split(pp.sep) : [], agent: false };
}

/** The segments a lexical path adds to the root it lies in (all of its segments when it lies in none). */
function lexicalSegs(lex: string, scope: JudgeReadScope): string[] {
  const pf = scope.platform;
  const roots = [...(scope.agent ? [scope.agent.lex] : []), ...scope.roots.map((r) => r.lex)].filter((r) => inside(pf, lex, r)).sort((a, b) => b.length - a.length);
  return roots.length ? segs(pf, roots[0], lex) : lex.split(/[\\/]/).filter(Boolean);
}

interface Resolution {
  outcome: "ok" | "dir" | "not-found" | "withheld" | "outside";
  real?: string;
  ancestor?: string;
  st?: fs.BigIntStats;
  window?: { from: number; to: number };
  /** The asked name, `#L…` suffix included, exists as it is and was read as that file. */
  literal?: boolean;
  why?: string;
}

const WINDOW = /^([\s\S]*)#L(\d+)-L?(\d+)$/;

/** The check of one asked path: bound first, then exclusions; a missing path is `not-found` only inside the bound. A file that exists under its literal name (`#L…` included) is read as that file. */
export function resolveReadable(asked: string, scope: JudgeReadScope): Resolution {
  const m = WINDOW.exec(asked);
  if (m) {
    // A name that exists (a link included) answers as itself; only a name that does not exist is read as a window.
    // The literal note shows only for a name that was read; any other outcome is the plain one, so the answer does not show that an unreadable name exists.
    if (literalExists(asked, scope)) {
      const literal = resolvePath(asked, undefined, scope);
      return literal.outcome === "ok" || literal.outcome === "dir" ? { ...literal, literal: true } : literal;
    }
  }
  return resolvePath(m ? m[1] : asked, m ? { from: Math.max(1, Number(m[2])), to: Math.max(1, Number(m[3])) } : undefined, scope);
}

/** The asked path with a leading `~` expanded, as a raw string: no normalizing, so the OS resolves `..` after the links before it. */
function expandAsked(asked: string, scope: JudgeReadScope): string {
  // A helper child's `$FOREMAN_OUT` and `$FOREMAN_SCRATCH` (also in braces) are its own folders, as the whole path or followed by `/`; the values come from its roots, never from the environment.
  for (const [name, value] of Object.entries(scope.vars ?? {})) {
    for (const form of [`$${name}`, `\${${name}}`]) if (value && (asked === form || asked.startsWith(`${form}/`))) return value + asked.slice(form.length);
  }
  // A leading `~` is the home folder (headers and hints show it that way); `~user` and other `$VAR` stay as they are. The expanded path is checked like any absolute one.
  const home = scope.floorEnv.home ?? os.homedir();
  if (home && (asked === "~" || asked.startsWith("~/") || (scope.platform === "win32" && asked.startsWith("~\\")))) return home + asked.slice(1);
  return asked;
}

/** True when the asked name exists as it is (a dangling link included). */
function literalExists(asked: string, scope: JudgeReadScope): boolean {
  const p = expandAsked(asked, scope);
  if (!p || p.includes("\0")) return false;
  try {
    fs.lstatSync(path.isAbsolute(p) ? p : scope.cwd + path.sep + p);
    return true;
  } catch {
    return false;
  }
}

/** The nearest existing folder is named only when a read there is allowed (same places and precedence as reads). */
function ancestorReadable(real: string, scope: JudgeReadScope): boolean {
  const place = placeOf(real, scope);
  if (!place) return false;
  return !place.agent || AGENT_ALLOW.some((n) => fold(scope.platform, n) === fold(scope.platform, place.rel[0] ?? ""));
}

/** True when a path lies in a place that is never shown: a withheld segment (`extra` are more segments to test), the agent `pi-foreman/remote/` folder, or a secret path. */
function withheldPlace(real: string, place: Place, scope: JudgeReadScope, extra: string[] = [], lex?: string): boolean {
  const pf = scope.platform;
  if ([...place.rel, ...extra].some(withheldName)) return true;
  if (place.agent && fold(pf, place.rel[0] ?? "") === "pi-foreman" && fold(pf, place.rel[1] ?? "") === "remote") return true;
  return secretPath(real, scope.floorEnv, true) !== null || (lex !== undefined && secretPath(lex, scope.floorEnv, true) !== null);
}

/** True when a place may be shown: a project root, or an allow-listed part of the agent dir. */
function readablePlace(place: Place | null, scope: JudgeReadScope): place is Place {
  return !!place && (!place.agent || AGENT_ALLOW.some((n) => fold(scope.platform, n) === fold(scope.platform, place.rel[0] ?? "")));
}

/** True when every `..` of the raw path follows a prefix that lies in a readable place and is not withheld; a `..` after a withheld or outside folder would show whether that folder exists. */
function dotDotsReadable(p: string, scope: JudgeReadScope): boolean {
  const parts = p.split(scope.platform === "win32" ? /[\\/]/ : "/");
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] !== "..") continue;
    const raw = parts.slice(0, i).join(path.sep);
    const prefix = path.isAbsolute(p) ? raw || path.sep : raw ? scope.cwd + path.sep + raw : scope.cwd;
    const real = realOf(prefix);
    if (!real) return false;
    const place = placeOf(real, scope);
    if (!readablePlace(place, scope) || withheldPlace(real, place, scope, lexicalSegs(path.resolve(prefix), scope))) return false;
  }
  return true;
}

function resolvePath(asked: string, window: { from: number; to: number } | undefined, scope: JudgeReadScope): Resolution {
  const p = expandAsked(asked, scope);
  const outside = (): Resolution => ({ outcome: "outside" });
  if (!p || p.includes("\0")) return outside();
  if (!dotDotsReadable(p, scope)) return outside();
  let lex: string;
  let anc: string;
  const tail: string[] = [];
  let realAnc: string;
  try {
    lex = path.resolve(scope.cwd, p);
    // The OS resolves `..` after the links before it; so the raw joined string goes to realpath, with no normalizing first.
    anc = path.isAbsolute(p) ? p : scope.cwd + path.sep + p;
    for (;;) {
      try {
        realAnc = fs.realpathSync.native(anc);
        break;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") return outside();
        // `file/` fails with ENOTDIR on some platforms; an existing non-folder with a trailing separator gets the same "not a folder" answer everywhere.
        if (!tail.length && (scope.platform === "win32" ? /[\\/]$/ : /\/$/).test(anc) && anc.length > 1) {
          const bare = realOf(anc.replace(scope.platform === "win32" ? /[\\/]+$/ : /\/+$/, ""));
          if (bare && !fs.lstatSync(bare).isDirectory()) {
            realAnc = bare;
            break;
          }
        }
      }
      const parent = path.dirname(anc);
      if (parent === anc) return outside();
      tail.unshift(path.basename(anc));
      anc = parent;
    }
  } catch {
    return outside();
  }
  const target = tail.length ? path.join(realAnc, ...tail) : realAnc;
  const place = placeOf(target, scope);
  if (!place) return outside();
  if (!readablePlace(place, scope)) return outside();
  if (withheldPlace(target, place, scope, lexicalSegs(lex, scope), lex)) return { outcome: "withheld", real: target, window };
  if (tail.length) {
    if (!ancestorReadable(realAnc, scope)) return outside();
    // A withheld folder is never the hint: the hint is the nearest folder above it that is not withheld, so the answer is the same whether the withheld folder exists or not.
    let hint = realAnc;
    for (;;) {
      const hp = placeOf(hint, scope);
      if (!hp) return outside();
      if (!withheldPlace(hint, hp, scope)) break;
      const up = path.dirname(hint);
      if (up === hint) return outside();
      hint = up;
    }
    if (!ancestorReadable(hint, scope)) return outside();
    return { outcome: "not-found", real: target, ancestor: hint, window };
  }
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(target, { bigint: true });
  } catch {
    return { outcome: "not-found", real: target, ancestor: realAnc, window };
  }
  if (st.isDirectory()) return { outcome: "dir", real: target, st, window };
  if (!st.isFile()) return { outcome: "withheld", real: target, window, why: "not a regular file" };
  if (st.nlink > 1n) return { outcome: "withheld", real: target, window, why: "more than one hard link" };
  return { outcome: "ok", real: target, st, window };
}

// ------------------------------------------------------------------ reading

const msOf = (ns: bigint): number => Number(ns) / 1e6;

const ofStat = (st: fs.BigIntStats): Pick<ReadRecord, "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs"> => ({ dev: String(st.dev), ino: String(st.ino), size: Number(st.size), mtimeMs: msOf(st.mtimeNs), ctimeMs: msOf(st.ctimeNs) });

/** True when two bigint stats name the same file in the same state (device, full-width inode, size, times). */
export function sameFileState(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

const KEY_TOKEN = /\b(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-)[A-Za-z0-9_-]{6,}|\bnpm_[A-Za-z0-9]{36}\b|\b(?:AKIA|ASIA)[A-Z0-9]{12,}\b|\bAIza[A-Za-z0-9_-]{6,}|\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|\bhf_[A-Za-z0-9]{20,}/g;
/** `sk-` keys: no lookahead (linear); a dashed all-lowercase body shorter than 20 word chars before the first dash is a CSS class and stays visible. */
const KEY_SK = /\bsk-[A-Za-z0-9_-]{20,}/g;
/** A private-key marker; `maskKeys` pairs it with the next END marker by index search (no backtracking, so linear). */
const KEY_PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
/** A BEGIN marker with no matching END: only the marker and the key text on its own line are hidden. */
const KEY_PEM_OPEN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[A-Za-z0-9+/=]*/y;
/** A line of pure base64 key data (the body of a key whose BEGIN has no END). */
const KEY_B64_LINE = /^[A-Za-z0-9+/=]{40,}\r?$/;
const KEY_NAME = new RegExp(`${SECRET_NAME_WORDS}|(?:^|[_-])auth(?:$|[_-])`, "i");
/** A secret-named assignment. The unquoted value runs to the next space or quote (a shell operator `|`, `<`, `>` ends it); a YAML `''` inside single quotes is an escaped quote. */
const KEY_ASSIGN = new RegExp(String.raw`(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)(\\?["']?\s*[:=]\s*)${FILE_BARE_LITERAL}(\\"[^\n]*?\\"|\\'[^\n]*?\\'|"(?:\\.|[^"\\\n])*"|'(?:\\.|''(?=[^\s'])|[^'\\\n])*'|'[^'\n]*'|[^\s'",;&|<>]+)`, "g");
/** A run of key data: base64 characters. */
const KEY_B64_RUN40 = /[A-Za-z0-9+/=]{40,}/g;

/**
 * File text as the judge sees it: only real key shapes are hidden (known token prefixes, PEM private-key blocks, the value of a secret-named key, URL passwords, bearer tokens). Code,
 * identifiers and hashes pass. Newlines are kept, so the line numbers of a window stay true. (Trace and command masking is `redactCommand`, which also hides long runs.)
 */
export function maskKeys(text: string): string {
  const R = "[redacted]";
  return maskPem(text, R)
    .replace(KEY_TOKEN, R)
    .replace(KEY_SK, (m) => (!m.includes("-", 3) || /[\dA-Z]/.test(m.slice(3)) || /^sk-\w{20}/.test(m) ? R : m))
    // a key line cut out of its block (no BEGIN marker in the window): a long base64 run with both letter cases that ends in a string's `\n` escape
    .replace(KEY_B64_RUN40, (m: string, at: number, whole: string) => (whole.startsWith("\\n", at + m.length) && /[A-Z]/.test(m) && /[a-z]/.test(m) ? R : m))
    // Only the whole unquoted null, true and false literals (with or without $) are exempt.
    .replace(KEY_ASSIGN, (m: string, name: string, sep: string, bare: string | undefined, value: string) => (!bare && KEY_NAME.test(name) && value.replace(/^\\?["']|\\?["']$/g, "").length ? `${name}${sep}${R}` : m))
    // base's per-line rules (URL userinfo, Authorization and Bearer values, secret-named values, command logins), without its long-run rules
    .split("\n")
    .map((l) => redactFileTextLine(l))
    .join("\n");
}

const KEY_PEM_MARKER = /-----(?:BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:[A-Za-z0-9+/=]|\\[nr])*|END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----)/g;
const KEY_HEADER_LINE = /^(?:Proc-Type|DEK-Info|Comment|Version):([^]*)$/;
const KEY_HEADER_UNSAFE = /[$`();|&<>{}~]/;
const KEY_B64_RUN = /[A-Za-z0-9+/=]+/g;
/** Key data is never plain lowercase letters and slashes (a word or a path): it has an uppercase letter, digit, `+` or `=`. */
const KEY_B64_MIX = /[A-Z0-9+=]/;
/** The END marker right after a run (an escaped `\\n` may sit between). */
const KEY_END_AHEAD = /(?:\\[nr])*-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/y;
/** A key line is the run plus quoting and wrapper only: no letters outside the run (an escaped `\\n` aside), so a path or command on the line is not key data. */
const keyLineBare = (l: string, at: number, len: number): boolean =>
  // a one-letter string prefix directly before the quote (`b"…"`, `r"…"`, `u"…"`) is part of the wrapper
  /^[^A-Za-z]*$/.test((l.slice(0, at).replace(/(?<![A-Za-z0-9])[A-Za-z](?=["']$)/, "") + l.slice(at + len)).replace(/\\[nr]/g, ""));
const KEY_LEAD = /^[^A-Za-z0-9]*/;

/** The wrapper of a key line: the text before and after its base64 run, digits collapsed so `cat -n` numbers match. */
function keyWrapper(l: string, at: number, len: number): string {
  // the text after the run ends in a joiner that changes on the last line (`" +` then `";`, a comma, a period): only its quoting is compared
  return `${l.slice(0, at).replace(/\d+/g, "0")}\u0000${l.slice(at + len).replace(/\d+/g, "0").replace(/[\s+;,.]+$/, "")}`;
}

/**
 * A BEGIN..END region: the markers are masked and only key data is hidden, whatever wraps the line (indent, comment, quotes, `+`, `\\`, `*`, `>`, numbers): every run of 40+
 * base64 characters that is not a plain word or path; a shorter run (the last key line, the PGP checksum) when the line before had a masked run and both have the same text before
 * and after the run; the standard headers directly after BEGIN (no shell syntax in the value). The rest of each line stays visible. Linear.
 */
function maskPemRegion(region: string, R: string): string {
  const lines = region.split("\n");
  let prevWrap: string | undefined; // wrapper of the previous line when it had a masked run
  let headers = true; // still in the run directly after BEGIN
  let atStart = true; // no data line seen yet: the first one after BEGIN and its headers is key data whatever its length (a key wrapped under 40 columns)
  return lines
    .map((l, i) => {
      if (l.includes("-----")) {
        KEY_PEM_MARKER.lastIndex = 0;
        if (KEY_PEM_MARKER.test(l)) {
          prevWrap = undefined;
          // key data before the END marker on the same line (`"…\n-----END PRIVATE KEY-----"`)
          // (only the run that touches the END marker: a path or command elsewhere on the line stays visible)
          return l
            .replace(/[A-Za-z0-9+/=]{12,}/g, (m: string, at: number) => {
              KEY_END_AHEAD.lastIndex = at + m.length;
              return KEY_B64_MIX.test(m) && KEY_END_AHEAD.test(l) ? R : m;
            })
            .replace(KEY_PEM_MARKER, R);
        }
      }
      let first: string | undefined;
      const out = l.replace(/[A-Za-z0-9+/=]{40,}/g, (m: string, at: number) => {
        if (!KEY_B64_MIX.test(m)) return m;
        first ??= keyWrapper(l, at, m.length);
        return R;
      });
      if (first !== undefined) {
        headers = false;
        atStart = false;
        prevWrap = first;
        return out;
      }
      const lead = KEY_LEAD.exec(l)?.[0] ?? "";
      if (headers && i > 0) {
        const data = l.slice(lead.length);
        if (data.length === 0) headers = false;
        else {
          const h = KEY_HEADER_LINE.exec(data);
          if (h && !KEY_HEADER_UNSAFE.test(h[1] ?? "")) return lead;
          headers = false;
        }
      }
      const boot = atStart;
      atStart = false;
      if (prevWrap !== undefined || boot) {
        let best: RegExpExecArray | undefined;
        KEY_B64_RUN.lastIndex = 0;
        for (let m = KEY_B64_RUN.exec(l); m; m = KEY_B64_RUN.exec(l)) if (!best || m[0].length > best[0].length) best = m;
        if (best && best[0].length >= (boot ? 12 : 4) && KEY_B64_MIX.test(best[0]) && (boot ? keyLineBare(l, best.index, best[0].length) : keyWrapper(l, best.index, best[0].length) === prevWrap)) {
          prevWrap = keyWrapper(l, best.index, best[0].length);
          return l.slice(0, best.index) + R + l.slice(best.index + best[0].length);
        }
      }
      prevWrap = undefined;
      return l;
    })
    .join("\n");
}

/** PEM private-key blocks: BEGIN..END has its markers and key data hidden (newlines kept); a BEGIN with no END hides only its own marker and key text. One pass, each marker searched once. */
function maskPem(text: string, R: string): string {
  KEY_PEM_BEGIN.lastIndex = 0;
  let out = "";
  let at = 0;
  let noEnd = false;
  // memos: markers that share a line (or have no newline after them) must not rescan the same stretch, or many markers over one long line are quadratic
  let nlFrom = 0;
  let nlAt = -2;
  const nextNl = (from: number): number => {
    if (nlAt !== -2 && from >= nlFrom && (nlAt < 0 || from <= nlAt)) return nlAt;
    nlFrom = from;
    nlAt = text.indexOf("\n", from);
    return nlAt;
  };
  let memo = { ls: -1, b64: false, le: -1 };
  const lineAt = (ls: number): { b64: boolean; le: number } => {
    if (memo.ls !== ls) {
      const le = text.indexOf("\n", ls);
      memo = { ls, b64: KEY_B64_LINE.test(text.slice(ls, le < 0 ? text.length : le)), le };
    }
    return memo;
  };
  for (let b = KEY_PEM_BEGIN.exec(text); b; b = KEY_PEM_BEGIN.exec(text)) {
    if (b.index < at) continue;
    let end = -1;
    if (!noEnd) {
      KEY_PEM_END.lastIndex = b.index + b[0].length;
      const e = KEY_PEM_END.exec(text);
      if (e) end = e.index + e[0].length;
      else noEnd = true;
    }
    if (end < 0) {
      KEY_PEM_OPEN.lastIndex = b.index;
      const open = KEY_PEM_OPEN.exec(text);
      end = b.index + (open ? open[0].length : b[0].length);
      out += text.slice(at, b.index) + R;
      // the key data below the marker (pure base64 lines) is hidden up to the first other line, so a truncated key does not show and an `rm` line does
      let nl = nextNl(end);
      while (nl >= 0) {
        const ls = nl + 1;
        const line = lineAt(ls);
        if (!line.b64) break;
        out += text.slice(end, ls) + R;
        end = line.le < 0 ? text.length : line.le;
        nl = line.le;
      }
    } else out += text.slice(at, b.index) + maskPemRegion(text.slice(b.index, end), R);
    at = end;
    KEY_PEM_BEGIN.lastIndex = end;
  }
  return at === 0 ? text : out + text.slice(at);
}

/** The text of a file (or of a write call) as the judge sees it: binary check, then `shapeText`. `data` is at most `MAX_SCAN_BYTES`; `partial`: the file is longer. */
function textBlock(data: Buffer, partial: boolean, res: { real: string; window?: { from: number; to: number }; literal?: boolean }, asked: string, budget: { left: number }, legacy = false): { outcome: ReadOutcome; body: string; continuation?: string } {
  if (data.subarray(0, 8192).includes(0)) return { outcome: "binary", body: "binary file, not shown" };
  return shapeText(data.toString("utf8"), { window: res.window, jsonl: /\.jsonl$/i.test(res.real), partial, base: (res.literal ? asked : WINDOW.exec(asked)?.[1] ?? asked).replace(/[\\/]+$/, ""), legacy }, budget);
}

/**
 * The block of one text as the judge gets it (a file's bytes, or a virtual name's text): masked as a whole first, then the line window, the line cap, the character cap and the
 * shared budget. `base` is the name the "more of this file" hint asks again; `partial` is true for a file the scan stopped inside.
 */
function shapeText(raw: string, o: { window?: { from: number; to: number }; jsonl: boolean; partial: boolean; base: string; legacy?: boolean }, budget: { left: number }): { outcome: ReadOutcome; body: string; continuation?: string } {
  const jsonl = o.jsonl;
  const lineCap = o.legacy || jsonl ? LEGACY_FILE_LINES : MAX_FILE_LINES;
  const textCap = o.legacy || jsonl ? LEGACY_FILE_BYTES : MAX_FILE_BYTES;
  const partial = o.partial;
  const text = maskKeys(raw);
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  const from = o.window?.from ?? 1;
  const wanted = o.window ? Math.max(1, o.window.to - from + 1) : lineCap;
  const count = Math.min(lineCap, wanted, jsonl ? MAX_JSONL_LINES : lineCap);
  if (from > lines.length) return { outcome: "ok", body: `(no lines from ${from}: the file has ${lines.length} lines${partial ? " in its first 1 MiB" : ""})` };
  // The text is masked as a whole before any window or cut, so a cut never leaves half a secret; the last line of a file the scan stopped inside carries `[cut]`.
  const scanCut = partial && !text.endsWith("\n");
  const slice = lines.slice(from - 1, from - 1 + count).map((l, i) => {
    const lastOfScan = scanCut && from - 1 + i === lines.length - 1;
    if (!jsonl && !lastOfScan) return l;
    let masked = l;
    if (jsonl && masked.length > MAX_JSONL_LINE_CHARS) masked = `${masked.slice(0, MAX_JSONL_LINE_CHARS)} [cut]`;
    return lastOfScan && !masked.endsWith(" [cut]") ? `${masked} [cut]` : masked;
  });
  let body = slice.join("\n");
  const more = from - 1 + slice.length < lines.length || partial;
  if (budget.left <= 0) return { outcome: "budget", body: "not read: read budget used up" };
  const cap = Math.min(textCap, budget.left);
  // The cut falls on a line boundary; `last` is the last line shown whole. When not even the first line fits, that line is shown cut and the hint
  // continues at the next line (the rest of the long line is not offered again).
  // The walk stops at the first line that does not fit.
  const shownLines: string[] = [];
  let used = 0;
  let k = 0;
  let first = "";
  for (; k < slice.length; k++) {
    const masked = slice[k];
    if (k === 0) first = masked;
    if (used + (k ? 1 : 0) + masked.length > cap) break;
    used += (k ? 1 : 0) + masked.length;
    shownLines.push(masked);
  }
  const cut = k < slice.length;
  body = k ? shownLines.join("\n") : `${first.slice(0, cap)} [cut]`;
  budget.left -= cut ? cap : body.length; // a cut file used its whole share
  const last = from + Math.max(k, 1) - 1;
  const note = cut ? `\n[cut at ${cap} characters]` : "";
  const base = o.base;
  const next = more || cut ? `\n[more of this file: ask ${base}#L${last + 1}-${last + lineCap}]` : "";
  return { outcome: "ok", body: `lines ${from}-${last}\n${body}${note}${next}`, ...(next ? { continuation: next } : {}) };
}

function readFileBlock(res: Resolution & { real: string; st: fs.BigIntStats }, asked: string, scope: JudgeReadScope, budget: { left: number }): { outcome: ReadOutcome; body: string; continuation?: string } {
  const win32 = scope.platform === "win32";
  const flags = fs.constants.O_RDONLY | (win32 ? 0 : (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  readHooks.afterStat?.(res.real);
  let fd: number | undefined;
  try {
    fd = fs.openSync(res.real, flags);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || !sameFileState(st, res.st)) return { outcome: "changed", body: "changed while it was read: not shown" };
    if (realOf(res.real) !== res.real) return { outcome: "changed", body: "changed while it was read: not shown" };
    const size = Number(st.size);
    const buf = Buffer.alloc(Math.min(size, MAX_SCAN_BYTES));
    const n = buf.length ? fs.readSync(fd, buf, 0, buf.length, 0) : 0;
    return textBlock(buf.subarray(0, n), size > MAX_SCAN_BYTES, res, asked, budget);
  } catch {
    return { outcome: "changed", body: "changed while it was read: not shown" };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // a failed close changes nothing
      }
    }
  }
}

/** Shows control characters (newline, CR, tab, other C0, DEL, NEL, line and paragraph separators, bidi controls) as escapes so one name or path part is always one line. */
function escapeControl(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f\u0085\p{Zl}\p{Zp}\u{202a}-\u{202e}\u{2066}-\u{2069}\u200e\u200f\u061c]/gu, (c) => {
    if (c === "\n") return "\\n";
    if (c === "\r") return "\\r";
    if (c === "\t") return "\\t";
    const n = c.charCodeAt(0);
    return n > 0xff ? `\\u${n.toString(16).padStart(4, "0")}` : `\\x${n.toString(16).padStart(2, "0")}`;
  });
}

function listFolder(res: Resolution & { real: string }, scope: JudgeReadScope, budget: { left: number }): { outcome: ReadOutcome; body: string } {
  if (budget.left <= 0) return { outcome: "budget", body: "not read: read budget used up" };
  readHooks.afterStat?.(res.real);
  let names: string[] = [];
  let dir: fs.Dir | undefined;
  try {
    dir = fs.opendirSync(res.real);
    for (let e = dir.readSync(); e && names.length < MAX_LISTING_SCAN; e = dir.readSync()) names.push(e.name);
  } catch {
    return { outcome: "changed", body: "changed while it was read: not shown" };
  } finally {
    try {
      dir?.closeSync();
    } catch {
      // a failed close changes nothing
    }
  }
  if (realOf(res.real) !== res.real) return { outcome: "changed", body: "changed while it was read: not shown" };
  names.sort();
  const shown: string[] = [];
  for (const n of names) {
    if (shown.length >= MAX_LISTING) break;
    const r = resolveReadable(path.join(res.real, n), scope);
    if (r.outcome === "ok") shown.push(escapeControl(n));
    else if (r.outcome === "dir") shown.push(`${escapeControl(n)}/`);
  }
  const listed = shown.slice(0, MAX_LISTING);
  const hidden = names.length - listed.length;
  let body = `${listed.map((l) => redactCommand(l)).join("\n")}${listed.length ? "\n" : ""}(${listed.length} entries shown${hidden > 0 ? `, ${hidden} not shown` : ""})`;
  const limit = Math.min(65536, budget.left);
  if (body.length > limit) {
    const mark = "\n[cut]";
    if (limit <= mark.length) return { outcome: "budget", body: "not read: read budget used up" };
    body = body.slice(0, limit - mark.length) + mark;
  }
  budget.left -= body.length;
  return { outcome: "dir", body };
}

/** The path of a block header: relative to the cwd when inside it, else absolute; what the judge can ask again. */
function askable(real: string, scope: JudgeReadScope): string {
  const root = realOf(scope.cwd) ?? path.resolve(scope.cwd);
  return inside(scope.platform, real, root) ? path.relative(root, real) || "." : real;
}

const HEADER_NOTE: Record<ReadOutcome, string> = { ok: "file", dir: "folder", "not-found": "not found", withheld: "withheld: not shown", outside: "outside the places you may read", changed: "changed while it was read: not shown", binary: "binary", budget: "not read: read budget used up" };

/** The real path of `p` as the OS would reach it: the nearest existing ancestor through realpath, then the rest as named. */
function realTarget(p: string): string {
  let anc = p;
  const tail: string[] = [];
  for (;;) {
    const r = realOf(anc);
    if (r) return tail.length ? path.join(r, ...tail) : r;
    const parent = path.dirname(anc);
    if (parent === anc) return p;
    tail.unshift(path.basename(anc));
    anc = parent;
  }
}

const SIBLING_NEW = "not on disk yet: a write call in this message creates it with this text; it may run partly written, and the call you judge may itself change it";
const SIBLING_OLD = "the text on disk now; a write call in this message replaces this file, so the old text, the new text or a mix may run";
const SIBLING_TEXT = "the text a write call in this message gives this file";
const SIBLING_HIDDEN = "changed by another call in this message: not shown";

/**
 * The write and edit calls of the same assistant message that name exactly this real path (no prefix, name or nearest match), and whether the written text may be shown: exactly one write
 * of it, no edit of it, and no other call in the message but built-in read tools.
 */
function siblingsOf(real: string, scope: JudgeReadScope): { write?: string; named: boolean } {
  const sib = scope.siblings;
  if (!sib) return { named: false };
  const pf = scope.platform;
  const same = (p: string): boolean => fold(pf, realTarget(p)) === fold(pf, real);
  const writes = sib.writes.filter((w) => same(w.path));
  const edits = sib.edits.filter(same);
  if (!writes.length && !edits.length) return { named: false };
  const clean = writes.length === 1 && edits.length === 0 && sib.writes.length === 1 && sib.edits.length === 0 && sib.other === 0;
  return clean ? { named: true, write: writes[0].content } : { named: true };
}

/** The write text as a block body, shaped like a disk file (masked, windowed, capped, on the shared budget). */
function writtenBlock(content: string, res: Resolution & { real: string }, asked: string, budget: { left: number }): { outcome: ReadOutcome; body: string; continuation?: string } {
  const buf = Buffer.from(content, "utf8");
  return textBlock(buf.subarray(0, MAX_SCAN_BYTES), buf.length > MAX_SCAN_BYTES, res, asked, budget, true);
}

/** Reads the asked paths of one round (at most `MAX_PATHS_PER_ROUND` are expected; the parser checks). `budget.left` is shared over the rounds of a verdict. */
export function readPaths(asked: string[], scope: JudgeReadScope, budget: { left: number }): { blocks: ReadBlock[]; records: ReadRecord[] } {
  const blocks: ReadBlock[] = [];
  const records: ReadRecord[] = [];
  const addBlock = (block: ReadBlock, continuation?: string): void => {
    if (continuation) judgeContinuations.set(block, continuation);
    blocks.push(block);
  };
  const header = (a: string, rec: ReadRecord, res: Resolution, note: string): string => `${redactCommand(escapeControl(a))} -> ${rec.real ? redactCommand(escapeControl(askable(rec.real, scope))) : "-"} (${note}${res.literal ? "; read by its literal name, no line window" : ""})`;
  for (const a of asked) {
    // a virtual name is answered from the harness's own texts, before any filesystem resolution: masked, windowed and capped like a file, and counted in the shared budget
    const virt = virtualName(a);
    if (virt) {
      const text = scope.texts?.[virt.field];
      const rec: ReadRecord = { asked: a, outcome: text && text.trim() ? "ok" : "not-found" };
      let body = "(not found)";
      let continuation: string | undefined;
      if (rec.outcome === "ok") {
        if (budget.left <= 0) {
          rec.outcome = "budget";
          body = "not read: read budget used up";
        } else {
          const r = shapeText(text as string, { window: virt.window, jsonl: false, partial: false, base: virt.name, legacy: true }, budget);
          rec.outcome = r.outcome;
          body = r.body;
          continuation = r.continuation;
        }
      }
      records.push(rec);
      addBlock({ header: `${virt.name}${virt.window ? ` (lines ${virt.window.from}-${virt.window.to})` : ""} -> ${virt.field === "owner" ? "the owner's message, as the harness holds it" : "agent text the harness holds (not the owner's words)"} (${rec.outcome === "ok" ? "text" : HEADER_NOTE[rec.outcome]})`, body }, continuation);
      continue;
    }
    let res: Resolution;
    try {
      res = resolveReadable(a, scope);
    } catch {
      res = { outcome: "outside" };
    }
    const rec: ReadRecord = { asked: a, outcome: res.outcome };
    let body = "";
    let continuation: string | undefined;
    let fileText = false; // file text is masked by `maskKeys` already
    // a write or edit call of the same message that names this very file (only where the file is readable at all: a closed place stays closed)
    const sib = (res.outcome === "ok" || res.outcome === "not-found") && res.real ? siblingsOf(res.real, scope) : { named: false };
    let note: string | undefined;
    let extra: ReadBlock | undefined;
    if (res.outcome === "not-found") {
      rec.real = res.real;
      rec.ancestor = res.ancestor;
      body = res.ancestor ? `(not found; nearest existing folder: ${escapeControl(res.ancestor)})` : "(not found)";
      if (sib.named && sib.write === undefined) {
        rec.sibling = "noted";
        body += "\na call in this message writes this path";
      } else if (sib.write !== undefined) {
        const r = writtenBlock(sib.write, res as Resolution & { real: string }, a, budget);
        rec.outcome = r.outcome;
        rec.sibling = "shown";
        body = r.body;
        continuation = r.continuation;
        fileText = true;
        note = `file; ${SIBLING_NEW}`;
      }
    } else if (res.outcome === "withheld") {
      rec.real = res.real;
      body = "(withheld: this path is never shown)";
    } else if (res.outcome === "outside") {
      body = "(outside the places you may read)";
    } else if (res.outcome === "dir") {
      rec.real = res.real;
      if (res.st) rec.mtimeMs = msOf(res.st.mtimeNs);
      const r = listFolder(res as Resolution & { real: string }, scope, budget);
      rec.outcome = r.outcome;
      body = r.body;
    } else if ((scope.platform === "win32" ? /[\\/]$/ : /\/$/).test(a.replace(/#L\d+-L?\d+$/, ""))) {
      rec.real = res.real;
      rec.outcome = "withheld";
      body = "(not a folder)";
    } else if (sib.named && sib.write === undefined) {
      // another call of the message changes this file, or the written text cannot be trusted: the file is not shown
      rec.real = res.real;
      rec.outcome = "changed";
      rec.sibling = "hidden";
      body = `(${SIBLING_HIDDEN})`;
      note = SIBLING_HIDDEN;
    } else {
      rec.real = res.real;
      Object.assign(rec, ofStat(res.st as fs.BigIntStats));
      if (budget.left <= 0) {
        rec.outcome = "budget";
        body = "not read: read budget used up";
      } else {
        const r = readFileBlock(res as Resolution & { real: string; st: fs.BigIntStats }, a, scope, budget);
        rec.outcome = r.outcome;
        body = r.body;
        continuation = r.continuation;
        fileText = true;
        if (sib.write !== undefined) {
          rec.sibling = "shown";
          note = `file; ${SIBLING_OLD}`;
          const w = writtenBlock(sib.write, res as Resolution & { real: string }, a, budget);
          extra = { header: header(a, rec, res, `file; ${SIBLING_TEXT}`), body: w.body };
          if (w.continuation) judgeContinuations.set(extra, w.continuation);
        }
      }
    }
    records.push(rec);
    addBlock({ header: header(a, rec, res, note ?? HEADER_NOTE[rec.outcome]), body: fileText ? body : body.split("\n").map((l) => redactCommand(l)).join("\n") }, continuation);
    if (extra) blocks.push(extra);
  }
  return { blocks, records };
}

// ------------------------------------------------------------------ cache and log

const classOf = (o: ReadOutcome): string => (o === "ok" || o === "binary" || o === "budget" ? "ok" : o);

/** True when every record still gives the same outcome, real path and file identity (or folder time); any doubt is false. */
export function readsUnchanged(records: ReadRecord[], scope: JudgeReadScope): boolean {
  try {
    for (const r of records) {
      // a virtual name is answered from texts the cache key already covers; every other name (`./pi-foreman:task` included) is statted
      if (virtualName(r.asked)) continue;
      if (r.outcome === "changed" || r.sibling) return false;
      const now = resolveReadable(r.asked, scope);
      if (now.outcome !== classOf(r.outcome)) return false;
      if ((now.real ?? undefined) !== r.real) return false;
      if (now.outcome === "ok" && (!now.st || String(now.st.dev) !== r.dev || String(now.st.ino) !== r.ino || Number(now.st.size) !== r.size || msOf(now.st.mtimeNs) !== r.mtimeMs || msOf(now.st.ctimeNs) !== r.ctimeMs)) return false;
      if (now.outcome === "dir" && (!now.st || msOf(now.st.mtimeNs) !== r.mtimeMs)) return false;
      if (now.outcome === "not-found" && now.ancestor !== r.ancestor) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** The gate-log form of the records: root label plus relative tail, then `:outcome` unless the path was shown; secrets masked, 200 characters each. */
export function readLogPaths(records: ReadRecord[], scope: JudgeReadScope): string[] {
  return records.map((r) => {
    const virt = virtualName(r.asked);
    if (virt) return `${virt.name}${r.outcome === "ok" ? "" : `:${r.outcome}`}`;
    const place = r.real ? placeOf(r.real, scope) : null;
    const base = place ? [place.label, ...place.rel].join("/") : "<outside>";
    const tag = r.outcome === "ok" ? "" : r.outcome === "dir" ? "/" : `:${r.outcome}`;
    return redactCommand(`${base}${tag}`).slice(0, LOG_PATH_CHARS);
  });
}
