// Test side of the replay kit for the TypeScript move (net 2). The kit itself lives in ../paritykit.ts (production: the shadow worker uses it);
// this file re-exports it under the old names and keeps what only tests need: the wrappers that put sandboxes under the test temp base,
// the live differential runner (Python vs TS `main`) and the no-direct-spawn check.
// Not a test: the test glob matches only *.test.ts. The parts that start Python (live runner, `findPython`) go away in step 30.
import { spawnSync } from "node:child_process";
import { runChildSync } from "./_childrun.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { resolvePython, type PythonInfo } from "../python.ts";
import { defaultSpawner } from "../spawn.ts";
import {
  buildSandbox as kitBuildSandbox,
  compareObserved,
  createFileRoot,
  decodeBytes,
  homeEnv,
  isUtf8,
  Normaliser,
  pythonStdoutSurrogateEscape,
  rawFields,
  runPortOnRecord as kitRunPortOnRecord,
  sandboxEnv,
  throwingFetch,
  throwingSpawner,
  type Comparison,
  type Observed,
  type ParityRecord,
  type PortIo,
  type PortMain,
  type PortOutput,
  type PortRun,
  type RecordRoots,
  type Sandbox,
  type TmpBase,
  type VolatileField,
} from "../paritykit.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

export * from "../paritykit.ts";

const testBase: TmpBase = { make: mkTestTmp, remove: rmTestTmp };

/** `paritykit.buildSandbox` with the sandbox under the test temp base. */
export function buildSandbox(record: ParityRecord): Sandbox {
  return kitBuildSandbox(record, testBase);
}

/** `paritykit.runPortOnRecord` with the sandbox under the test temp base. */
export function runPortOnRecord(main: PortMain, record: ParityRecord): Promise<PortRun> {
  return kitRunPortOnRecord(main, record, { base: testBase });
}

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

const unidataOnce = new Map<string, string>();
/** unicodedata.unidata_version of the interpreter, measured once per interpreter with the flags of the guard parity harness (`-X utf8 -E -s`). */
export function pyUnidataVersion(py: { executable: string }): string {
  let v = unidataOnce.get(py.executable);
  if (v === undefined) {
    const r = runChildSync(py.executable, ["-X", "utf8", "-E", "-s", "-c", "import unicodedata;print(unicodedata.unidata_version)"], { encoding: "utf8" });
    v = r.status === 0 ? r.stdout.trim() : `unknown (exit ${r.status})`;
    unidataOnce.set(py.executable, v);
  }
  return v;
}

/** The names of the sandbox directories of the live runner: the same five roots as a record. */
function liveRoots(dir: string): RecordRoots {
  return { home: path.join(dir, "home"), agentDir: path.join(dir, "agent"), cwd: path.join(dir, "cwd"), repoTop: path.join(dir, "repo"), tmp: path.join(dir, "tmp") };
}


// Known limit for N4: the live runner sees effects only as the difference of two snapshots, so removes and renames come out sorted, not in call order.
export function snapshot(dir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  // Entry names are read as bytes: a non-UTF-8 name would decode to U+FFFD and its path would no longer exist. The key uses the
  // surrogateescape mapping of Python's os.fsdecode (a stray byte 0x80-0xFF becomes U+DC80+), the read uses the raw bytes.
  const walk = (dirKey: string, dirRaw: Buffer): void => {
    // No Dirent: Bun gives bare Buffers for the buffer encoding.
    for (const nameRaw of fs.readdirSync(dirRaw, { encoding: "buffer" })) {
      const key = path.join(dirKey, fsdecode(nameRaw));
      const raw = Buffer.concat([dirRaw, Buffer.from(path.sep), nameRaw]);
      const e = fs.lstatSync(raw);
      if (e.isDirectory()) walk(key, raw);
      else if (e.isFile()) out.set(key, fs.readFileSync(raw));
    }
  };
  walk(dir, Buffer.from(dir));
  return out;
}

/** Python's os.fsdecode on POSIX (UTF-8 with surrogateescape): valid sequences decode, each other byte becomes U+DC00+byte. */
export function fsdecode(b: Buffer): string {
  const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let s = "";
  for (let i = 0; i < b.length; ) {
    const lead = b[i]!;
    const len = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc2 ? 2 : 0;
    let piece: string | undefined;
    if (len > 0 && i + len <= b.length) {
      try {
        piece = dec.decode(b.subarray(i, i + len));
      } catch {
        piece = undefined;
      }
    }
    if (piece === undefined) {
      s += String.fromCharCode(0xdc00 + lead);
      i += 1;
    } else {
      s += piece;
      i += len;
    }
  }
  return s;
}

