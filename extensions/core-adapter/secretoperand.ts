// Which files a word of a shell segment may name, for the secret-path floor (floors.ts): the names the shell makes of a word, the folders the line may be in, and whether a word that
// looks like text is a file on disk. A leaf module: the walker (shellast.ts) writes its facts here, the floors and the redirect checks read them; no field of a segment changes.

import * as fs from "node:fs";
import * as path from "node:path";
import type { Word } from "unbash";
import { lexUnder, memoLookup, type Resolver } from "./pathnorm.ts";
import { physicalTarget, realDefault, realPlace, realSpelling, wordPaths } from "./pathrules.ts";
import { atFiles, linkWords, maybeSecret, wordFiles } from "./secretnames.ts";

/** The most names one brace list gives; reaching it means the list is cut (`WordNames.cut`). */
export const BRACE_LIMIT = 64;

/** `word` with its first top-level `{a,b}` group expanded (not `${..}`), recursively, at most BRACE_LIMIT variants; the word itself when it has none. */
export function braceVariants(word: string): string[] {
  const out: string[] = [];
  const walk = (w: string): void => {
    if (out.length >= BRACE_LIMIT) return;
    for (let i = 0; i < w.length; i++) {
      if (w[i] !== "{" || w[i - 1] === "$" || w[i - 1] === "\\") continue;
      let depth = 0;
      const cuts: number[] = [];
      let end = -1;
      for (let j = i; j < w.length; j++) {
        if (w[j] === "{") depth++;
        else if (w[j] === "}" && --depth === 0) {
          end = j;
          break;
        } else if (w[j] === "," && depth === 1) cuts.push(j);
      }
      if (end < 0 || cuts.length === 0) continue;
      const bounds = [i, ...cuts, end];
      for (let k = 0; k < bounds.length - 1; k++) walk(w.slice(0, i) + w.slice(bounds[k] + 1, bounds[k + 1]) + w.slice(end + 1));
      return;
    }
    out.push(w);
  };
  walk(word);
  return out.length ? out : [word];
}

/** The most folders a line may lead to before the check of its short names is left to the judge. */
const FOLDER_LIMIT = 16;
/** The most folder changes of a line the gate follows; what stands behind them is left to the judge. */
const CHANGE_LIMIT = 256;
/** The most paths one text may hold (`@a,b,c`) before its check is left to the judge. */
const PATH_LIMIT = 64;
/** The most distinct extra (folder, path) pairs one gate call looks up. */
const LOOKUP_LIMIT = 4096;
/** The longest file name every supported file system takes. */
const NAME_BYTES = 255;

/** Source text inside a name that the shell replaces: a variable, a substitution, a range, or (`glob`) a wildcard. */
interface Open {
  at: number;
  end: number;
  glob: boolean;
}
/** One name the shell makes of a word: unquoted and unescaped, with what stays open in it. `tilde`: it starts with an unquoted `~`. */
export interface WordName {
  text: string;
  opens: Open[];
  tilde: boolean;
}
export interface WordNames {
  list: WordName[];
  cut: boolean;
}

// ------------------------------------------------------------------ the names of a word, from the parser's parts

/** `syn`: a `{`, `,` or `}` that may be brace syntax; `range`: a closed brace pair with `..` in it. */
interface Piece {
  text: string;
  syn?: boolean;
  range?: boolean;
  open?: "glob" | "other";
  tilde?: boolean;
}
type Node = Piece | { alts: Node[][] };

/** Unquoted text inside a brace list, as written: `{`, `,` and `}` are syntax, a character behind a backslash is itself. A `(` or `|` can only be an extended glob the parser gives no part for. */
function bracePieces(src: string): Piece[] {
  const out: Piece[] = [];
  let text = "";
  let tilde = src.startsWith("~");
  const flush = (): void => {
    if (text) out.push({ text, tilde });
    text = "";
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "\\" && i + 1 < src.length) {
      if (src[++i] !== "\n") text += src[i];
    } else if (c === "{" || c === "," || c === "}") {
      flush();
      out.push({ text: c, syn: true });
      tilde = src[i + 1] === "~";
    } else if (c === "(" || c === "|" || c === ")") {
      flush();
      out.push({ text: c, open: "glob" });
      tilde = false;
    } else text += c;
  }
  flush();
  return out;
}

