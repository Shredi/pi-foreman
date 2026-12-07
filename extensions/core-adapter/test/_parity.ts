// Replay kit for the TypeScript move (net 2): the `io` contract every port takes, the record format, a sandbox builder, a replay spawner,
// the comparison of the net-2 table, the outcomes, a live differential runner (Python vs TS `main`) and the no-direct-spawn check.
// Not a test: the test glob matches only *.test.ts. The parts that start Python (live runner, `findPython`) go away in step 30.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { resolvePython, type PythonInfo } from "../python.ts";
import { defaultSpawner, type SpawnOptions, type SpawnResult, type Spawner } from "../spawn.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

// ---------------------------------------------------------------------------------------------------------------------------------
// 1. The io contract and the port shape
// ---------------------------------------------------------------------------------------------------------------------------------

export type Effect =
  | { op: "write"; path: string; blob: Blob }
  | { op: "remove"; path: string }
  | { op: "rename"; from: string; to: string }
  | { op: "mkdir"; path: string }
  | { op: "rmdir"; path: string };

/** File access rooted in a directory: a path outside the root throws (symlinks out of it included). */
export interface FileRoot {
  readonly root: string;
  /** The absolute path of `p` (relative paths start at the cwd of the port); throws outside the root. */
  resolve(p: string): string;
  readFile(p: string): Buffer;
  exists(p: string): boolean;
  readdir(p: string): string[];
  writeFile(p: string, data: string | Uint8Array): void;
  remove(p: string, opts?: { recursive?: boolean }): void;
  rename(from: string, to: string): void;
  mkdir(p: string): void;
  rmdir(p: string): void;
}

/** What every port takes: no spawn, file access, clock, stdin, environment or network outside it. */
export interface PortIo {
  spawn: Spawner;
  fs: FileRoot;
  now(): number;
  stdin: string;
  env: Record<string, string>;
  cwd: string;
  /** Node's built-in fetch behind the seam (Ruling 3). */
  fetch: typeof fetch;
}

export interface PortOutput {
  exit: number;
  stdout: string;
  stderr: string;
}

/** The shape a port module exports as `main`. */
export type PortMain = (argv: string[], io: PortIo) => Promise<PortOutput>;

