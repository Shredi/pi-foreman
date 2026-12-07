// `foreman parity export` (step N4 of the ts move): the smallest set of recorded calls that still reaches every line the recorded calls
// reach (greedy set cover over the Python replay's line coverage), rewritten so no private text remains and written as test data for the
// ports. Roots become placeholders, user, host, repository, branch, session and mail names become stable made-up names (HMAC under the
// recorder's mask key: the same name on one machine, other names on another), and every rewritten record is replayed once more and dropped when
// the rewrite broke it. A deny list the owner keeps refuses the whole export. Temporary migration tooling (removed with the worker, step 31).
import { createHmac } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { emptyRecord, fromHookRecord, replaceRoots, type ParityRecord, type TmpBase } from "./paritykit.ts";
import { blobsDir, idNoHashOf, listRecords, loadRecordJson, type RecordRef } from "./paritycorpus.ts";
import { moduleData } from "./parity-ports.ts";
import { replayInSandbox, resolveReplayPython, scriptOf } from "./parityreplay.ts";
import { readOutcomes } from "./parityreport.ts";
import type { PythonInfo } from "./python.ts";

/** Names that are public anyway (owner ruling): never replaced. */
export const PUBLIC_NAMES: readonly string[] = ["pi-foreman", "main", "master", "origin"];

type Kind = "user" | "host" | "repo" | "branch" | "session" | "mail";
const PRIORITY: readonly Kind[] = ["user", "host", "repo", "branch", "session", "mail"];
const PLACEHOLDERS = ["HOME", "REPO", "AGENT", "TMP"];
/** Top-level record fields that are never rewritten (no private text; the comparison keys). */
const KEEP = new Set(["v", "module", "scriptHash", "entry", "os", "python", "clock", "flags", "exit", "ms"]);
const NAME_CHAR = "[\\p{L}\\p{N}_-]";
const SHORT = 3;
/** Generic path and branch words that never count as private in the safety net (they appear in every record). */
export const NET_GENERIC: readonly string[] = ["Users", "home", "git", "Documents", "tmp", "var", "private", "src", "main", "master", "origin", "pi-foreman"];

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function mapStrings(v: unknown, f: (s: string) => string): unknown {
  if (typeof v === "string") return f(v);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f));
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, f)]));
  return v;
}

function allStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) allStrings(x, out);
  else if (isObj(v)) for (const [k, x] of Object.entries(v)) {
    out.push(k);
    allStrings(x, out);
  }
  return out;
}

/** A non-UTF-8 blob anywhere in a translated record. */
export function hasBinary(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasBinary);
  if (isObj(v)) return typeof v.b64 === "string" || Object.values(v).some(hasBinary);
  return false;
}

const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const winForm = (p: string): boolean => /^[A-Za-z]:[\\/]/.test(p);
const baseName = (p: string): string => p.split(/[\\/]+/).filter(Boolean).pop() ?? "";

export interface RewriteContext {
  /** The mask key (the pseudonyms are an HMAC under it). */
  key: Buffer;
  hostname: string;
}

export type Rewritten = { ok: true; record: ParityRecord } | { ok: false; reason: "short-name"; kind: Kind } | { ok: false; reason: "private-residue" };

export const pseudonym = (key: Buffer, kind: Kind, original: string): string => {
  const h = createHmac("sha256", key).update(original, "utf8").digest("hex").slice(0, 6);
  return kind === "mail" ? `mail-${h}@example.invalid` : `${kind}-${h}`;
};

/** Root pairs of a record: its spelling, the real-path spelling, the macOS `/private` spelling and, on Windows, both slash forms. */
const winRecord = (r: ParityRecord): boolean => [r.roots.home, r.roots.agentDir, r.roots.repoTop, r.roots.tmp].some(winForm) || r.os === "win32";