/**
 * The live Python process with its output as raw bytes (the repo spawner decodes UTF-8 and would lose invalid bytes). Its stdin is a regular file
 * in a temp dir of its own (the snapshots do not see it): `input` would fill a pipe only after the start, and a script that reads what is ready
 * at its first look (foreman_worktree_setup.py) can then find nothing.
 */
function runPythonRaw(exe: string, args: string[], o: { input: string; env: Record<string, string>; cwd: string; timeoutMs: number }): { code: number | null; stdout: Buffer; stderr: Buffer; error?: Error; timedOut: boolean } {
  const dir = mkTestTmp("pf-live-stdin-");
  let fd: number | undefined;
  try {
    const file = path.join(dir, "stdin");
    fs.writeFileSync(file, Buffer.from(o.input, "utf8"));
    fd = fs.openSync(file, "r");
    const r = spawnSync(exe, args, { stdio: [fd, "pipe", "pipe"], env: o.env, cwd: o.cwd, timeout: o.timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
    return { code: r.status, stdout: r.stdout ?? Buffer.alloc(0), stderr: r.stderr ?? Buffer.alloc(0), ...(r.error ? { error: r.error } : {}), timedOut };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    rmTestTmp(dir);
  }
}

function observedOfSnapshots(out: PortOutput, before: Map<string, Buffer>, after: Map<string, Buffer>, raw?: { stdout?: Buffer; stderr?: Buffer }): Observed {
  const writes = new Map<string, Buffer>();
  for (const [p, b] of after) {
    const was = before.get(p);
    if (!was || !was.equals(b)) writes.set(p, b);
  }
  const ops: Observed["ops"] = [...before.keys()].filter((p) => !after.has(p)).sort().map((p) => ({ op: "remove", path: p }));
  return { exit: out.exit, stdout: out.stdout, stderr: out.stderr, ...rawFields(raw?.stdout ?? out.rawStdout, raw?.stderr), writes, ops, children: [] };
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
  /** Runs once per side after the files are written (symlinks, a tree the files cannot name); gets the roots of that side's sandbox. */
  setup?: (roots: RecordRoots) => void;
  /** Interpreter flag sets the module declares (one run each); default one run without flags. */
  flagSets?: string[][];
  volatile?: readonly VolatileField[];
  guard?: boolean;
  /** ms epoch the port sees as now; default the start of the call. */
  clock?: number;
  /** Per-run timeout of the Python side; default 60 s. */
  timeoutMs?: number;
  fetch?: typeof fetch;
  spawn?: PortIo["spawn"];
  /** Absolute path inside the TS sandbox or relative to its cwd. */
  packageRoot?: string;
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

function liveSandbox(files: Record<string, string>, setup?: (roots: RecordRoots) => void): { dir: string; roots: RecordRoots; cwd: string } {
  const dir = fs.realpathSync.native(mkTestTmp("pf-live-"));
  const roots = liveRoots(dir);
  for (const r of Object.values(roots)) fs.mkdirSync(r, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(roots.cwd, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  setup?.(roots);
  return { dir, roots, cwd: roots.cwd };
}

/**
 * Runs the Python script and the TypeScript `main` on the same argv, stdin, env allowlist and file tree, once per flag set, and compares
 * (files written, removes, exit, stdout, stderr). Each side has its own copy of the tree. The port's spawn and fetch fail unless the case overrides them.
 */
export async function runLive(python: PythonInfo, c: LiveCase): Promise<LiveResult[]> {
  const results: LiveResult[] = [];
  for (const flags of c.flagSets ?? [[]]) {
    const py = liveSandbox(c.files ?? {}, c.setup);
    const ts = liveSandbox(c.files ?? {}, c.setup);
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
        spawn: c.spawn ?? throwingSpawner,
        fs: createFileRoot(ts.dir, { cwd: ts.cwd }),
        now: () => c.clock ?? Date.now(),
        stdin,
        env: tsEnv,
        cwd: ts.cwd,
        fetch: c.fetch ?? throwingFetch,
        stdoutSurrogateEscape: pythonStdoutSurrogateEscape(flags, tsEnv),
        ...(c.packageRoot !== undefined ? { packageRoot: c.packageRoot } : {}),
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