function inside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function realpathOfExisting(p: string): string {
  let cur = p;
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...tail.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** A real file root on a directory; `onEffect` sees every change in call order. */
export function createFileRoot(root: string, opts: { cwd?: string; onEffect?: (e: Effect) => void } = {}): FileRoot {
  const base = fs.realpathSync.native(root);
  const cwd = opts.cwd ?? base;
  const resolve = (p: string): string => {
    const abs = path.resolve(cwd, p);
    if (!inside(base, abs) || !inside(base, realpathOfExisting(abs))) throw new Error(`file access outside the sandbox: ${p}`);
    return abs;
  };
  const note = (e: Effect): void => opts.onEffect?.(e);
  return {
    root: base,
    resolve,
    readFile: (p) => fs.readFileSync(resolve(p)),
    exists: (p) => fs.existsSync(resolve(p)),
    readdir: (p) => fs.readdirSync(resolve(p)),
    writeFile(p, data) {
      const abs = resolve(p);
      fs.writeFileSync(abs, data);
      note({ op: "write", path: abs, blob: typeof data === "string" ? data : { b64: Buffer.from(data).toString("base64") } });
    },
    remove(p, o) {
      const abs = resolve(p);
      fs.rmSync(abs, { recursive: o?.recursive ?? false });
      note({ op: "remove", path: abs });
    },
    rename(from, to) {
      const a = resolve(from);
      const b = resolve(to);
      fs.renameSync(a, b);
      note({ op: "rename", from: a, to: b });
    },
    mkdir(p) {
      const abs = resolve(p);
      fs.mkdirSync(abs, { recursive: true });
      note({ op: "mkdir", path: abs });
    },
    rmdir(p) {
      const abs = resolve(p);
      fs.rmdirSync(abs);
      note({ op: "rmdir", path: abs });
    },
  };
}

/** A spawner that fails every call: a port must not start a process outside a replay. */
export const throwingSpawner: Spawner = async (command) => {
  throw new Error(`spawn outside io: ${command}`);
};

/** A `fetch` that fails every call. */
export const throwingFetch: typeof fetch = async () => {
  throw new Error("fetch outside io");
};

/** An io whose spawner and fetch throw and whose file root is the sandbox: the base of every stub-port test. */
export function guardedIo(sandbox: string, over: Partial<PortIo> = {}): PortIo {
  const root = fs.realpathSync.native(sandbox);
  return {
    spawn: throwingSpawner,
    fs: createFileRoot(root, { cwd: root }),
    now: () => 0,
    stdin: "",
    env: {},
    cwd: root,
    fetch: throwingFetch,
    ...over,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The record format (plan, "Record format")
// ---------------------------------------------------------------------------------------------------------------------------------

/** Inline content: UTF-8 text, or base64 for bytes that are not text. */
export type Blob = string | { b64: string };

export function blobBytes(b: Blob): Buffer {
  return typeof b === "string" ? Buffer.from(b, "utf8") : Buffer.from(b.b64, "base64");
}

export function blobText(b: Blob): string {
  return typeof b === "string" ? b : decodeBytes(Buffer.from(b.b64, "base64"));
}

/** The bytes of a blob when they are not valid UTF-8, else undefined. */
function rawOfBlob(b: Blob): Buffer | undefined {
  if (typeof b === "string") return undefined;
  const bytes = Buffer.from(b.b64, "base64");
  return isUtf8(bytes) ? undefined : bytes;
}

function isUtf8(b: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
    return true;
  } catch {
    return false;
  }
}

/** UTF-8 text when the bytes are valid UTF-8 (so roots with non-ASCII letters map), else latin1 (bytes stay exact). */
function decodeBytes(b: Buffer): string {
  return isUtf8(b) ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(b) : b.toString("latin1");
}

export interface RecordRoots {
  home: string;
  agentDir: string;
  cwd: string;
  repoTop: string;
  tmp: string;
}

export const ROOT_NAMES = ["home", "agentDir", "cwd", "repoTop", "tmp"] as const;

export interface RecordedChild {
  /** `argv[0]` is the program. */
  argv: string[];
  cwd: string;
  stdin: Blob;
  /** Keys whose value differs from the parent env of the call. */
  env: Record<string, string>;
  exit: number;
  stdout: Blob;
  stderr: Blob;
  /** A raw Popen: no output was captured. */
  output?: "none";
}

export interface ParityRecord {
  v: 1;
  module: string;
  scriptHash: string;
  /** `adapter` or `launcher:<name>`. */
  entry: string;
  /** Interpreter flags of the entry, for example `["-X", "utf8", "-E", "-s"]`. */
  flags: string[];
  python?: string;
  os?: string;
  argv: string[];
  stdin: Blob;
  env: Record<string, string>;
  cwd: string;
  roots: RecordRoots;
  /** Start time, ms since the epoch. */
  clock: number;
  /** The content at first open, or `absent` when the path did not exist. */
  reads: { path: string; blob?: Blob; absent?: true }[];
  lists: { dir: string; names: string[] }[];
  children: RecordedChild[];
  effects: Effect[];
  exit: number;
  stdout: Blob;
  stderr: Blob;
  ms?: number;
  flags2: { masked?: boolean; capped?: boolean; interactive?: boolean; detached?: boolean; network?: boolean };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Root mapping and normalisation
// ---------------------------------------------------------------------------------------------------------------------------------

const winForm = (p: string): boolean => /^[A-Za-z]:[\\/]/.test(p);
const fwd = (p: string): string => p.replace(/\\/g, "/");
const keyOf = (p: string): string => (winForm(p) ? fwd(p).toLowerCase() : fwd(p)).replace(/\/+$/, "");

/** A root starts at a path start: not right behind a name character (`x/REPO/y` does not hold root `/REPO`). */
const ROOT_START = "(?<![\\p{L}\\p{N}_~./\\\\-])";
/** A root matches only when the next character does not continue a path name (`/REPO` is not inside `/REPOSITORY` or `/REPO.bak`). */
const ROOT_END = "(?![\\p{L}\\p{N}_~-]|\\.+[\\p{L}\\p{N}_])";

/**
 * Replaces every root form in ONE pass over the text (one alternation, longest form first), so text that was just rewritten is never
 * mapped again (a sandbox below a record root stays a sandbox path). A Windows drive path (`C:\\`, `c:/`) and every path on win32 compare
 * case-insensitively (the file system does); POSIX stays exact.
 */
function replaceRoots(text: string, pairs: readonly { form: string; repl: string }[]): string {
  // A root written inside JSON text has its backslashes doubled (`C:\\Users`); match that spelling too and answer with an equally escaped target.
  const dbl = (x: string): string => x.replace(/\\/g, "\\\\");
  const withJson = pairs.flatMap((p) => (p.form.includes("\\") ? [p, { form: dbl(p.form), repl: dbl(p.repl) }] : [p]));
  const list = withJson.filter((p) => p.form).sort((a, b) => b.form.length - a.form.length);
  if (list.length === 0) return text;
  const esc = (c: string): string => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Case-insensitive roots expand each letter to a class (`[cC]`): inline `(?i:...)` modifiers are a SyntaxError on Node 22.
  const fold = (f: string): string =>
    Array.from(f)
      .map((c) => {
        const lo = c.toLowerCase();
        const up = c.toUpperCase();
        return lo !== up && lo.length === c.length && up.length === c.length ? `[${lo}${up}]` : esc(c);
      })
      .join("");
  const alts = list.map((p) => {
    const form = winForm(p.form) || process.platform === "win32" ? fold(p.form) : Array.from(p.form).map(esc).join("");
    return `${ROOT_START}(${form})${ROOT_END}`;
  });
  const re = new RegExp(alts.join("|"), "gu");
  return text.replace(re, (...m: unknown[]) => {
    for (let i = 0; i < list.length; i++) if (m[i + 1] !== undefined) return list[i]!.repl;
    return m[0] as string;
  });
}

/** One side's root paths and their placeholders (`<home>`, `<agentDir>`, ...). Longest path first. */
export class Normaliser {
  readonly pairs: { root: string; placeholder: string }[];
  constructor(roots: Record<string, string>) {
    const seen = new Set<string>();
    const pairs: { root: string; placeholder: string }[] = [];
    for (const name of Object.keys(roots)) {
      const root = roots[name]!;
      const k = keyOf(root);
      if (seen.has(k)) continue;
      seen.add(k);
      pairs.push({ root, placeholder: `<${name}>` });
    }
    pairs.sort((a, b) => b.root.length - a.root.length);
    this.pairs = pairs;
  }

  /** Replace root paths in a text by their placeholders (forward and backslash spelling of the root); a root ends at a path boundary. */
  text(s: string): string {
    const forms: { form: string; repl: string }[] = [];
    for (const { root, placeholder } of this.pairs) {
      const f = fwd(root).replace(/\/+$/, "");
      const b = f.replace(/\//g, "\\");
      for (const form of new Set([root.replace(/[\\/]+$/, ""), f, b])) forms.push({ form, repl: placeholder });
    }
    return replaceRoots(s, forms);
  }
}

/** A volatile field of a module (`parity-volatile.json` entry): a pattern replaced by `<name>` on both sides. */
export interface VolatileField {
  name: string;
  pattern: RegExp;
  reason: string;
}

export function applyVolatile(s: string, fields: readonly VolatileField[]): string {
  let out = s;
  for (const f of fields) {
    const re = f.pattern.global ? f.pattern : new RegExp(f.pattern.source, `${f.pattern.flags}g`);
    out = out.replace(re, `<${f.name}>`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// 2. Sandbox builder
// ---------------------------------------------------------------------------------------------------------------------------------

export interface Sandbox {
  /** The throw-away directory (real path). */
  dir: string;
  /** Record root name -> sandbox path (a root that shares a path with an earlier one shares its directory). */
  roots: RecordRoots;
  /** Record path -> sandbox path. */
  mapPath(recordPath: string): string;
  /** Record text with every record root path replaced by the sandbox path (argv, env values, stdin, file contents). */
  mapIn(text: string): string;
  /** Normaliser for texts of the record side (record roots). */
  recordNorm: Normaliser;
  /** Normaliser for texts of the sandbox side (sandbox roots). */
  sandboxNorm: Normaliser;
  /** Record paths read or listed outside the five roots: the sandbox keeps them under `other/`, where a port does not look. */
  outside: string[];
  remove(): void;
}

/** A record path with `..` segments resolved lexically, by its own spelling (drive letter or backslash: win32, else posix). Other paths stay as spelled. */
function resolveDots(p: string): string {
  if (!/(^|[\\/])\.\.([\\/]|$)/.test(p)) return p;
  return winForm(p) || p.includes("\\") ? path.win32.normalize(p) : path.posix.normalize(p);
}

function relUnder(root: string, p: string): string | null {
  const r = keyOf(root);
  const q = keyOf(p);
  if (q === r) return "";
  if (q.startsWith(`${r}/`)) return fwd(p).slice(fwd(root).replace(/\/+$/, "").length + 1);
  return null;
}

/** A record root with the sandbox directory it maps to. */
export interface RootPair {
  rec: string;
  sb: string;
}

/**
 * Record text -> sandbox text in ONE pass. Only the outermost root of a path is a form: its record spelling (forward, backslash, doubled in
 * JSON) is replaced by its sandbox spelling, and the text after it stays byte for byte as recorded. A nested root (`/REPO/work` under
 * `/REPO`) therefore maps through its outer root (`${sb}/work`): no separator is rewritten, on win32 too, where the nested sandbox
 * directory is built with `path.join`. Duplicate roots are not in `pairs` (the caller dedupes them).
 */
export function mapRootText(text: string, pairs: readonly RootPair[]): string {
  const outer = pairs.filter((p) => !pairs.some((q) => keyOf(q.rec) !== keyOf(p.rec) && relUnder(q.rec, p.rec) !== null));
  const forms = outer.flatMap((p) =>
    [...new Set([p.rec.replace(/[\\/]+$/, ""), fwd(p.rec).replace(/\/+$/, "")])].map((form) => ({ form, repl: p.sb })),
  );
  return replaceRoots(text, forms);
}

/**
 * The sandbox spelling of every record root, pure (no fs). One rule: a root with no outer root is `outer(name)`; a nested root is
 * `mapRootText(record root text)`: the outer sandbox root plus the record's own tail, no separator rewritten. That one string is the root
 * the port gets (`io.cwd`, env), the directory built on disk (a mixed-separator path is valid on win32) and the nested form in the
 * sandbox-side Normaliser, so a record-side `<cwd>/a` and the sandbox side normalise alike and `mapIn(record root) === roots[name]`.
 */
export function deriveSandboxRoots(recRoots: RecordRoots, outer: (name: string) => string): { target: Record<string, string>; placed: (RootPair & { name: string })[] } {
  const target: Record<string, string> = {};
  // Parents first: a nested root (agentDir below home) is placed after the root that contains it.
  const names = [...ROOT_NAMES].sort((a, b) => keyOf(recRoots[a]).length - keyOf(recRoots[b]).length);
  const placed: (RootPair & { name: string })[] = [];
  for (const name of names) {
    const rec = recRoots[name];
    const dup = placed.find((p) => keyOf(p.rec) === keyOf(rec));
    if (dup) {
      target[name] = dup.sb;
      continue;
    }
    const under = placed.some((p) => relUnder(p.rec, rec) !== null);
    const sb = under ? mapRootText(rec, placed) : outer(name);
    placed.push({ name, rec, sb });
    target[name] = sb;
  }
  return { target, placed };
}

/** Build a sandbox directory from a record: roots, then the files it read and the directories it listed. */
export function buildSandbox(record: ParityRecord): Sandbox {
  const dir = fs.realpathSync.native(mkTestTmp("pf-parity-"));
  const recRoots = record.roots;
  const { target, placed } = deriveSandboxRoots(recRoots, (name) => path.join(dir, name));
  for (const p of placed) fs.mkdirSync(p.sb, { recursive: true });
  const roots = target as unknown as RecordRoots;
  const byLength = [...placed].sort((a, b) => keyOf(b.rec).length - keyOf(a.rec).length);
  const mapPath = (raw: string): string => {
    const p = resolveDots(raw);
    for (const r of byLength) {
      const rel = relUnder(r.rec, p);
      if (rel !== null) return rel === "" ? r.sb : path.join(r.sb, ...rel.split("/"));
    }
    return path.join(dir, "other", ...fwd(p).replace(/^([A-Za-z]):/, "$1").split("/").filter(Boolean));
  };
  const mapIn = (text: string): string => mapRootText(text, placed);
  const inRoots = (p: string): boolean => byLength.some((r) => relUnder(r.rec, resolveDots(p)) !== null);
  const outside = [...new Set([...record.reads.map((r) => r.path), ...record.lists.map((l) => l.dir)].filter((p) => !inRoots(p)))];
  const dirPaths = new Set<string>();
  for (const l of record.lists) dirPaths.add(keyOf(resolveDots(l.dir)));
  const isDir = (p: string): boolean => {
    const k = keyOf(resolveDots(p));
    if (dirPaths.has(k)) return true;
    return record.reads.some((r) => keyOf(resolveDots(r.path)).startsWith(`${k}/`));
  };
  // Listed names: a directory when something else in the record lists or reads below it, else an empty file.
  for (const l of record.lists) {
    fs.mkdirSync(mapPath(l.dir), { recursive: true });
    for (const n of l.names) {
      const child = `${fwd(l.dir).replace(/\/+$/, "")}/${n}`;
      const abs = mapPath(child);
      if (isDir(child)) fs.mkdirSync(abs, { recursive: true });
      else if (!fs.existsSync(abs)) fs.writeFileSync(abs, "");
    }
  }
  for (const r of record.reads) {
    if (r.absent || r.blob === undefined) continue;
    const abs = mapPath(r.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof r.blob === "string" ? mapIn(r.blob) : blobBytes(r.blob));
  }
  const recSide: Record<string, string> = {};
  const sbSide: Record<string, string> = {};
  for (const n of ROOT_NAMES) {
    recSide[n] = recRoots[n];
    sbSide[n] = target[n]!;
  }
  return {
    dir,
    roots,
    mapPath,
    mapIn,
    recordNorm: new Normaliser(recSide),
    sandboxNorm: new Normaliser(sbSide),
    outside,
    remove: () => rmTestTmp(dir),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Observed behaviour (one side of a comparison)
// ---------------------------------------------------------------------------------------------------------------------------------

export interface ChildCall {
  argv: string[];
  cwd: string;
  stdin: string;
  env: Record<string, string>;
}

export interface Observed {
  exit: number;
  stdout: string;
  stderr: string;
  /** The exact bytes of a stream that is not valid UTF-8 (the text is then latin1 and only for display): compared as bytes, never normalised. */
  rawStdout?: Buffer;
  rawStderr?: Buffer;
  /** Files written: path -> final bytes. */
  writes: Map<string, Buffer>;
  /** Removes, renames, mkdir, rmdir in call order. */
  ops: Exclude<Effect, { op: "write" }>[];
  children: ChildCall[];
}

const under = (p: string, dir: string): boolean => p === dir || p.startsWith(`${dir.replace(/[\\/]+$/, "")}/`) || p.startsWith(`${dir.replace(/[\\/]+$/, "")}\\`);

/**
 * The final state of an ordered effect list: the bytes each file holds at the end, at its final path (a write to a temp file followed by a
 * rename counts as a write at the new path), and the removes, renames and directory changes in call order.
 */
export function finalState(effects: readonly Effect[]): { writes: Map<string, Buffer>; ops: Observed["ops"] } {
  const writes = new Map<string, Buffer>();
  const ops: Observed["ops"] = [];
  for (const e of effects) {
    if (e.op === "write") {
      writes.set(e.path, blobBytes(e.blob));
      continue;
    }
    ops.push(e);
    if (e.op === "remove" || e.op === "rmdir") {
      for (const p of [...writes.keys()]) if (under(p, e.path)) writes.delete(p);
    } else if (e.op === "rename") {
      for (const p of [...writes.keys()]) {
        if (!under(p, e.from)) continue;
        const b = writes.get(p)!;
        writes.delete(p);
        writes.set(e.to + p.slice(e.from.length), b);
      }
    }
  }
  return { writes, ops };
}

function rawFields(out: Buffer | undefined, err: Buffer | undefined): { rawStdout?: Buffer; rawStderr?: Buffer } {
  return { ...(out ? { rawStdout: out } : {}), ...(err ? { rawStderr: err } : {}) };
}

/** A record effect with its paths' `..` segments resolved, as the port file root reports them. */
function effectResolved(e: Effect): Effect {
  if (e.op === "rename") return { ...e, from: resolveDots(e.from), to: resolveDots(e.to) };
  return { ...e, path: resolveDots(e.path) };
}

/** The recorded (Python) side of a record, as an Observed. */
export function observedOfRecord(r: ParityRecord): Observed {
  const { writes, ops } = finalState(r.effects.map(effectResolved));
  return {
    exit: r.exit,
    stdout: blobText(r.stdout),
    stderr: blobText(r.stderr),
    ...rawFields(rawOfBlob(r.stdout), rawOfBlob(r.stderr)),
    writes,
    ops,
    children: r.children.map((c) => ({ argv: c.argv, cwd: c.cwd, stdin: blobText(c.stdin), env: c.env })),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// 3. Replay spawner
// ---------------------------------------------------------------------------------------------------------------------------------

export interface Replay {
  spawn: Spawner;
  /** The calls the port made, in order. */
  calls: ChildCall[];
  /** `diverged at child k` once a call differed from the record or the record held no such call. */
  diverged(): string | undefined;
  /** Like `diverged()`, and also reports a record that holds more calls than the port made. */
  finish(): string | undefined;
}

export interface ReplayOptions {
  /** Maps the text of a recorded child answer (stdout, stderr) into the sandbox; a binary answer stays as recorded. Without it answers are returned as recorded. */
  mapOut?: (text: string) => string;
  /** Normaliser of the record's roots. */
  recordNorm: Normaliser;
  /** Normaliser of the sandbox roots (what the port passes). */
  sandboxNorm: Normaliser;
  /** Env the port sees: the delta of a call is taken against it. */
  baseEnv: Record<string, string>;
  /** The cwd a call without `cwd` runs in. */
  cwd: string;
}

function envDelta(env: Record<string, string> | undefined, base: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(env ?? {}).sort()) if (env![k] !== base[k]) out[k] = env![k]!;
  return out;
}

function canonCall(c: ChildCall, n: Normaliser): string {
  const env: Record<string, string> = {};
  for (const k of Object.keys(c.env).sort()) env[k] = n.text(c.env[k]!);
  return JSON.stringify({ argv: c.argv.map((a) => n.text(a)), cwd: n.text(c.cwd), stdin: n.text(c.stdin), env });
}

/** Answers child calls from the record in order. Starts no process. The first unequal call ends the replay. */
export function replaySpawner(children: readonly RecordedChild[], o: ReplayOptions): Replay {
  const calls: ChildCall[] = [];
  let diverged: string | undefined;
  const stop = (k: number): never => {
    diverged ??= `diverged at child ${k}`;
    throw new Error(diverged);
  };
  const spawn: Spawner = async (command: string, args: string[], options: SpawnOptions): Promise<SpawnResult> => {
    const k = calls.length;
    const call: ChildCall = {
      argv: [command, ...args],
      cwd: options.cwd ?? o.cwd,
      stdin: options.input ?? "",
      env: envDelta(options.env, o.baseEnv),
    };
    calls.push(call);
    if (diverged) return stop(k);
    const rec = children[k];
    if (!rec) return stop(k);
    const want: ChildCall = { argv: rec.argv, cwd: rec.cwd, stdin: blobText(rec.stdin), env: rec.env };
    if (canonCall(call, o.sandboxNorm) !== canonCall(want, o.recordNorm)) return stop(k);
    const answer = (b: Blob): string => (o.mapOut && rawOfBlob(b) === undefined ? o.mapOut(blobText(b)) : blobText(b));
    return {
      code: rec.exit,
      stdout: rec.output === "none" ? "" : answer(rec.stdout),
      stderr: rec.output === "none" ? "" : answer(rec.stderr),
      timedOut: false,
    };
  };
  return {
    spawn,
    calls,
    diverged: () => diverged,
    finish: () => diverged ?? (calls.length < children.length ? `diverged at child ${calls.length}` : undefined),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// 4. Comparison (the net-2 table)
// ---------------------------------------------------------------------------------------------------------------------------------

export type DiffKind = "exit" | "stdout" | "stderr" | "traceback" | "files" | "ops" | "children" | "guard";

export interface Difference {
  kind: DiffKind;
  /** The path, program or `child k` the difference is about. */
  at?: string;
  expected: string;
  actual: string;
}

export interface CompareOptions {
  expectedNorm: Normaliser;
  actualNorm: Normaliser;
  volatile?: readonly VolatileField[];
  /** A guard verdict: stdout, stderr (the reason text) and the exit code are compared as bytes, no normalisation. */
  guard?: boolean;
  /** Child calls are not observable on one side (the live runner): skip that comparison. */
  skipChildren?: boolean;
}

export interface Comparison {
  equal: boolean;
  diffs: Difference[];
  /** A Python traceback on the expected side: listed as "crash" for the parity-exception rule. */
  crash: boolean;
  /** `diverged at child k`, when the children differ. */
  diverged?: string;
}

const TRACEBACK = "Traceback (most recent call last):";
/** stderr ends with a traceback: the header, indented frames, and a final exception line. */
const endsWithTraceback = (s: string): boolean => {
  const lines = s.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  const at = lines.lastIndexOf(TRACEBACK);
  if (at < 0) return false;
  // After the header only frame lines (indented, or `File ...`) and the exception line(s) follow; the exception line is the last unindented line.
  const rest = lines.slice(at + 1);
  const exc = rest.findIndex((l) => l !== "" && !/^\s/.test(l));
  return exc >= 0;
};
const lastLine = (s: string): string => s.split(/\r?\n/).filter((l) => l.trim() !== "").pop() ?? "";
const clip = (s: string): string => (s.length > 300 ? `${s.slice(0, 300)}...` : s);
const isArgparse = (o: Observed): boolean => o.exit === 2 && /^usage: /m.test(o.stderr);

export function compareObserved(expected: Observed, actual: Observed, o: CompareOptions): Comparison {
  const diffs: Difference[] = [];
  const vol = o.volatile ?? [];
  const norm = (n: Normaliser, s: string): string => applyVolatile(n.text(s), vol);
  const push = (kind: DiffKind, expectedText: string, actualText: string, at?: string): void => {
    diffs.push({ kind, ...(at === undefined ? {} : { at }), expected: clip(expectedText), actual: clip(actualText) });
  };
  // Python crashed: an uncaught exception exits non-zero and its traceback ends stderr. A traceback printed with exit 0 is ordinary stderr.
  const crash = expected.exit !== 0 && !expected.rawStderr && endsWithTraceback(expected.stderr);
  // A stream that is not valid UTF-8 on either side: exact bytes, nothing normalised (a text side is its UTF-8 bytes).
  const bytesOf = (raw: Buffer | undefined, text: string): Buffer => raw ?? Buffer.from(text, "utf8");
  const rawDiff = (name: "stdout" | "stderr", ex: Observed["rawStdout"], ac: Observed["rawStdout"], et: string, at: string): boolean => {
    if (!ex && !ac) return false;
    if (!bytesOf(ex, et).equals(bytesOf(ac, at))) push(name, bytesOf(ex, et).toString("latin1"), bytesOf(ac, at).toString("latin1"));
    return true;
  };

  if (expected.exit !== actual.exit) push("exit", String(expected.exit), String(actual.exit));

  // Each stream follows its own row; a traceback relaxes the stderr comparison only.
  // A guard verdict is bytes on both streams (known limit for N4: no root mapping of paths inside a verdict); argparse only on stderr.
  const bytes = o.guard || (!crash && isArgparse(expected));
  const kind = o.guard ? "guard" : undefined;
  if (!o.guard && rawDiff("stdout", expected.rawStdout, actual.rawStdout, expected.stdout, actual.stdout)) {
    // compared as bytes above
  } else if (o.guard) {
    if (expected.stdout !== actual.stdout) push(kind ?? "stdout", expected.stdout, actual.stdout, kind && "stdout");
  } else {
    const so = norm(o.expectedNorm, expected.stdout);
    const sa = norm(o.actualNorm, actual.stdout);
    if (so !== sa) push("stdout", so, sa);
  }
  if (!o.guard && !crash && rawDiff("stderr", expected.rawStderr, actual.rawStderr, expected.stderr, actual.stderr)) {
    // compared as bytes above
  } else if (crash) {
    // Traceback body is not compared: exit code (above) and the last line (exception type), roots mapped.
    const a = norm(o.expectedNorm, lastLine(expected.stderr));
    const b = norm(o.actualNorm, lastLine(actual.stderr));
    if (a !== b) push("traceback", a, b);
  } else if (bytes) {
    if (expected.stderr !== actual.stderr) push(kind ?? "stderr", expected.stderr, actual.stderr, kind && "stderr");
  } else {
    const eo = norm(o.expectedNorm, expected.stderr);
    const ea = norm(o.actualNorm, actual.stderr);
    if (eo !== ea) push("stderr", eo, ea);
  }

  // Files written: same set of paths, same bytes (no modes, no times).
  const files = (w: Map<string, Buffer>, n: Normaliser): Map<string, string> => {
    const m = new Map<string, string>();
    for (const [p, b] of w) m.set(n.text(p), norm(n, decodeBytes(b)));
    return m;
  };
  const fe = files(expected.writes, o.expectedNorm);
  const fa = files(actual.writes, o.actualNorm);
  for (const p of [...new Set([...fe.keys(), ...fa.keys()])].sort()) {
    const x = fe.get(p);
    const y = fa.get(p);
    if (x === undefined) push("files", "(not written)", "written", p);
    else if (y === undefined) push("files", "written", "(not written)", p);
    else if (x !== y) push("files", x, y, p);
  }

  const opText = (op: Observed["ops"][number], n: Normaliser): string => {
    const t = (p: string): string => n.text(p);
    return op.op === "rename" ? `rename ${t(op.from)} -> ${t(op.to)}` : `${op.op} ${t(op.path)}`;
  };
  const oe = expected.ops.map((x) => opText(x, o.expectedNorm));
  const oa = actual.ops.map((x) => opText(x, o.actualNorm));
  if (JSON.stringify(oe) !== JSON.stringify(oa)) push("ops", oe.join("\n"), oa.join("\n"));

  let diverged: string | undefined;
  if (!o.skipChildren) {
    const n = Math.max(expected.children.length, actual.children.length);
    for (let k = 0; k < n; k++) {
      const x = expected.children[k];
      const y = actual.children[k];
      const cx = x ? canonCall(x, o.expectedNorm) : "(none)";
      const cy = y ? canonCall(y, o.actualNorm) : "(none)";
      if (cx !== cy) {
        diverged = `diverged at child ${k}`;
        push("children", cx, cy, `child ${k}`);
        break;
      }
    }
  }
  return { equal: diffs.length === 0, diffs, crash, ...(diverged ? { diverged } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// 5. Outcomes
// ---------------------------------------------------------------------------------------------------------------------------------

/** `stale` is assigned by the shadow worker (N4), not here. */
export type Outcome = "equal" | "explained" | "unfaithful" | "masked" | "skipped" | "unexplained";

/** A committed explained-difference rule: a difference it covers is "explained". */
export interface ExplainRule {
  id: string;
  reason: string;
  kind: DiffKind;
  /** Narrows the rule; no `match` covers every difference of the kind. */
  match?: (d: Difference) => boolean;
}

export interface Judgement {
  outcome: Outcome;
  diffs: Difference[];
  /** Ids of the rules that covered the differences (outcome `explained`). */
  rules: string[];
  crash: boolean;
  diverged?: string;
  reason?: string;
}

export interface JudgeInput {
  record: ParityRecord;
  /** The sandbox the run happened in. */
  sandbox: Sandbox;
  /** What the TypeScript port did. */
  actual: Observed;
  /**
   * What the Python replay did, when it was run: a difference from the record makes the record `unfaithful`. A replay equal to the record
   * shows the sandbox is faithful, so a read outside the roots no longer makes a port difference `unfaithful`.
   */
  pythonReplay?: Observed;
  volatile?: readonly VolatileField[];
  rules?: readonly ExplainRule[];
  guard?: boolean;
}

/** One record, one outcome. */
export function judge(i: JudgeInput): Judgement {
  const f = i.record.flags2;
  if (f.interactive || f.detached || f.capped || f.network) {
    const why = f.interactive ? "interactive" : f.detached ? "detached" : f.capped ? "capped" : "network";
    return { outcome: "skipped", diffs: [], rules: [], crash: false, reason: why };
  }
  if (f.masked) return { outcome: "masked", diffs: [], rules: [], crash: false };
  const expected = observedOfRecord(i.record);
  const base = { expectedNorm: i.sandbox.recordNorm, volatile: i.volatile, guard: i.guard };
  if (i.pythonReplay) {
    const p = compareObserved(expected, i.pythonReplay, { ...base, actualNorm: i.sandbox.sandboxNorm });
    if (!p.equal) return { outcome: "unfaithful", diffs: p.diffs, rules: [], crash: p.crash, ...(p.diverged ? { diverged: p.diverged } : {}) };
  }
  const c = compareObserved(expected, i.actual, { ...base, actualNorm: i.sandbox.sandboxNorm });
  const res = { diffs: c.diffs, crash: c.crash, ...(c.diverged ? { diverged: c.diverged } : {}) };
  if (c.equal) return { outcome: "equal", rules: [], ...res };
  // The record holds an input outside the five roots that the sandbox cannot give the port: the run is not faithful, not a port difference.
  if (i.sandbox.outside.length > 0 && !i.pythonReplay) {
    return { outcome: "unfaithful", rules: [], ...res, reason: `record read outside the roots: ${i.sandbox.outside.join(", ")}` };
  }
  const used = new Set<string>();
  for (const d of c.diffs) {
    const rule = (i.rules ?? []).find((r) => r.kind === d.kind && (!r.match || r.match(d)));
    if (!rule) return { outcome: "unexplained", rules: [], ...res };
    used.add(rule.id);
  }
  return { outcome: "explained", rules: [...used].sort(), ...res };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Running a port on a record (the shadow run, in process)
// ---------------------------------------------------------------------------------------------------------------------------------

export interface PortRun {
  observed: Observed;
  diverged?: string;
  sandbox: Sandbox;
}

/** Run `main` on a record: file access in the sandbox, child calls answered by the record, the recorded clock. The caller removes the sandbox. */
export async function runPortOnRecord(main: PortMain, record: ParityRecord): Promise<PortRun> {
  const sandbox = buildSandbox(record);
  // The sandbox redirects (home, agent dir, temp: the same as the live runner) first; the recorded env on top, so a key the record names keeps
  // its recorded value, with root paths mapped into the sandbox.
  const env: Record<string, string> = { ...sandboxEnv(sandbox.roots), ...homeEnv(sandbox.roots.home) };
  for (const [k, v] of Object.entries(record.env)) env[k] = sandbox.mapIn(v);
  const cwd = sandbox.mapPath(record.cwd);
  fs.mkdirSync(cwd, { recursive: true });
  const effects: Effect[] = [];
  const replay = replaySpawner(record.children, { recordNorm: sandbox.recordNorm, sandboxNorm: sandbox.sandboxNorm, baseEnv: env, cwd, mapOut: (t) => sandbox.mapIn(t) });
  const io: PortIo = {
    spawn: replay.spawn,
    fs: createFileRoot(sandbox.dir, { cwd, onEffect: (e) => effects.push(e) }),
    now: () => record.clock,
    stdin: sandbox.mapIn(blobText(record.stdin)),
    env,
    cwd,
    fetch: throwingFetch,
  };
  let out: PortOutput;
  try {
    out = await main(record.argv.map((a) => sandbox.mapIn(a)), io);
  } catch (e) {
    out = { exit: 70, stdout: "", stderr: `port threw: ${(e as Error).message}\n` };
  }
  const observed = observedOfEffects(out, effects, replay.calls);
  const div = replay.finish();
  return { observed, ...(div ? { diverged: div } : {}), sandbox };
}

function observedOfEffects(out: PortOutput, effects: Effect[], children: ChildCall[]): Observed {
  const { writes, ops } = finalState(effects);
  return { exit: out.exit, stdout: out.stdout, stderr: out.stderr, writes, ops, children };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// 6. Live differential runner
// ---------------------------------------------------------------------------------------------------------------------------------

let pythonOnce: Promise<PythonInfo | null> | undefined;

/** A Python 3.13+ found the way the adapter finds it (python.ts), or null. */
export function findPython(): Promise<PythonInfo | null> {
  pythonOnce ??= resolvePython({
    platform: process.platform,
    configPath: null,
    envPath: process.env.PI_FOREMAN_PYTHON ?? null,
    spawner: defaultSpawner,
  }).then((r) => (r.ok ? r.info : null));
  return pythonOnce;
}

/** Python for a parity test: skips the test when none is found; fails it when `CI` is set (the rule of the first plan). */
export async function needPython(
  t: Pick<TestContext, "skip">,
  find: () => Promise<PythonInfo | null> = findPython,
  env: Record<string, string | undefined> = process.env,
): Promise<PythonInfo | undefined> {
  const info = await find();
  if (info) return info;
  if (env.CI) throw new Error("parity tests need Python 3.13+ and none was found (CI is set)");
  t.skip("no Python 3.13+ found locally");
  return undefined;
}

/** The names of the sandbox directories of the live runner: the same five roots as a record. */
function liveRoots(dir: string): RecordRoots {
  return { home: path.join(dir, "home"), agentDir: path.join(dir, "agent"), cwd: path.join(dir, "cwd"), repoTop: path.join(dir, "repo"), tmp: path.join(dir, "tmp") };
}

/** The temp redirects of tests/_isolation.py, pointed into a sandbox. */
export function sandboxEnv(roots: RecordRoots): Record<string, string> {
  return {
    FOREMAN_TEST_TMP_ROOT: roots.tmp,
    PI_FOREMAN_TEST_TMP: roots.tmp,
    PI_FOREMAN_TEST_AGENT_DIR: roots.agentDir,
    PI_CODING_AGENT_DIR: roots.agentDir,
    TMPDIR: roots.tmp,
    TEMP: roots.tmp,
    TMP: roots.tmp,
  };
}

/** The variables Python's `expanduser` reads (HOME on POSIX; USERPROFILE, then HOMEDRIVE+HOMEPATH on Windows), all pointed at the sandbox home. */
export function homeEnv(home: string): Record<string, string> {
  const env: Record<string, string> = { HOME: home, USERPROFILE: home };
  if (process.platform === "win32") {
    const root = path.parse(home).root;
    env.HOMEDRIVE = root.replace(/[\\/]+$/, "");
    env.HOMEPATH = home.slice(root.length - 1);
  }
  return env;
}

// Known limit for N4: the live runner sees effects only as the difference of two snapshots, so removes and renames come out sorted, not in call order.
function snapshot(dir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.set(p, fs.readFileSync(p));
    }
  };
  walk(dir);
  return out;
}

/** The live Python process with its output as raw bytes (the repo spawner decodes UTF-8 and would lose invalid bytes). */
function runPythonRaw(exe: string, args: string[], o: { input: string; env: Record<string, string>; cwd: string; timeoutMs: number }): { code: number | null; stdout: Buffer; stderr: Buffer; error?: Error; timedOut: boolean } {
  const r = spawnSync(exe, args, { input: o.input, env: o.env, cwd: o.cwd, timeout: o.timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return { code: r.status, stdout: r.stdout ?? Buffer.alloc(0), stderr: r.stderr ?? Buffer.alloc(0), ...(r.error ? { error: r.error } : {}), timedOut };
}

function observedOfSnapshots(out: PortOutput, before: Map<string, Buffer>, after: Map<string, Buffer>, raw?: { stdout?: Buffer; stderr?: Buffer }): Observed {
  const writes = new Map<string, Buffer>();
  for (const [p, b] of after) {
    const was = before.get(p);
    if (!was || !was.equals(b)) writes.set(p, b);
  }
  const ops: Observed["ops"] = [...before.keys()].filter((p) => !after.has(p)).sort().map((p) => ({ op: "remove", path: p }));
  return { exit: out.exit, stdout: out.stdout, stderr: out.stderr, ...rawFields(raw?.stdout, raw?.stderr), writes, ops, children: [] };
}

export interface LiveCase {
  /** A script file or a `-c` snippet. */
  python: { script: string } | { code: string };
  main: PortMain;
  argv?: string[];
  stdin?: string;
  /** The env allowlist both sides get (the temp redirects of the sandbox are added). */
  env?: Record<string, string>;
  /** Files of the starting tree, relative to the cwd directory of the sandbox. */
  files?: Record<string, string>;
  /** Interpreter flag sets the module declares (one run each); default one run without flags. */
  flagSets?: string[][];
  volatile?: readonly VolatileField[];
  guard?: boolean;
  /** ms epoch the port sees as now; default the start of the call. */
  clock?: number;
  /** Per-run timeout of the Python side; default 60 s. */
  timeoutMs?: number;
}

export interface LiveResult {
  flags: string[];
  comparison: Comparison;
  python: Observed;
  ts: Observed;
}

/** The parity hook (scripts/parity_hook.py), which cover mode runs a script case through. */
export const PARITY_HOOK = path.resolve(import.meta.dirname, "..", "..", "..", "scripts", "parity_hook.py");

/**
 * The Python argv of a live case. With the cover key set (PI_FOREMAN_PARITY_COVER, an absolute dir) a script case runs through the hook's cover mode and a `-c` case,
 * which the hook cannot follow, is noted to <key>/not-followed-live.jsonl. Key unset: `[...flags, script|-c code, ...argv]`, byte-identical to before.
 */
export function liveArgv(flags: string[], c: LiveCase, argv: string[], key: string | undefined = process.env.PI_FOREMAN_PARITY_COVER): string[] {
  if (!key) return [...flags, ...("script" in c.python ? [c.python.script] : ["-c", c.python.code]), ...argv];
  const out = path.resolve(key);
  if ("script" in c.python) return [...flags, PARITY_HOOK, "cover", "--out", out, "--", c.python.script, ...argv];
  try {
    fs.mkdirSync(out, { recursive: true });
    fs.appendFileSync(path.join(out, "not-followed-live.jsonl"), `${JSON.stringify({ kind: "live-c", case: c.python.code })}\n`);
  } catch {
    // best effort: a note that cannot be written never fails a parity test
  }
  return [...flags, "-c", c.python.code, ...argv];
}

function liveSandbox(files: Record<string, string>): { dir: string; roots: RecordRoots; cwd: string } {
  const dir = fs.realpathSync.native(mkTestTmp("pf-live-"));
  const roots = liveRoots(dir);
  for (const r of Object.values(roots)) fs.mkdirSync(r, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(roots.cwd, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return { dir, roots, cwd: roots.cwd };
}

/**
 * Runs the Python script and the TypeScript `main` on the same argv, stdin, env allowlist and file tree, once per flag set, and compares
 * (files written, removes, exit, stdout, stderr). Each side has its own copy of the tree. A child call of the port fails: the live runner is hermetic.
 */
export async function runLive(python: PythonInfo, c: LiveCase): Promise<LiveResult[]> {
  const results: LiveResult[] = [];
  for (const flags of c.flagSets ?? [[]]) {
    const py = liveSandbox(c.files ?? {});
    const ts = liveSandbox(c.files ?? {});
    try {
      const baseEnv = c.env ?? {};
      const sysRoot: Record<string, string> = process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
      const pyEnv = { ...baseEnv, ...sandboxEnv(py.roots), ...homeEnv(py.roots.home), ...sysRoot };
      const tsEnv = { ...baseEnv, ...sandboxEnv(ts.roots), ...homeEnv(ts.roots.home), ...sysRoot };
      const argv = c.argv ?? [];
      const stdin = c.stdin ?? "";
      const pyBefore = snapshot(py.dir);
      const r = runPythonRaw(python.executable, liveArgv(flags, c, argv), { input: stdin, env: pyEnv, cwd: py.cwd, timeoutMs: c.timeoutMs ?? 60_000 });
      if (r.error || r.timedOut) throw new Error(`python did not run: ${r.error?.message ?? "timed out"}`);
      const pyObs = observedOfSnapshots(
        { exit: r.code ?? -1, stdout: decodeBytes(r.stdout), stderr: decodeBytes(r.stderr) },
        pyBefore,
        snapshot(py.dir),
        { stdout: isUtf8(r.stdout) ? undefined : r.stdout, stderr: isUtf8(r.stderr) ? undefined : r.stderr },
      );
      const tsBefore = snapshot(ts.dir);
      const io: PortIo = {
        spawn: throwingSpawner,
        fs: createFileRoot(ts.dir, { cwd: ts.cwd }),
        now: () => c.clock ?? Date.now(),
        stdin,
        env: tsEnv,
        cwd: ts.cwd,
        fetch: throwingFetch,
      };
      let out: PortOutput;
      try {
        out = await c.main(argv, io);
      } catch (e) {
        out = { exit: 70, stdout: "", stderr: `port threw: ${(e as Error).message}\n` };
      }
      const tsObs = observedOfSnapshots(out, tsBefore, snapshot(ts.dir));
      const comparison = compareObserved(pyObs, tsObs, {
        expectedNorm: new Normaliser({ ...py.roots }),
        actualNorm: new Normaliser({ ...ts.roots }),
        volatile: c.volatile,
        guard: c.guard,
        skipChildren: true,
      });
      results.push({ flags, comparison, python: pyObs, ts: tsObs });
    } finally {
      rmTestTmp(py.dir);
      rmTestTmp(ts.dir);
    }
  }
  return results;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// 7. No-direct-spawn check
// ---------------------------------------------------------------------------------------------------------------------------------

export interface DirectAccess {
  line: number;
  what: "child_process" | "fs" | "fetch" | "net" | "module" | "spawn" | "builtin";
  text: string;
}

const REGEX_AFTER = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const REGEX_KEYWORDS = /(?:^|[^\w$])(?:return|typeof|case|do|else|in|of|void|delete|throw|new|instanceof|yield|await)$/;

/**
 * Source with comments blanked (newlines kept); string contents stay (blanked with `blankStrings`), so imports are still visible.
 * Regex literals are skipped as one token, and `${}` of a template is code. After `)` a `/` is a division or a regex (`if (x) /re/`):
 * `parenRegex` reads it as a regex; `findDirectAccess` scans both readings and flags what either finds.
 */
function stripComments(src: string, blankStrings = false, parenRegex = false): string {
  let out = "";
  let i = 0;
  const n = src.length;
  const put = (c: string, blank: boolean): void => {
    out += blank && c !== "\n" ? " " : c;
  };
  const quoted = (q: string): void => {
    out += src[i++]!;
    while (i < n && src[i] !== q) {
      if (src[i] === "\\" && i + 1 < n) {
        put(src[i++]!, blankStrings);
      } else if (q === "`" && src[i] === "$" && src[i + 1] === "{") {
        out += "${";
        i += 2;
        code(true);
        out += "}";
        continue;
      }
      if (i < n) put(src[i++]!, blankStrings);
    }
    if (i < n) out += src[i++]!;
  };
  const regex = (): boolean => {
    let j = i + 1;
    let inClass = false;
    while (j < n && src[j] !== "\n") {
      const c = src[j]!;
      if (c === "\\") j++;
      else if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
      j++;
    }
    if (j >= n || src[j] !== "/") return false;
    out += "/";
    for (let k = i + 1; k < j; k++) put(src[k]!, blankStrings);
    out += "/";
    i = j + 1;
    return true;
  };
  function code(untilBrace: boolean): void {
    let depth = 0;
    while (i < n) {
      const ch = src[i]!;
      const next = src[i + 1];
      if (ch === "/" && next === "/") {
        while (i < n && src[i] !== "\n") i++;
      } else if (ch === "/" && next === "*") {
        i += 2;
        while (i < n && !(src[i] === "*" && src[i + 1] === "/")) out += src[i++] === "\n" ? "\n" : " ";
        i += 2;
      } else if (ch === '"' || ch === "'" || ch === "`") {
        quoted(ch);
      } else if (ch === "/") {
        const prev = out.trimEnd().slice(-1);
        const wordBefore = REGEX_KEYWORDS.test(out.trimEnd());
        if ((REGEX_AFTER.has(prev) || wordBefore || (parenRegex && prev === ")")) && regex()) continue;
        out += src[i++]!;
      } else if (ch === "{") {
        depth++;
        out += src[i++]!;
      } else if (ch === "}") {
        if (untilBrace && depth === 0) {
          i++;
          return;
        }
        depth--;
        out += src[i++]!;
      } else {
        out += src[i++]!;
      }
    }
  }
  code(false);
  return out;
}

// `sqlite` exists only as `node:sqlite`; the other names also have a bare spelling. A module name may stand in a template literal without `${}`.
const MODULES = "(?:node:)?(child_process|fs(?:\\/promises)?|http2?|https|net|dgram|tls|worker_threads|vm|inspector(?:\\/promises)?)|node:(sqlite)";
const FROM = "(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\brequire\\s*\\(\\s*)";
const IMPORT_RE = new RegExp(`${FROM}["'\`](?:${MODULES})["'\`]`, "g");
// The repo's own spawner (`defaultSpawner` and the rest of spawn.ts), however the path is spelled.
// Relative, absolute (`/x`, `C:\\x`) or `file://` path.
// Case-insensitive: a case-folding file system opens `../Spawn.ts`.
const SPAWN_TS_RE = new RegExp(`${FROM}["'\`](?:\\.{1,2}\\/|\\/|[A-Za-z]:[\\\\/]|file:\\/\\/)(?:[^"'\`]*[\\\\/])?spawn(?:\\.[cm]?[tj]s)?["'\`]`, "gi");
const BUILTIN_RE = /\b(?:getBuiltinModule|createRequire)\b|\bprocess\s*\.\s*(?:binding|dlopen)\b/g;
const GLOBAL_FETCH_RE = /(?<![\w$.])fetch\s*(?:\(|`)|\bglobalThis\s*\.\s*fetch\b/g;

/**
 * Direct child_process, node:fs, network module, worker/vm/inspector/sqlite module, spawn.ts, module-loader, process.binding or global fetch
 * use in a port module's source; everything must go through `io`, and a port calls `io.fetch(` (a bare `fetch(` is always flagged).
 * The check reads one file: it is not transitive. A helper module that touches fs is found only when the check runs on that file too;
 * the throwing `io` of `guardedIo` (the runtime test) is the backstop.
 * Known limits (not detected): `globalThis["fetch"]`, `(0, fetch)()`, an alias of fetch, computed `process[...]` access, dynamic imports
 * built from concatenated strings, `WebSocket`, `node:cluster`, `node:wasi`, `import { dlopen } from "node:process"`, a `require` alias,
 * unicode escapes inside module strings; and the live runner's effect view is a before/after snapshot only (no call order).
 * Other known limits of the kit: `file:///` roots are not mapped; a traceback's last line may be a post-exception line; the removal of an
 * env key is not visible to replay; a dangling symlink in a writeFile target is not handled (no sandbox creates symlinks).
 */
export function findDirectAccess(source: string): DirectAccess[] {
  const lines = source.split("\n");
  const out: DirectAccess[] = [];
  const seen = new Set<string>();
  for (const parenRegex of [false, true]) {
    const code = stripComments(source, false, parenRegex);
    const bare = stripComments(source, true, parenRegex);
    const add = (idx: number, what: DirectAccess["what"]): void => {
      const line = code.slice(0, idx).split("\n").length;
      if (seen.has(`${line}:${what}`)) return;
      seen.add(`${line}:${what}`);
      out.push({ line, what, text: (lines[line - 1] ?? "").trim() });
    };
    scanAccess(code, bare, add);
  }
  return out.sort((a, b) => a.line - b.line);
}

function scanAccess(code: string, bare: string, add: (idx: number, what: DirectAccess["what"]) => void): void {
  const label = (m: string): DirectAccess["what"] =>
    m === "child_process" ? "child_process" : m.startsWith("fs") ? "fs" : /^(worker_threads|vm|inspector|sqlite)/.test(m) ? "module" : "net";
  for (const m of code.matchAll(IMPORT_RE)) add(m.index, label(m[1] ?? m[2]!));
  for (const m of code.matchAll(SPAWN_TS_RE)) add(m.index, "spawn");
  for (const m of bare.matchAll(BUILTIN_RE)) add(m.index, "builtin");
  // `globalThis.process.mainModule.require` and similar escapes are out of scope: a reviewer reads the port.
  for (const m of bare.matchAll(GLOBAL_FETCH_RE)) add(m.index, "fetch");
}

/** Reads a port module and runs `findDirectAccess`; relative to nothing, an absolute or cwd-relative path. */
export function checkPortFile(file: string): DirectAccess[] {
  return findDirectAccess(fs.readFileSync(file, "utf8"));
}