function rootPairs(r: ParityRecord): { form: string; repl: string }[] {
  const win = winRecord(r);
  const pairs: { form: string; repl: string }[] = [];
  const seen = new Set<string>();
  const add = (root: string, name: string): void => {
    const form = root.replace(/[\\/]+$/, "");
    if (form.length < 2 || /^[A-Za-z]:$/.test(form)) return;
    const repl = win ? `C:\\${name}` : `/${name}`;
    const forms = new Set<string>([form]);
    try {
      forms.add(fs.realpathSync.native(form));
    } catch {
      // another machine's path
    }
    for (const f of [...forms]) {
      if (f.startsWith("/private/")) forms.add(f.slice("/private".length));
      else if (/^\/(var|tmp|etc)(\/|$)/.test(f)) forms.add(`/private${f}`);
    }
    for (const f of [...forms]) {
      if (win) forms.add(f.replace(/\\/g, "/")).add(f.replace(/\//g, "\\"));
    }
    const put = (form: string, to: string): void => {
      if (seen.has(form)) return;
      seen.add(form);
      pairs.push({ form, repl: to });
    };
    for (const f of forms) {
      const to = win && !f.includes("\\") ? repl.replace(/\\/g, "/") : repl;
      put(f, to);
      // URL spellings: percent-encoded (path and component, either hex case) and `file://`.
      const enc = encodeURI(f);
      if (enc !== f) put(enc, to);
      const comp = encodeURIComponent(f);
      if (comp !== f) {
        put(comp, encodeURIComponent(to));
        put(comp.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()), encodeURIComponent(to));
      }
      const slash = f.replace(/\\/g, "/");
      const lead = slash.startsWith("/") ? "" : "/";
      put(`file://${lead}${slash}`, `file://${lead}${to.replace(/\\/g, "/")}`);
      if (enc !== f) put(`file://${lead}${encodeURI(slash)}`, `file://${lead}${to.replace(/\\/g, "/")}`);
    }
  };
  add(r.roots.repoTop, "REPO");
  add(r.roots.agentDir, "AGENT");
  add(r.roots.home, "HOME");
  add(r.roots.tmp, "TMP");
  return pairs;
}

/** Pi's session folder name of a path (session-manager: the leading separator dropped, every `/`, `\\` and `:` turned into `-`). */
const piSessionForm = (p: string): string => p.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");

/** Session-folder pairs of the roots: `--<form of the root>` followed by `-`, answered with the form of the root's placeholder, whatever characters the names hold. */
function sessionPairs(r: ParityRecord): { form: string; repl: string }[] {
  const win = winRecord(r);
  const holder = (name: string): string => (win ? `C:\\${name}` : `/${name}`);
  const roots: [string, string][] = [
    [r.roots.repoTop, "REPO"],
    [r.roots.agentDir, "AGENT"],
    [r.roots.home, "HOME"],
    [r.roots.tmp, "TMP"],
  ];
  const under = (c: string): boolean => roots.some(([x]) => x && (c === x || c.startsWith(x.replace(/[\\/]+$/, "") + "/") || c.startsWith(x.replace(/[\\/]+$/, "") + "\\")));
  for (const c of [r.roots.cwd, r.cwd]) if (c && !under(c)) roots.push([c, "CWD"]);
  const out: { form: string; repl: string }[] = [];
  for (const [root, name] of roots) {
    const t = root.replace(/[\\/]+$/, "");
    if (t.length < 2 || /^[A-Za-z]:$/.test(t)) continue;
    const forms = new Set<string>([t]);
    if (/^\/(var|tmp|etc)(\/|$)/.test(t)) forms.add(`/private${t}`);
    if (t.startsWith("/private/")) forms.add(t.slice("/private".length));
    for (const f of forms) out.push({ form: `--${piSessionForm(f)}`, repl: `--${piSessionForm(holder(name))}` });
  }
  return out.sort((a, b) => b.form.length - a.form.length);
}

/** A folder directly below `<agent dir>/sessions/` (`--<cwd form>--`, in any spelling of the separators) is replaced as a whole: the same folder, the same name. */
const SESSION_FOLDER = /(sessions(?:\\{1,4}|\/|%2[fF]|%5[cC]))(--[^\\/]*?--)(?=[\\/]|%2[fF]|%5[cC]|$|["'])/giu;
const sessionFolders = (s: string, key: Buffer, ci: boolean): string => {
  if (!/sessions/i.test(s)) return s;
  return s.replace(SESSION_FOLDER, (_m, pre: string, name: string) => {
    let n = name;
    try {
      n = decodeURIComponent(name);
    } catch {
      // keep the spelling
    }
    const h = createHmac("sha256", key).update(ci ? n.toLowerCase() : n, "utf8").digest("hex").slice(0, 12);
    return `${pre}--session-${h}--`;
  });
};

const sessionRoots = (s: string, pairs: readonly { form: string; repl: string }[], ci: boolean): string => {
  if (pairs.length === 0 || !s.includes("--")) return s;
  const re = new RegExp(`(${pairs.map((p) => escRe(p.form)).join("|")})(?=-)`, ci ? "giu" : "gu");
  const lc = (x: string): string => (ci ? x.toLowerCase() : x);
  return s.replace(re, (m) => pairs.find((p) => lc(p.form) === lc(m))?.repl ?? m);
};

const gitSub = (argv: string[]): { sub: string; rest: string[] } | undefined => {
  if (!/^git(\.exe)?$/i.test(baseName(argv[0] ?? ""))) return undefined;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-C" || a === "-c") i++;
    else if (!a.startsWith("-")) return { sub: a, rest: argv.slice(i + 1) };
  }
  return undefined;
};

const urlPieces = (url: string): string[] => {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/[^/]*\/|[^@\s/]+@[^:\s/]+:|)(.*)$/i.exec(url);
  return (m?.[1] ?? "").split("/").filter(Boolean).map((s) => s.replace(/\.git$/, ""));
};

/** The branch name of a ref (`refs/heads/x`, `refs/remotes/origin/x`, `origin/x` -> `x`): the prefixes are public. */
const branchName = (name: string): string => name.replace(/^refs\/(?:heads|remotes\/[^/]+)\//, "").replace(/^origin\//, "");

/**
 * The net's views of a string: for the text as written and with JSON `\\uXXXX` escapes (surrogate pairs too), doubled backslashes and percent escapes decoded,
 * each in Unicode NFC and NFKC, case-folded: `raw` (the folded text) and `norm` (every run of non-letters and non-digits as one space, padded with one
 * space at each end). A name matches when its raw form is a substring of a raw view or its norm form sits between separators in a norm view.
 */
function netViews(s: string): { raw: string; norm: string }[] {
  const pct = (t: string): string => t.replace(/(?:%[0-9a-fA-F]{2})+/g, (m) => { try { return decodeURIComponent(m); } catch { return m; } });
  const unesc = (t: string): string =>
    t.replace(/\\u([0-9a-fA-F]{4})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))).replace(/\\\\/g, "\\");
  let d = s;
  for (let i = 0; i < 3; i++) d = pct(unesc(d));
  const out: { raw: string; norm: string }[] = [];
  for (const t of [s, d]) for (const f of ["NFC", "NFKC"] as const) {
    const raw = t.normalize(f).toLowerCase();
    out.push({ raw, norm: ` ${raw.replace(/[^\p{L}\p{N}]+/gu, " ").trim()} ` });
  }
  return out;
}