function piecesOf(parts: readonly any[], inBrace = false): Piece[] {
  return parts.flatMap((p): Piece[] => {
    switch (p.type) {
      case "Literal":
        return inBrace ? bracePieces(p.text) : [{ text: p.value, tilde: String(p.text).startsWith("~") }];
      case "SingleQuoted":
      case "AnsiCQuoted":
        return [{ text: p.value }];
      case "DoubleQuoted":
      case "LocaleString":
        return piecesOf(p.parts ?? []);
      case "Glob":
      case "ExtendedGlob":
        return [{ text: p.text, open: "glob" }];
      case "BraceExpansion":
        return p.parts ? [{ text: "{", syn: true }, ...piecesOf(p.parts, true), { text: "}", syn: true }] : bracePieces(p.text);
      default:
        return [{ text: String(p.text), open: "other" }];
    }
  });
}

/** The text of `nodes`, without the lists in it. */
function plainText(nodes: Node[]): string {
  const todo = [...nodes].reverse();
  let text = "";
  for (let n = todo.pop(); n; n = todo.pop()) {
    if (!("alts" in n)) text += n.text;
    else if (n.alts.length === 1) for (let i = n.alts[0].length - 1; i >= 0; i--) todo.push(n.alts[0][i]);
  }
  return text;
}

/**
 * The pieces with each brace list as one node. A brace pair without a comma is a range (it stays open) or plain text; so is a brace without its partner. What stands in plain braces
 * is a node with one entry: copied into the level above, each piece would move once per level. The text of a range is not read again for the same reason: it holds a `..`, so each
 * pair around it is a range too.
 */
function braceTree(pieces: Piece[]): Node[] {
  const stack: Node[][][] = [[[]]];
  const last = (): Node[] => stack[stack.length - 1].at(-1)!;
  for (const p of pieces) {
    if (!p.syn) last().push(p);
    else if (p.text === "{") stack.push([[]]);
    else if (stack.length === 1) last().push({ text: p.text });
    else if (p.text === ",") stack[stack.length - 1].push([]);
    else {
      const alts = stack.pop()!;
      // plain braces in it hold no `..`, or they would be a range
      const src = alts[0].map((n) => (!("alts" in n) ? (n.range ? ".." : n.text) : n.alts.length === 1 ? "{}" : "")).join("");
      if (alts.length > 1) last().push({ alts });
      else if (src.includes("..")) last().push({ text: `{${plainText(alts[0])}}`, open: "other", range: true });
      else last().push({ text: "{" }, { alts }, { text: "}" });
    }
  }
  while (stack.length > 1) {
    const alts = stack.pop()!;
    last().push({ text: "{" }, { alts: [alts.flatMap((a, i): Node[] => (i ? [{ text: "," }, { alts: [a] }] : [{ alts: [a] }]))] });
  }
  return stack[0][0];
}

/** The names the lists of `nodes` give, in the shell's order, at most `BRACE_LIMIT`. Rest and result are linked lists, so a word with thousands of lists stays cheap. */
function braceNames(nodes: Node[]): Piece[][] {
  type Rest = { nodes: Node[]; at: number; next: Rest } | null;
  type Done = { piece: Piece; before: Done } | null;
  const out: Piece[][] = [];
  const todo: { rest: Rest; done: Done }[] = [{ rest: { nodes, at: 0, next: null }, done: null }];
  while (todo.length && out.length < BRACE_LIMIT) {
    let { rest, done } = todo.pop()!;
    while (rest) {
      if (rest.at === rest.nodes.length) {
        rest = rest.next;
        continue;
      }
      const n: Node = rest.nodes[rest.at];
      const next: Rest = { nodes: rest.nodes, at: rest.at + 1, next: rest.next };
      if ("alts" in n) {
        for (let k = n.alts.length - 1; k > 0; k--) todo.push({ rest: { nodes: n.alts[k], at: 0, next }, done });
        rest = { nodes: n.alts[0], at: 0, next };
      } else {
        done = { piece: n, before: done };
        rest = next;
      }
    }
    const name: Piece[] = [];
    for (let d = done; d; d = d.before) name.push(d.piece);
    out.push(name.reverse());
  }
  return out;
}

/** The names the shell makes of `w` (one, or one per entry of its brace lists), each behind `prefix` (the `NAME=` of an assignment). */
export function wordNames(w: Word, prefix = ""): WordNames {
  const all = w.parts ? braceNames(braceTree(piecesOf(w.parts))) : [[{ text: w.value, tilde: w.text.startsWith("~") }]];
  const list = all.map((pieces): WordName => {
    let text = prefix;
    const opens: Open[] = [];
    for (const p of pieces as Piece[]) {
      if (p.open) opens.push({ at: text.length, end: text.length + p.text.length, glob: p.open === "glob" });
      text += p.text;
    }
    return { text, opens, tilde: prefix === "" && !!(pieces[0] as Piece | undefined)?.tilde };
  });
  return { list, cut: list.length >= BRACE_LIMIT };
}

