// Which files a word of a shell segment may name, for the secret-path floor (floors.ts): the names the shell makes of a word, the folders the line may be in, and whether a word that
// looks like text is a file on disk. A leaf module: the walker (shellast.ts) writes its facts here, the floors and the redirect checks read them; no field of a segment changes.

import * as fs from "node:fs";
import * as path from "node:path";
import type { Word } from "unbash";
import { lexUnder, type Resolver } from "./pathnorm.ts";
import { physicalTarget, realDefault, realPlace, realSpelling, wordPaths } from "./pathrules.ts";
import { linkWords } from "./secretnames.ts";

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

/** The most folders a line may name before the check of its short names is left to the judge. */
const FOLDER_LIMIT = 16;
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

/** `syn`: a `{`, `,` or `}` that may be brace syntax. */
interface Piece {
  text: string;
  syn?: boolean;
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

/** The pieces with each brace list as one node. A brace pair without a comma is a range (it stays open) or plain text; so is a brace without its partner. */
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
      const src = alts[0].map((n) => ("alts" in n ? "" : n.text)).join("");
      if (alts.length > 1) last().push({ alts });
      else if (src.includes("..")) last().push({ text: `{${src}}`, open: "other" });
      else last().push({ text: "{" }, ...alts[0], { text: "}" });
    }
  }
  while (stack.length > 1) {
    const alts = stack.pop()!;
    last().push({ text: "{" }, ...alts.flatMap((a, i) => (i ? [{ text: "," }, ...a] : a)));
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

/**
 * Whether the part of `w` after its last literal `/` (the whole word when it has none) is plain text: no expansion, quoted expansion, substitution, glob or brace in it. Read from the
 * parser's word parts. `$V/bin/pip` and `~/bin/tool` are plain, `$E`, `"$E"`, `${E}h`, `$V/bin/s$X` and `{rm,-rf}`, `$'sh'` and `$"sh"` (parts `wordOf` does not decode) are not.
 */
export function lastComponentLiteral(w: Word): boolean {
  let lit = true;
  const go = (parts: readonly any[]): void => {
    for (const p of parts) {
      if (p.type === "DoubleQuoted") go(p.parts);
      else if (p.type === "Literal" || p.type === "SingleQuoted") {
        if (String(p.value).includes("/")) lit = true;
      } else lit = false;
    }
  };
  if (w.parts) go(w.parts);
  return lit;
}

// ------------------------------------------------------------------ what the walker records

/** A word as the walker holds it: `value` when it is literal, else its `names`. */
export interface NamedWord {
  text: string;
  value: string | null;
  names?: WordNames;
}

/** A folder the line changes to: the word, the folder it starts from (null: not known); `again`: a later `-C` of one `env`, whose first one the walker follows. */
interface Folder {
  from: string | null;
  text: string;
  again: boolean;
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
  for (const n of names) folders.push({ from, text: n.text, again });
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
  return { plat, px, real, spell, exists, spellings, relative, join };
}
type Disk = ReturnType<typeof diskOf>;

/** The existing folders the recorded words may lead to; `doubt`: one of them leaves the known folder of a later segment open. */
function foldFolders(folders: Folder[], d: Disk): { list: string[]; cut: boolean; doubt: boolean } {
  const list: string[] = [];
  let cut = false;
  let doubt = false;
  const add = (p: string): void => {
    if (list.includes(p) || !d.exists(p)) return;
    if (list.length < FOLDER_LIMIT) list.push(p);
    else cut = true;
  };
  for (const { from, text, again } of folders) {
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
  }
  return { list, cut, doubt };
}

/** The folders a segment may run in besides its known one. `outside`: really outside the session folder. */
interface Places {
  list: { dir: string; outside: boolean }[];
  cut: boolean;
}

function placesOf(argv: readonly string[], cwd: string | null, env: DiskEnv, d: Disk): Places {
  const f = factsOf.get(argv);
  const counted = !f?.folders ? [] : f.late ? f.folders : f.folders.slice(0, f.count);
  const outside = (dir: string): boolean => !lexUnder(d.plat, env.cwd, dir) && realPlace(d.plat, env.cwd, dir, d.spell) === null;
  const known = cwd !== null && outside(cwd) ? [{ dir: cwd, outside: true }] : [];
  // only a word with `..` or a later `-C` can put a known folder in doubt
  const unsure = cwd === null || !!f?.late;
  if (counted.length === 0 || !(unsure || counted.some((x) => x.again || x.text.includes("..")))) return { list: known, cut: false };
  const { list, cut, doubt } = foldFolders(counted, d);
  if (!unsure && !doubt) return { list: known, cut: false };
  return { list: [...known, ...list.filter((dir) => dir !== cwd).map((dir) => ({ dir, outside: outside(dir) }))], cut };
}

/** Whether the text-like word `n` names a file: `open` when a part the shell replaces hides the folder that would tell. */
function namesFile(n: WordName, bases: string[], d: Disk): "file" | "text" | "open" {
  let open = false;
  for (const p of new Set(linkWords(n.text))) {
    const cuts = [...p.matchAll(d.plat === "win32" ? /[\\/]/g : /\//g)].map((m) => m.index);
    const bounds = [-1, ...cuts, p.length];
    let k = bounds.length - 2;
    while (k >= 0 && !/[\s|()]/.test(p.slice(bounds[k] + 1, bounds[k + 1]))) k--;
    // the path up to its last component that looks like text
    const part = k < 0 ? "" : p.slice(0, bounds[k + 1]);
    const starts: number[] = [];
    for (let i = n.text.indexOf(p); i >= 0; i = n.text.indexOf(p, i + 1)) starts.push(i);
    if (n.opens.some((o) => (starts.length ? starts : [0]).some((s) => o.at < s + part.length && o.end > s && !homeOpen(n.text, o, s)))) {
      open = true;
      continue;
    }
    const leaf = part.slice(bounds[k] + 1);
    // a new file: its folder is enough, unless no file can have such a name
    const parent = k === bounds.length - 2 && k > 0 && !/[\r\n\0]/.test(leaf) && Buffer.byteLength(leaf) <= NAME_BYTES ? p.slice(0, bounds[k] + 1) : null;
    for (const want of parent === null ? [part] : [part, parent]) {
      if (d.spellings(want).some((q) => (d.px.isAbsolute(q) ? d.exists(q) : d.relative(q) && bases.some((b) => d.exists(d.join(b, q)))))) return "file";
    }
  }
  return open ? "open" : "text";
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
export function operandChecks(seg: { argv: string[]; cwd: string | null }, env: DiskEnv): (w: string, i: number, target?: TargetFacts) => { checks: OperandCheck[]; cut: boolean } {
  const d = diskOf(env);
  const names = factsOf.get(seg.argv)?.names;
  const places = new Map<string | null, Places>();
  const placesAt = (cwd: string | null): Places => {
    let p = places.get(cwd);
    if (!p) places.set(cwd, (p = placesOf(seg.argv, cwd, env, d)));
    return p;
  };
  return (w, i, target) => {
    const at = seg.cwd ?? null;
    const own = target ? target.names : names?.[i];
    // the shell opens a redirect in its own folder, not in the one of `git -C`
    const place = placesAt(target?.cwd === undefined ? at : target.cwd);
    const bases = [...new Set([...(at === null ? [] : [at]), ...place.list.map((x) => x.dir)])];
    const checks: OperandCheck[] = [];
    const add = (c: OperandCheck): void => {
      if (!checks.some((x) => x.word === c.word && x.cwd === c.cwd && x.unsure === c.unsure)) checks.push(c);
    };
    const written: WordName = { text: w, opens: [], tilde: false };
    for (const n of [written, ...(own?.list ?? [])]) {
      // a word that is not literal keeps its quotes in `w`: only its names say whether it is a file
      const kind = target || !dataWord(n.text) || FORM_LIST.test(n.text) ? "file" : n === written && own ? "text" : namesFile(n, bases, d);
      if (kind === "text") continue;
      const unsure = kind === "open";
      add({ word: n.text, cwd: at, whole: true, unsure });
      for (const x of place.list) add({ word: n.text, cwd: x.dir, whole: true, unsure });
      if (target?.dup) continue;
      for (const { dir } of place.list.filter((x) => x.outside)) {
        linkWords(n.text).forEach((p, k) => {
          if (p === "" || !d.relative(p) || d.spellings(p).length !== 1) return;
          const abs = d.join(dir, p);
          if (d.exists(abs) || (target && !target.read && n.opens.length === 0 && !(n === written && own))) add({ word: abs, cwd: dir, whole: k === 0, unsure });
        });
      }
    }
    return { checks, cut: !target?.dup && (place.cut || !!own?.cut) };
  };
}