/** Branch prefixes that carry no private text (`round/<topic>`, `feature/<topic>`). */
const BRANCH_PREFIXES: readonly string[] = ["round", "feature", "feat", "fix", "bugfix", "hotfix", "release", "chore", "docs", "test", "refactor", "wip", "dependabot", "renovate"];
/** The topic parts of a branch name: every `/`-segment and the part after the first `/`, minus the generic words (a name without `/` is only ever a whole name). */
export function branchTopics(branch: string): string[] {
  const segs = branch.split("/").filter(Boolean);
  if (segs.length < 2) return [];
  const all = [...segs.filter((x) => x.length >= SHORT), ...(segs.length > 2 ? [segs.slice(1).join("/")] : [])];
  return [...new Set(all)].filter((x) => !BRANCH_PREFIXES.includes(x) && !NET_GENERIC.includes(x) && !PUBLIC_NAMES.includes(x));
}

/** Hosts that are public and never private on their own. */
const PUBLIC_HOSTS: readonly string[] = ["github.com", "gitlab.com", "bitbucket.org"];
/** Host, organisation, repository and logins in the output of `gh` and of `git config --get remote.<x>.url`. */
function addForge(out: string, add: (s: string, kind: Kind) => void): void {
  for (const t of out.split(/[\s"',]+/)) {
    const u = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.*)$/i.exec(t) ?? /^[^@\s/]+@([^:\s/]+):(.*)$/.exec(t);
    if (!u) continue;
    add(t, "repo");
    if (!PUBLIC_HOSTS.includes(u[1]!.toLowerCase())) add(u[1]!, "repo");
    for (const piece of (u[2] ?? "").split("/").filter(Boolean).slice(0, 2).map((x) => x.replace(/\.git$/, ""))) add(piece, "repo");
  }
  for (const m of out.matchAll(/"login"\s*:\s*"([^"]+)"/g)) add(m[1]!, "user");
  for (const m of out.matchAll(/^(?:author|assignees|reviewers|participants|commenters)\s*:?[ \t]*(.*)$/gim)) {
    for (const n of (m[1] ?? "").split(/[\s,]+/)) if (/^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/.test(n)) add(n, "user");
  }
}

/** The private strings of a record whose roots are already placeholders, with their kind; `topics` gets the branch-topic names. */
function privateStrings(orig: ParityRecord, r1: ParityRecord, hostname: string, core: Set<string>, topics: Set<string>): Map<string, Kind> {
  const found = new Map<string, Kind>();
  const add = (s: string, kind: Kind, isCore = false): void => {
    const t = s.trim();
    // a Windows record is case-insensitive: a folder named `home` is the placeholder `HOME` there
    if (!t || PUBLIC_NAMES.includes(t) || t === "HEAD" || PLACEHOLDERS.includes(winRecord(orig) ? t.toUpperCase() : t)) return;
    if (isCore) core.add(t);
    const old = found.get(t);
    if (!old || PRIORITY.indexOf(kind) < PRIORITY.indexOf(old)) found.set(t, kind);
  };
  add(baseName(orig.roots.home), "user", true);
  add(baseName(orig.roots.repoTop), "repo", true);
  // Worktree layout: `<repo>.worktrees/<branch>` and the main checkout (git's common dir, when a child recorded it).
  const parent = baseName(orig.roots.repoTop.replace(/[\\/][^\\/]*[\\/]*$/, ""));
  if (parent.endsWith(".worktrees")) {
    add(parent, "repo", true);
    add(parent.replace(/\.worktrees$/, ""), "repo", true);
  }
  for (const c of r1.children) {
    if (!/^git(\.exe)?$/i.test(baseName(c.argv[0] ?? "")) || !c.argv.includes("--git-common-dir") || typeof c.stdout !== "string") continue;
    for (const l of c.stdout.split("\n")) {
      const d = l.trim().replace(/[\\/]+$/, "");
      if (/[\\/]\.git$/.test(d)) add(baseName(d.replace(/[\\/]\.git$/, "")), "repo", true);
    }
  }
  add(hostname, "host", true);
  add(hostname.split(".")[0] ?? "", "host", true);
  const outside = (p: string): string[] => (/^(?:[A-Za-z]:)?[\\/](?:HOME|REPO|AGENT|TMP)(?:[\\/]|$)/.test(p) ? [] : p.split(/[\\/]+/).filter((c) => c && !/^[A-Za-z]:$/.test(c)));
  for (const p of [r1.cwd, r1.roots.cwd, r1.roots.repoTop]) for (const c of outside(p)) add(c, "repo");
  for (const [k, v] of Object.entries(r1.env)) if (/SESSION/i.test(k)) add(v, "session");
  for (const c of r1.children) {
    const out = [typeof c.stdout === "string" ? c.stdout : "", typeof c.stderr === "string" ? c.stderr : ""].join("\n");
    if (/^gh(\.exe)?$/i.test(baseName(c.argv[0] ?? ""))) {
      addForge(out, add);
      continue;
    }
    const g = gitSub(c.argv);
    if (!g) continue;
    if (g.sub === "config" && g.rest.some((a) => /^remote\.[^.]+\.(?:push)?url$/i.test(a))) {
      addForge(out, add);
    } else if (g.sub === "remote" || g.sub === "ls-remote") {
      addForge([out, ...g.rest].join("\n"), add);
      for (const t of [...out.split(/\s+/), ...g.rest]) {
        if (!t || t.startsWith("(") || t.startsWith("-") || !/[:/@]/.test(t) || /^(?:[A-Za-z]:)?[\\/](?:HOME|REPO|AGENT|TMP)(?:[\\/]|$)/.test(t)) continue;
        add(t, "repo");
        for (const piece of urlPieces(t)) add(piece, "repo");
      }
    } else if (g.sub === "branch" || g.sub === "symbolic-ref" || (g.sub === "rev-parse" && g.rest.some((a) => a === "--abbrev-ref" || a === "--symbolic-full-name"))) {
      const names = [...g.rest.filter((a) => !a.startsWith("-")), ...out.split("\n").map((l) => l.replace(/^[*+]?\s+/, "").trim().split(/\s+/)[0] ?? "")];
      for (const n of names) {
        if (!n || n.startsWith("(") || n === "HEAD") continue;
        add(branchName(n), "branch");
        for (const t of branchTopics(branchName(n))) {
          add(t, "branch");
          topics.add(t);
        }
      }
    }
  }
  const mails = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
  for (const s of allStrings(r1)) for (const m of s.match(mails) ?? []) if (!/^git@/i.test(m)) add(m, "mail");
  return found;
}

/** Roots to placeholders, then names to made-up names; whole names only (a match must not touch a letter, digit, `_` or `-`). */
export function rewriteRecord(record: ParityRecord, ctx: RewriteContext): Rewritten {
  const orig0 = record;
  const pairs = rootPairs(record);
  const top = (f: (s: string) => string): ParityRecord =>
    Object.fromEntries(Object.entries(record).map(([k, v]) => [k, KEEP.has(k) ? v : mapStrings(v, f)])) as unknown as ParityRecord;
  const sess = sessionPairs(record);
  // The made-up-name swap below handles a session folder whose name is made of plain name characters; a folder name with spaces, `+`, `@` and so on is
  // caught afterwards by the root's own session form (`--Users-<name>-...` -> `--HOME-...`), so it needs no knowledge of the characters.
  const ci = winRecord(record);
  const r1 = top((s) => replaceRoots(sessionFolders(s, ctx.key, ci), pairs));
  const core = new Set<string>();
  const topics = new Set<string>();
  const names = privateStrings(record, r1, ctx.hostname, core, topics);
  const lc = (x: string): string => (ci ? x.toLowerCase() : x);
  const flags = ci ? "giu" : "gu";
  const edge = (alts: string[], chars: string = NAME_CHAR): RegExp => new RegExp(`(?<!${chars})(?:${alts.map(escRe).join("|")})(?!${chars})`, flags);
  // Pi names a session folder after the working directory with every separator turned into "-" (`--Users-<user>-Documents-git-<repo>--`,
  // `C--Users-...` on Windows): inside such a token "-" separates names, so user, host and repository names are cut out there.
  const SESSION_TOKEN = /(?<![\p{L}\p{N}_-])(?:[A-Za-z]--|--)[\p{L}\p{N}_.~-]*?--(?![\p{L}\p{N}_-])/gu;
  const HYPHEN_OK = "[\\p{L}\\p{N}_]";
  const pathKind = (k: Kind | undefined): boolean => k === "user" || k === "host" || k === "repo";
  const strings = allStrings(r1);
  const tokens = strings.flatMap((s) => s.match(SESSION_TOKEN) ?? []);
  for (const [name, kind] of [...names]) {
    if (name.length >= SHORT) continue;
    names.delete(name);
    const re = new RegExp(edge([name]).source, ci ? "iu" : "u");
    const reTok = new RegExp(edge([name], HYPHEN_OK).source, ci ? "iu" : "u");
    if (strings.some((s) => re.test(s)) || (pathKind(kind) && tokens.some((t) => reTok.test(t)))) return { ok: false, reason: "short-name", kind };
  }
  // The safety net: whatever the rewrite did, a record that still holds a private string (plain substring, any case) is not exported. The set is every
  // name the rewrite knows (every key of `names`, at least SHORT long, so the shorter ones already refused the export) minus a fixed list of generic
  // path words, the original root strings, the Windows 8.3 short form of each root's folder name and the `+`, `%20` and `\ ` spellings of a name with a space.
  const rootNames = [orig0.roots.home, orig0.roots.repoTop, orig0.roots.agentDir, orig0.roots.tmp, orig0.roots.cwd].map(baseName);
  // Windows short (8.3) form of a folder name: base = the part before the last dot (spaces, dots and invalid characters removed, upper case), its first
  // 6 characters + `~1`..`~9`, plus (when the name has a dot) the first 3 characters after the last dot.
  const short83 = (n: string): string[] => {
    if (!/[.\s]/.test(n) && n.length <= 8) return [];
    const dot = n.lastIndexOf(".");
    const clean = (x: string): string => x.replace(/[\s."/\\[\]:;=,+*?<>|]/g, "").toUpperCase();
    const stem = clean(dot > 0 ? n.slice(0, dot) : n).slice(0, 6);
    const ext = dot > 0 ? clean(n.slice(dot + 1)).slice(0, 3) : "";
    return stem ? [1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => `${stem}~${i}${ext ? `.${ext}` : ""}`) : [];
  };
  const named = [...names.keys(), ...core].filter((n) => !NET_GENERIC.includes(n));
  const spaced = named.filter((n) => /\s/.test(n)).flatMap((n) => [n.replace(/\s+/g, "+"), n.replace(/\s/g, "%20"), n.replace(/\s/g, "\\ ")]);
  const originals = pairs.map((p) => p.form).filter((f) => /^(?:file:\/\/|%2[fF]|\/|[A-Za-z]:[\\/])/.test(f));
  const privates = [...new Set([...named, ...spaced, ...[...rootNames, ...named].filter((n) => !NET_GENERIC.includes(n)).flatMap(short83), ...originals])].filter((x) => x.length >= SHORT);
  // Only the placeholder roots as emitted (`/HOME`, `C:\HOME`, `C:/HOME`, `\HOME`, their percent-encoded and `--HOME-` session forms) are not data; the bare words stay.
  const PH = "(?:HOME|REPO|AGENT|TMP|CWD)";
  const PLACE = new RegExp(
    `(?:(?:[A-Za-z]:|[A-Za-z]%3[aA])?(?:[\\\\/]|%2[fF]|%5[cC])${PH}(?![\\p{L}\\p{N}_])(?!-[\\p{L}\\p{N}_])|(?<![\\p{L}\\p{N}_-])(?:[A-Za-z]-)?--${PH}(?![\\p{L}\\p{N}_]))`,
    "gu",
  );
  // the schema keys (top-level fields, the `roots` fields and `cwd`) are not data; every other key (env names, listing names) is
  const schema = new Set([...Object.keys(emptyRecord()), ...Object.keys(emptyRecord().roots), "cwd"]);
  const dataStrings = (v: unknown, out: string[] = []): string[] => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) for (const x of v) dataStrings(x, out);
    else if (isObj(v)) for (const [k, x] of Object.entries(v)) {
      if (!schema.has(k)) out.push(k);
      dataStrings(x, out);
    }
    return out;
  };
  const net = (rec: ParityRecord): Rewritten => {
    const made = new Set<string>();
    for (const n of names.keys()) made.add(pseudonym(ctx.key, names.get(n) ?? "repo", n));
    // the schema keys of `roots` (home, cwd, ...) are not data
    let hay = dataStrings(rec).join("\n").replace(/--session-[0-9a-f]{12}--/g, "").replace(PLACE, "");
    for (const m of made) hay = hay.split(m).join("");
    const hit = netViews(hay);
    return privates.some((x) => netViews(x).some((n) => hit.some((h) => h.raw.includes(n.raw) || (n.norm.trim() !== "" && h.norm.includes(n.norm)))))
      ? { ok: false, reason: "private-residue" }
      : { ok: true, record: rec };
  };
  if (names.size === 0) return net(top((s) => sessionRoots(replaceRoots(sessionFolders(s, ctx.key, ci), pairs), sess, ci)));
  // Every spelling of a name (plain, percent-encoded) -> the name; a match is answered with the name's made-up name.
  const table = new Map<string, string>();
  for (const n of names.keys()) {
    table.set(lc(n), n);
    const enc = encodeURIComponent(n);
    if (enc !== n) table.set(lc(enc), n);
  }
  const forms = [...table.keys()].sort((a, b) => b.length - a.length);
  const re = edge(forms);
  // A branch topic is also a name inside the harness's own spellings (`LEDGER-<topic>.md`, `plan-<topic>.md`, `result-<topic>`, a worktree folder): bounded by non-alphanumerics only.
  const topicForms = forms.filter((f) => topics.has(table.get(f)!));
  const reTopic = topicForms.length > 0 ? edge(topicForms, "[\\p{L}\\p{N}]") : undefined;
  const pathForms = forms.filter((f) => pathKind(names.get(table.get(f)!)));
  const reTok = pathForms.length > 0 ? edge(pathForms, HYPHEN_OK) : undefined;
  const pseudo = (m: string): string => {
    const orig = table.get(lc(m)) ?? m;
    return pseudonym(ctx.key, names.get(orig) ?? "repo", orig);
  };
  const swap = (s: string): string => {
    const t = reTok ? s.replace(SESSION_TOKEN, (tok) => tok.replace(reTok, pseudo)) : s;
    const u = t.replace(re, pseudo);
    return reTopic ? u.replace(reTopic, pseudo) : u;
  };
  return net(top((s) => sessionRoots(swap(replaceRoots(sessionFolders(s, ctx.key, ci), pairs)), sess, ci)));
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Greedy set cover
// ---------------------------------------------------------------------------------------------------------------------------------

export interface CoverItem {
  id: string;
  lines: ReadonlySet<string>;
  /** Tie-break: the smaller record wins. */
  size: number;
}

/** The next item that adds the most lines not yet covered (ties: smaller size, then id); undefined when none adds a line. */
export function pickNext<T extends CoverItem>(items: readonly T[], covered: ReadonlySet<string>): T | undefined {
  let best: T | undefined;
  let bestGain = 0;
  for (const it of items) {
    let gain = 0;
    for (const l of it.lines) if (!covered.has(l)) gain++;
    if (gain === 0) continue;
    if (!best || gain > bestGain || (gain === bestGain && (it.size < best.size || (it.size === best.size && it.id < best.id)))) {
      best = it;
      bestGain = gain;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The export
// ---------------------------------------------------------------------------------------------------------------------------------

export interface ExportInput {
  parityDir: string;
  module: string;
  outDir: string;
  python?: PythonInfo | null;
  dataDir?: string;
  hook?: string;
  script?: string;
  timeoutMs?: number;
  hostname?: string;
  /** A folder for the sandboxes (default: the system temp folder). */
  tmpBase?: string;
}

export interface ExportSummary {
  candidates: number;
  binary: number;
  unfaithfulNow: number;
  dropped: number;
  written: number;
  lines: number;
  coveredLines: number;
  /** Id prefixes of the records dropped for holding a private string after the rewrite. */
  privateResidue: string[];
}

export type ExportResult = { code: 0; files: string[]; summary: ExportSummary; message: string } | { code: 1 | 3; message: string };

const folderBase = (dir: string): TmpBase => ({
  make: (prefix) => fs.mkdtempSync(path.join(dir, prefix)),
  remove: (d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }),
});

/** The deny list: one string per line (blank lines skipped), with its 1-based line numbers. */
function readDeny(parityDir: string): { text: string; line: number }[] {
  let raw = "";
  try {
    raw = fs.readFileSync(path.join(parityDir, "export-deny.txt"), "utf8");
  } catch {
    return [];
  }
  return raw
    .split(/\r?\n/)
    .map((t, i) => ({ text: t.trim().toLowerCase(), line: i + 1 }))
    .filter((d) => d.text !== "");
}

export function denyHit(record: ParityRecord, deny: readonly { text: string; line: number }[]): number | undefined {
  if (deny.length === 0) return undefined;
  const hay = `${JSON.stringify(record)}\n${allStrings(record).join("\n")}`.toLowerCase();
  return deny.find((d) => hay.includes(d.text))?.line;
}

async function coverOf(file: string): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    for (const [f, lines] of Object.entries(j)) if (Array.isArray(lines)) for (const l of lines) out.add(`${f}:${String(l)}`);
  } catch {
    // no coverage came back
  }
  return out;
}

/** Writes nothing unless it returns code 0. */
export async function exportCorpus(i: ExportInput): Promise<ExportResult> {
  let key: Buffer;
  try {
    key = fs.readFileSync(path.join(i.parityDir, "mask.key"));
    if (key.length < 32) throw new Error("short");
  } catch {
    return { code: 1, message: "export needs the recorder's mask key (parity/mask.key): nothing recorded yet" };
  }
  const python = i.python === undefined ? await resolveReplayPython() : i.python;
  if (!python) return { code: 1, message: "export needs a Python interpreter" };
  const script = i.script ?? scriptOf(i.module);
  if (!script) return { code: 1, message: `no harness script for module ${i.module}` };
  const data = moduleData(i.module, i.dataDir);
  const deny = readDeny(i.parityDir);
  const ctx: RewriteContext = { key, hostname: i.hostname ?? os.hostname() };
  const work = fs.mkdtempSync(path.join(i.tmpBase ?? os.tmpdir(), "pf-export-"));
  const base = folderBase(work);
  const summary: ExportSummary = { candidates: 0, binary: 0, unfaithfulNow: 0, dropped: 0, written: 0, lines: 0, coveredLines: 0, privateResidue: [] };
  try {
    // Candidates: faithful by the latest outcome, unmasked, uncapped, not network, no binary blob; one per call (the newest of equal calls).
    const latest = new Map<string, boolean>();
    for (const o of readOutcomes(i.parityDir, i.module).sort((a, b) => (a.at < b.at ? -1 : 1))) latest.set(o.id, o.faithful);
    const byCall = new Map<string, { ref: RecordRef; record: ParityRecord }>();
    for (const ref of listRecords(i.parityDir, i.module)) {
      if (latest.get(ref.id) !== true) continue;
      const json = loadRecordJson(i.parityDir, ref);
      if (json === undefined) continue;
      const h = fromHookRecord(json, blobsDir(i.parityDir));
      const f = h.record.flags2;
      if (h.skip || f.masked || f.capped || f.network || f.interactive || f.detached) continue;
      if (hasBinary(h.record)) {
        summary.binary++;
        continue;
      }
      byCall.set(idNoHashOf(json), { ref, record: h.record });
    }
    summary.candidates = byCall.size;
    const items: CoverItem[] = [];
    let n = 0;
    for (const [call, c] of byCall) {
      const coverFile = path.join(work, `cover-${n++}.json`);
      const rep = await replayInSandbox({ record: c.record, base, python, script, data, coverFile, hook: i.hook, timeoutMs: i.timeoutMs });
      rep.sandbox.remove();
      if (!rep.verdict.faithful) {
        summary.unfaithfulNow++;
        continue;
      }
      items.push({ id: call, lines: await coverOf(coverFile), size: JSON.stringify(c.record).length });
    }
    const all = new Set<string>();
    for (const it of items) for (const l of it.lines) all.add(l);
    summary.lines = all.size;
    const covered = new Set<string>();
    const left = [...items];
    const chosen: { call: string; record: ParityRecord }[] = [];
    for (let it = pickNext(left, covered); it; it = pickNext(left, covered)) {
      left.splice(left.indexOf(it), 1);
      const c = byCall.get(it.id)!;
      const rw = rewriteRecord(c.record, ctx);
      if (!rw.ok && rw.reason === "private-residue") {
        summary.privateResidue.push(c.ref.id.slice(0, 8));
        continue;
      }
      if (!rw.ok) return { code: 3, message: `export refused: a ${rw.kind} name shorter than ${SHORT} characters occurs in record ${c.ref.id}; nothing written` };
      const hit = denyHit(rw.record, deny);
      if (hit !== undefined) return { code: 3, message: `export refused: record ${c.ref.id} still holds the entry on line ${hit} of export-deny.txt; nothing written` };
      const rep = await replayInSandbox({ record: rw.record, base, python, script, data, hook: i.hook, timeoutMs: i.timeoutMs });
      rep.sandbox.remove();
      if (!rep.verdict.faithful) {
        summary.dropped++;
        continue;
      }
      for (const l of it.lines) covered.add(l);
      chosen.push({ call: it.id, record: rw.record });
    }
    summary.coveredLines = covered.size;
    const files: string[] = [];
    if (chosen.length > 0) fs.mkdirSync(i.outDir, { recursive: true });
    for (const c of chosen) {
      let len = 16;
      while (files.includes(`${c.call.slice(0, len)}.json`) && len < c.call.length) len += 8;
      const name = `${c.call.slice(0, len)}.json`;
      fs.writeFileSync(path.join(i.outDir, name), `${JSON.stringify(c.record, null, 2)}\n`);
      files.push(name);
    }
    summary.written = files.length;
    const message = `exported ${summary.written} of ${summary.candidates} candidate records (${summary.coveredLines}/${summary.lines} lines); left out: ${summary.binary} with binary data, ${summary.unfaithfulNow} no longer faithful; dropped after the rewrite: ${summary.dropped}${summary.privateResidue.length > 0 ? `; dropped for private-residue: ${summary.privateResidue.join(", ")}` : ""}`;
    return { code: 0, files, summary, message };
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