// ------------------------------------------------------------------ what the walker records

/** A word as the walker holds it: `value` when it is literal, else its `names`. */
export interface NamedWord {
  text: string;
  value: string | null;
  names?: WordNames;
}

/**
 * A folder the line changes to: the word, the folder it starts from (null: not known); `again`: a later `-C` of one `env`, whose first one the walker follows.
 * `unsure`: this change or one before it can put a known folder in doubt (a word with `..`, a later `-C`).
 */
interface Folder {
  from: string | null;
  text: string;
  again: boolean;
  unsure: boolean;
}
export type Folders = Folder[];

interface Facts {
  names?: (WordNames | undefined)[];
  /** The folders the line names, and how many of them stand before the segment; `late`: it may run after any of them. */
  folders?: Folders;
  count?: number;
  late?: boolean;
}

// keyed by the `argv` array: a copy of a segment keeps it, a rebuilt array has no names and gets the check of its words as written
const factsOf = new WeakMap<readonly string[], Facts>();

/** The `argv` of a segment: the literal value of each word, the source text of any other, whose names are kept beside it. */
export function argvOf(words: readonly NamedWord[]): string[] {
  const argv = words.map((a) => a.value ?? a.text);
  if (words.some((a) => a.value === null && a.names)) factsOf.set(argv, { names: words.map((a) => (a.value === null ? a.names : undefined)) });
  return argv;
}

/** Hangs the folders the line named so far on a segment's `argv`; `late`: a loop body or a `trap` action, which may run after a `cd` further on. */
export function noteFolders(argv: readonly string[], folders: Folders | undefined, late = false): void {
  if (folders && (late || folders.length > 0)) factsOf.set(argv, { ...factsOf.get(argv), folders, count: folders.length, late });
}

const HOME_WORDS = new Set(["$HOME", "${HOME}"]);
/** `o` is the home folder at the start of the path that begins at `start` in `text`: no unknown part. */
const homeOpen = (text: string, o: Open, start: number): boolean => o.at === start && HOME_WORDS.has(text.slice(o.at, o.end)) && (o.end === text.length || /[\\/]/.test(text[o.end]));

/** Records one word of a folder change. A word with a variable left names no folder the gate can read; a wildcard is read as a character of the name. */
export function recordFolder(folders: Folders | undefined, from: string | null, w: NamedWord | undefined, again = false): void {
  if (!folders || !w) return;
  const names = w.value !== null ? [{ text: w.value, opens: [] }] : (w.names?.list ?? []).filter((n) => n.opens.every((o) => o.glob || homeOpen(n.text, o, 0)));
  for (const n of names) folders.push({ from, text: n.text, again, unsure: again || n.text.includes("..") || !!folders.at(-1)?.unsure });
}

/** Records the operands of a `cd` or `pushd`; a `cd` with none, or with options only, goes home. */
export function recordCd(folders: Folders | undefined, from: string | null, name: string, rest: readonly NamedWord[]): void {
  const end = rest.findIndex((a) => a.value === "--");
  const words = rest.filter((a, i) => i !== end && ((end >= 0 && i > end) || !(a.value ?? "").startsWith("-")));
  if (name === "cd" && words.length === 0 && !rest.some((a) => a.value === "-")) recordFolder(folders, from, { text: "~", value: "~" });
  for (const a of words) recordFolder(folders, from, a);
}

// ------------------------------------------------------------------ what the floor reads

interface DiskEnv {
  cwd: string;
  home?: string;
  platform?: string;
  resolver?: Resolver;
}

/** A curl `-F` value (`f=@a.json, .env`): its file list may hold a space, so the word is read as a file although it holds whitespace. */
const FORM_LIST = /^[^@/\s=]+=[@<]/;

/** A word that is text or a pattern, not a path: it holds whitespace (and does not start like a path), or an alternation or group character. */
export function dataWord(w: string): boolean {
  return (/\s/.test(w) && !/^(?:~|\.{0,2}[\\/]|[A-Za-z]:[\\/])/.test(w)) || /[|()]/.test(w);
}

/** The look-ups of one environment: the resolver, the real spelling and whether an entry exists (a broken link does). */
function diskOf(env: DiskEnv) {
  const plat = env.platform ?? process.platform;
  const px = plat === "win32" ? path.win32 : path.posix;
  const real: Resolver = env.resolver ?? (plat === process.platform ? realDefault : () => null);
  const spell = (p: string): string => realSpelling(plat, p, real);
  const exists = (p: string): boolean => {
    if (p.includes("\0")) return false;
    if (real(p) !== null) return true;
    try {
      return real === realDefault && fs.lstatSync(p).isSymbolicLink();
    } catch {
      return false;
    }
  };
  /** `w` as a path with every character part of the name, and with a home word expanded. */
  const spellings = (w: string): string[] => wordPaths(w, env, plat === "win32").filter((x) => !x.prefix).map((x) => x.path);
  // `C:x` is relative to a folder of that drive the gate does not know
  const relative = (p: string): boolean => !px.isAbsolute(p) && !(plat === "win32" && /^[A-Za-z]:/.test(p));
  /** `p` below `base`, `..` left as written: the system follows a link before it steps to the parent. */
  const join = (base: string, p: string): string => (/[\\/]$/.test(base) ? base + p : base + px.sep + p);
  return { plat, px, real, spell, exists, spellings, relative, join, disk: !env.resolver };
}
type Disk = ReturnType<typeof diskOf>;

/** The existing folders the recorded words may lead to; `doubt`: one of them leaves the known folder of a later segment open. */
interface Folded {
  list: string[];
  cut: boolean;
  doubt: boolean;
}

function foldFolder({ from, text, again }: Folder, d: Disk, prev: Folded): Folded {
  const list = [...prev.list];
  let { cut, doubt } = prev;
  const add = (p: string): void => {
    if (list.includes(p) || !d.exists(p)) return;
    if (list.length < FOLDER_LIMIT) list.push(p);
    else cut = true;
  };
  if (again) doubt = true;
  for (const p of d.spellings(text)) {
    if (!d.px.isAbsolute(p) && !d.relative(p)) continue;
    const bases = d.px.isAbsolute(p) ? [null] : [...new Set([...(from === null ? [] : [from]), ...list])];
    for (const base of bases) {
      const lex = base === null ? d.px.normalize(p) : d.px.resolve(base, p);
      // `./`: a folder really named `~` is read too
      const phys = physicalTarget(d.plat, base, base === null ? p : `./${p}`, d.real);
      add(lex);
      if (phys === null || d.spell(phys) === d.spell(lex)) continue;
      // a shell or a program that follows the link before `..` is somewhere else than the text says
      doubt = true;
      add(phys);
    }
  }
  return { list, cut, doubt };
}

/** Resume at the last folded change: a Folder has the same predecessors in every slice and trial copy. */
function foldOnce(folders: Folder[], count: number, env: DiskEnv, d: Disk): Folded {
  const done = memoLookup(`folders:${d.plat}:${env.home}`, () => new Map<Folder, Folded>());
  let i = count;
  let known: Folded | undefined;
  while (i > 0 && !(known = done.get(folders[i - 1]))) i--;
  known ??= { list: [], cut: false, doubt: false };
  for (; i < count; i++) {
    known = foldFolder(folders[i], d, known);
    done.set(folders[i], known);
  }
  return known;
}

/** The folders a segment may run in besides its known one. `outside`: really outside the session folder. */
interface Places {
  list: { dir: string; outside: boolean }[];
  cut: boolean;
}

function placesOf(argv: readonly string[], cwd: string | null, env: DiskEnv, d: Disk): Places {
  const f = factsOf.get(argv);
  const count = !f?.folders ? 0 : f.late ? f.folders.length : f.count ?? 0;
  const outside = (dir: string): boolean => !lexUnder(d.plat, env.cwd, dir) && realPlace(d.plat, env.cwd, dir, d.spell, d.disk) === null;
  const known = cwd !== null && outside(cwd) ? [{ dir: cwd, outside: true }] : [];
  // only a word with `..` or a later `-C` can put a known folder in doubt
  const unsure = cwd === null || !!f?.late;
  if (!f?.folders || count === 0 || !(unsure || f.folders[count - 1].unsure)) return { list: known, cut: false };
  const { list, cut: full, doubt } = foldOnce(f.folders, Math.min(count, CHANGE_LIMIT), env, d);
  const cut = full || count > CHANGE_LIMIT;
  if (!unsure && !doubt) return { list: known, cut };
  return { list: [...known, ...list.filter((dir) => dir !== cwd).map((dir) => ({ dir, outside: outside(dir) }))], cut };
}

/**
 * Whether a part the shell replaces lies in the first `len` characters of `p`, wherever `p` stands in the text of `n`. Both lists run forward once, and a place that ends before the next
 * such part is not looked at (a long `aaa…` stands in a longer one at every character), so the work is one pass over the word.
 */
function hidden(n: WordName, p: string, len: number): boolean {
  for (let k = 0, from = 0; k < n.opens.length; ) {
    const s = n.text.indexOf(p, Math.max(from, n.opens[k].at - len + 1));
    if (s < 0) return false;
    while (k < n.opens.length && n.opens[k].end <= s) k++;
    // a home word at its start hides nothing, a second part behind it does
    const o = n.opens[k] && homeOpen(n.text, n.opens[k], s) ? n.opens[k + 1] : n.opens[k];
    if (o && o.at < s + len) return true;
    from = s + 1;
  }
  return false;
}

/** The paths the text `w` may hold (`linkWords`), or null when they are more than the limit. Each one is shorter than the text it is read from, and an empty one names no file. */
function pathsIn(w: string): Set<string> | null {
  const out = new Set([w]);
  for (const x of out) {
    for (const p of wordFiles(x)) if (p !== "") out.add(p);
    if (out.size > PATH_LIMIT) return null;
  }
  return out;
}

/** A text to check as a path. `unsure`: it may as well be text. */
interface Found {
  text: string;
  unsure: boolean;
}

/** What the text-like word `n` names: itself, when the disk says that it is a file or a part the shell replaces hides that, and the files behind an `@` in it. Null: more than the gate checks. */
function filesIn(n: WordName, bases: string[], d: Disk, charge: (dir: string, word: string) => boolean): Found[] | null | "spent" {
  const paths = pathsIn(n.text);
  if (paths === null) return null;
  const there = (p: string): boolean | "spent" => {
    for (const q of d.spellings(p)) {
      if (d.px.isAbsolute(q)) {
        if (d.exists(q)) return true;
      } else if (d.relative(q)) {
        for (const b of bases) {
          if (!charge(b, q)) return "spent";
          if (d.exists(d.join(b, q))) return true;
        }
      }
    }
    return false;
  };
  let open = false;
  const files: Found[] = [];
  for (const p of paths) {
    const cuts = [...p.matchAll(d.plat === "win32" ? /[\\/]/g : /\//g)].map((m) => m.index);
    const bounds = [-1, ...cuts, p.length];
    let k = bounds.length - 2;
    while (k >= 0 && !/[\s|()]/.test(p.slice(bounds[k] + 1, bounds[k + 1]))) k--;
    if (k < 0) {
      // nothing in `p` reads like text (`@sub/f; x`): it counts by itself, the text around it does not
      const unsure = hidden(n, p, p.length);
      const found = unsure || there(p);
      if (found === "spent") return found;
      if (found) files.push({ text: p, unsure });
      continue;
    }
    // the path up to its last component that looks like text
    const part = p.slice(0, bounds[k + 1]);
    if (hidden(n, p, part.length)) {
      open = true;
      continue;
    }
    const leaf = part.slice(bounds[k] + 1);
    // a new file: its folder is enough, unless no file can have such a name
    const parent = k === bounds.length - 2 && k > 0 && !/[\r\n\0]/.test(leaf) && Buffer.byteLength(leaf) <= NAME_BYTES ? p.slice(0, bounds[k] + 1) : null;
    const found = there(part) || (parent !== null && there(parent));
    if (found === "spent") return found;
    if (found) return [{ text: n.text, unsure: false }];
  }
  return open ? [{ text: n.text, unsure: true }, ...files] : files;
}

/** One path the secret-path floor checks for a word, from the folder `cwd`. `whole`: the path is the whole word; `unsure`: the word may as well be text. */
export interface OperandCheck {
  word: string;
  cwd: string | null;
  whole: boolean;
  unsure: boolean;
}
/** A redirect target: the names of its word, and the folder of the shell that opens it (undefined: not recorded). `dup` names no file. */
export interface TargetFacts {
  names?: WordNames;
  cwd?: string | null;
  read: boolean;
  dup: boolean;
}

/**
 * The checks of each word of a segment: the word as written first, then each name the shell makes of it, from the segment's folder and from every folder it may be in.
 * `cut`: a list of names or folders reached its limit, so what stands behind it was not checked.
 */
export function operandChecks(seg: { argv: string[]; cwd: string | null }, env: DiskEnv): (w: string, i: number, target?: TargetFacts) => { checks: OperandCheck[]; cut: boolean } | "spent" | "nested-at" {
  const d = diskOf(env);
  const pairs = memoLookup("operand-pairs", () => ({ count: 0, paths: new Map<string, Set<string>>() }));
  const names = factsOf.get(seg.argv)?.names;
  const places = new Map<string | null, Places>();
  const placesAt = (cwd: string | null): Places => {
    let p = places.get(cwd);
    if (!p) places.set(cwd, (p = placesOf(seg.argv, cwd, env, d)));
    return p;
  };
  return (w, i, target) => {
    const at = seg.cwd ?? null;
    const charge = (dir: string, word: string): boolean => {
      if (dir === at || target?.dup) return true;
      let paths = pairs.paths.get(dir);
      if (paths?.has(word)) return true;
      if (pairs.count === LOOKUP_LIMIT) return false;
      if (!paths) pairs.paths.set(dir, (paths = new Set()));
      paths.add(word);
      pairs.count++;
      return true;
    };
    const own = target ? target.names : names?.[i];
    // the shell opens a redirect in its own folder, not in the one of `env -C` or `git -C`; the look from the folder of the segment stays beside it
    const place = placesAt(target?.cwd === undefined ? at : target.cwd);
    const bases = [...new Set([...(at === null ? [] : [at]), ...place.list.map((x) => x.dir)])];
    const checks: OperandCheck[] = [];
    const seen = new Set<string>();
    let many = false;
    const add = (c: OperandCheck): void => {
      const key = JSON.stringify([c.word, c.cwd, c.unsure]);
      if (!seen.has(key)) checks.push(c);
      seen.add(key);
    };
    // the paths of this word looked up in the folders of the line, and the others; `f=@a,b` and `@a,b` stand beside the names of a list
    const limit = PATH_LIMIT + 2;
    const lookups = new Set<string>();
    const rest = new Set<string>();
    let walked = 0;
    const written: WordName = { text: w, opens: [], tilde: false };
    for (const n of [written, ...(own?.list ?? [])]) {
      // a word that is not literal keeps its quotes in `w`: only its names say whether it is a file
      const isFile = target || !dataWord(n.text) || FORM_LIST.test(n.text);
      const found = isFile ? [{ text: n.text, unsure: false }] : n === written && own ? [] : filesIn(n, bases, d, charge);
      if (found === "spent") return found;
      if (found === null) many = true;
      for (const { text, unsure } of found ?? []) {
        const whole = text === n.text;
        add({ word: text, cwd: at, whole, unsure });
        if (target?.cwd) add({ word: text, cwd: target.cwd, whole, unsure });
        if (place.list.length === 0) continue;
        const links = linkWords(text);
        if (links.cut) return "nested-at";
        if (d.plat !== "win32" && links.list.every((p) => p.startsWith("/"))) continue;
        const paths = new Set(links.list);
        const list = new Set(atFiles(text));
        // a long list is read name by name, each one once: its text would be read again in every folder, and for every name of a brace list around it
        const split = list.size > 1 && (walked += paths.size) > limit;
        if (!split) for (const { dir } of place.list) {
          if (!charge(dir, text)) return "spent";
          add({ word: text, cwd: dir, whole, unsure });
        }
        // a write target may be a new file; a word with an open part, or as written, only counts when it exists
        const sure = !!target && !target.read && n.opens.length === 0 && !(n === written && own);
        const look: string[] = [];
        for (const p of paths) {
          if (p === "" || !d.spellings(p).some(d.relative)) continue;
          if (lookups.size < limit) lookups.add(p);
          const key = JSON.stringify([p, unsure, sure]);
          if (!lookups.has(p)) many = true;
          if (lookups.has(p) || !rest.has(key)) look.push(p);
          rest.add(key);
        }
        for (const { dir, outside } of place.list) {
          for (const p of look) {
            if (!charge(dir, p)) return "spent";
            const abs = d.join(dir, p);
            // behind the limit only a path with the name of a secret is looked up, so that it stays refused
            if (!lookups.has(p) && !maybeSecret(d.px.normalize(abs))) continue;
            if (split && list.has(p)) add({ word: p, cwd: dir, whole: false, unsure });
            if (outside && !target?.dup && d.spellings(p).length === 1 && (sure || d.exists(abs))) add({ word: abs, cwd: dir, whole: whole && p === text, unsure });
          }
        }
      }
    }
    return { checks, cut: !target?.dup && (place.cut || many || !!own?.cut) };
  };
}
