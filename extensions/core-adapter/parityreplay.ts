// One record through the shadow run (step N4 of the ts move): the Python replay in a throw-away sandbox through the recorder's replay mode
// (scripts/parity_hook.py `replay`), the faithful check against the record and, when a port is registered, the port run and its comparison.
// Used by the worker's per-record child (`parity-cli.ts shadow-one`), by `foreman parity replay` and by the export. Temporary migration
// tooling (removed with the worker, step 31).
import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { HOOK_PATH, logHookError } from "./parityflag.mjs";
import {
  blobBytes,
  blobText,
  compareObserved,
  createFileRoot,
  decodeBytes,
  finalState,
  fromHookRecord,
  hostPathEnv,
  homeEnv,
  isUtf8,
  judge,
  observedOfRecord,
  rawFields,
  buildSandbox,
  UnsafeRootError,
  runPortOnRecord,
  sandboxEnv,
  strictlyInside,
  tempMap,
  type Blob,
  type Effect,
  type Observed,
  type ParityRecord,
  type PortIo,
  type PortMain,
  type PortRun,
  type RunOptions,
  type Sandbox,
  type TmpBase,
} from "./paritykit.ts";
import { isSandboxRefusal } from "./hookio.ts";
import { blobsDir, dayText, idNoHashOf, loadRecordJson, type RecordRef } from "./paritycorpus.ts";
import { moduleData, opOfRecord, testSeamsOn, PACKAGE_ROOT, portHash, portOf, pkgVersion, type ModuleData } from "./parity-ports.ts";
import { resolvePython, type PythonInfo } from "./python.ts";
import { pyPathFor } from "./pypath.ts";
import { defaultSpawner } from "./spawn.ts";

// ---------------------------------------------------------------------------------------------------------------------------------
// Outcome lines
// ---------------------------------------------------------------------------------------------------------------------------------

export type ShadowOutcome = "equal" | "explained" | "unexplained" | "unfaithful" | "stale" | "masked" | "skipped";

/** One line of `parity/shadow/<module>.jsonl`: no paths, no contents. */
export interface OutcomeLine {
  v: 1;
  at: string;
  id: string;
  idNoHash: string;
  module: string;
  op: string;
  recordDay: string;
  os: string;
  scriptHash: string;
  scriptHashNow?: string;
  portHash: string;
  pkgVersion: string;
  outcome: ShadowOutcome;
  reason?: string;
  faithful: boolean;
  divergedAt?: number;
  ms: number;
}

/** The fields of an outcome line that the record itself gives; the caller adds the result. */
export function lineBase(parityDir: string, ref: RecordRef, json: unknown, record: ParityRecord | undefined): Omit<OutcomeLine, "outcome" | "faithful" | "ms" | "at"> {
  const j = (typeof json === "object" && json !== null ? json : {}) as Record<string, unknown>;
  return {
    v: 1,
    id: ref.id,
    idNoHash: idNoHashOf(json),
    module: ref.module,
    op: record ? opOfRecord(ref.module, record) : "other",
    recordDay: dayText(ref.day),
    os: typeof j.os === "string" ? j.os : "unknown",
    scriptHash: typeof j.scriptHash === "string" ? j.scriptHash : "",
    portHash: portHash(ref.module),
    pkgVersion: pkgVersion(),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The Python replay
// ---------------------------------------------------------------------------------------------------------------------------------

export interface ReplayInput {
  record: ParityRecord;
  /** Where the sandbox is built. */
  base: TmpBase;
  python: PythonInfo;
  /** The harness script (absolute). */
  script: string;
  data: ModuleData;
  /** Line coverage file for the hook's `--cover` (export); none by default. */
  coverFile?: string;
  /** Budget for the replay process; it is killed after that. */
  timeoutMs?: number;
  hook?: string;
  /** The script hash the record was made with (default `record.scriptHash`). */
  scriptHashRecorded?: string;
}

/** Faithful: the replay equals the record. Else why not: `stale` (the script changed since), `unfaithful`, or `skipped` (the replay could not run). */
export type Faithful = { faithful: true } | { faithful: false; outcome: "stale" | "unfaithful" | "skipped"; reason: string; divergedAt?: number };

export interface ReplayResult {
  verdict: Faithful;
  /** The sandbox the replay ran in; the caller removes it. */
  sandbox: Sandbox;
  /** What the replay did, with the process's own streams and exit (the reference for a port run); undefined when no result came back. */
  observed?: Observed;
  /** The hook's observed record, translated. */
  observedRecord?: ParityRecord;
  scriptHashNow?: string;
  /** The volatile field whose pattern Python rejected (verdict `skipped` / `bad-volatile`). */
  badVolatile?: string;
}

/** The record's `clock` ms as ISO text, as the hook writes it. */
const isoOf = (ms: number): string => new Date(ms).toISOString();

type StreamEntry = null | { text: string } | { b64: string };
const streamOf = (b: Blob): StreamEntry => (typeof b === "string" ? { text: b } : { b64: b.b64 });

/** Every file and folder of a sandbox gets the recorded clock as modification time (an accepted gap: relative ages are lost). */
function setTimes(dir: string, ms: number): void {
  const t = new Date(ms);
  const walk = (d: string): void => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      try {
        if (!e.isSymbolicLink()) fs.utimesSync(p, t, t);
      } catch {
        // best effort
      }
    }
  };
  walk(dir);
}

/** The hook's replay manifest for a record in a sandbox. */
export function buildManifest(record: ParityRecord, sandbox: Sandbox, data: ModuleData, scriptHashRecorded: string, blobs = ""): Record<string, unknown> {
  const roots: [string, string][] = [];
  const seen = new Set<string>();
  for (const n of ["home", "agentDir", "cwd", "repoTop", "tmp"] as const) {
    const rec = record.roots[n];
    if (!rec || seen.has(rec)) continue;
    seen.add(rec);
    roots.push([rec, sandbox.roots[n]]);
  }
  return {
    v: 1,
    roots,
    recordTmp: record.roots.tmp,
    sandboxTmp: sandbox.roots.tmp,
    recordCreated: tempMap(record.effects, record.roots.tmp, true).names,
    sandbox: sandbox.dir,
    clock: isoOf(record.clock),
    scriptHashRecorded,
    volatile: data.volatileSpec,
    blobs,
    children: record.children.map((c) => ({
      argv: c.argv,
      cwd: c.cwd && c.cwd !== record.cwd ? c.cwd : null,
      stdin: streamOf(c.stdin),
      envDelta: c.env,
      exit: c.exit,
      stdout: c.output === "none" ? null : streamOf(c.stdout),
      stderr: c.output === "none" ? null : streamOf(c.stderr),
      output: c.output ?? "captured",
      error: c.error ?? null,
    })),
  };
}

interface Proc {
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  error?: Error;
}

function runProc(exe: string, args: string[], o: { cwd: string; env: Record<string, string>; input: Buffer; timeoutMs: number }): Promise<Proc> {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    let done = false;
    const finish = (p: Proc): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(p);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // gone
      }
    }, o.timeoutMs);
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    child.on("error", (e) => finish({ code: null, stdout: Buffer.concat(out), stderr: Buffer.concat(err), timedOut, error: e }));
    child.on("close", (code) => finish({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err), timedOut }));
    child.stdin.on("error", () => undefined);
    child.stdin.end(o.input);
  });
}

type Raw = Record<string, unknown>;

/**
 * Runs the record's script in a fresh sandbox through the hook's replay mode and decides whether the replay is faithful (the record's streams,
 * exit, effects and children, under root mapping, each side's temp-name map and the module's volatile rules). No process the script starts
 * runs; the hook answers each from the record.
 */
export async function replayInSandbox(i: ReplayInput): Promise<ReplayResult> {
  const { record } = i;
  const sandbox = buildSandbox(record, i.base);
  setTimes(sandbox.dir, record.clock);
  const out = path.join(sandbox.dir, "replay-out");
  fs.mkdirSync(out, { recursive: true });
  const cwd = sandbox.mapPath(record.cwd);
  fs.mkdirSync(cwd, { recursive: true });
  const manifestFile = path.join(sandbox.dir, "replay-manifest.json");
  fs.writeFileSync(manifestFile, JSON.stringify(buildManifest(record, sandbox, i.data, i.scriptHashRecorded ?? record.scriptHash)));
  const env: Record<string, string> = { ...sandboxEnv(sandbox.roots), ...homeEnv(sandbox.roots.home), ...hostPathEnv() };
  for (const [k, v] of Object.entries(record.env)) env[k] = sandbox.mapIn(v);
  const stdin = typeof record.stdin === "string" ? Buffer.from(sandbox.mapIn(record.stdin), "utf8") : blobBytes(record.stdin);
  const args = [
    ...record.flags,
    "-B",
    i.hook ?? HOOK_PATH,
    "replay",
    "--manifest",
    manifestFile,
    "--out",
    out,
    ...(i.coverFile ? ["--cover", i.coverFile] : []),
    "--",
    i.script,
    ...record.argv.map((a) => sandbox.mapIn(a)),
  ];
  const proc = await runProc(i.python.executable, args, { cwd, env, input: stdin, timeoutMs: i.timeoutMs ?? 55_000 });
  if (proc.error || proc.timedOut) {
    return { sandbox, verdict: { faithful: false, outcome: "skipped", reason: proc.timedOut ? "timeout" : "replay-start" } };
  }
  let raw: Raw | undefined;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(out, "observed.json"), "utf8")) as Raw;
  } catch {
    raw = undefined;
  }
  if (!raw) return { sandbox, verdict: { faithful: false, outcome: "unfaithful", reason: "replay-no-result" } };
  if (raw.outcome === "skipped" && raw.reason === "guard-fault") return { sandbox, verdict: { faithful: false, outcome: "skipped", reason: "guard-fault" } };
  const hooked = fromHookRecord(raw, path.join(out, "blobs"));
  const observedRecord = hooked.record;
  const scriptHashNow = typeof raw.scriptHashNow === "string" ? raw.scriptHashNow : undefined;
  const rawStdout = isUtf8(proc.stdout) ? undefined : proc.stdout;
  const rawStderr = isUtf8(proc.stderr) ? undefined : proc.stderr;
  const base = observedOfRecord(observedRecord);
  const observed: Observed = { ...base, exit: proc.code ?? -1, stdout: decodeBytes(proc.stdout), stderr: decodeBytes(proc.stderr), ...rawFields(rawStdout, rawStderr) };
  const result = { sandbox, observed, observedRecord, ...(scriptHashNow ? { scriptHashNow } : {}) };
  if (raw.outcome === "skipped") {
    const bv = raw.reason === "bad-volatile" && typeof raw.badVolatile === "string" ? { badVolatile: raw.badVolatile } : {};
    return { ...result, ...bv, verdict: { faithful: false, outcome: "skipped", reason: typeof raw.reason === "string" ? raw.reason : "replay-skipped" } };
  }
  const stale = typeof raw.stale === "boolean" ? raw.stale : scriptHashNow !== undefined && scriptHashNow !== (i.scriptHashRecorded ?? record.scriptHash);
  const no = (reason: string, divergedAt?: number): ReplayResult => ({
    ...result,
    verdict: { faithful: false, outcome: stale ? "stale" : "unfaithful", reason, ...(divergedAt === undefined ? {} : { divergedAt }) },
  });
  if (Array.isArray(raw.denied) && raw.denied.length > 0) return no("denied");
  if (typeof raw.diverged === "number") return no("diverged", raw.diverged);
  if (typeof raw.unusedChildren === "number" && raw.unusedChildren > 0) return no("unused-child", record.children.length - raw.unusedChildren);
  if (hooked.skip === "malformed" || hooked.skip === "format") return no("observed-unreadable");
  // The hook's own streams (Tee) against the record's: the same bytes the script wrote, so nothing outside the script differs.
  const c = compareObserved(observedOfRecord(record), observedOfRecord(observedRecord), {
    expectedNorm: sandbox.recordNorm,
    actualNorm: sandbox.sandboxNorm,
    expectedTmpRoot: record.roots.tmp,
    actualTmpRoot: sandbox.roots.tmp,
    volatile: i.data.volatile,
  });
  if (!c.equal) {
    const d = c.diffs[0]!;
    const k = c.diverged ? Number(/child (\d+)/.exec(c.diverged)?.[1]) : undefined;
    return no(d.kind, k !== undefined && Number.isFinite(k) ? k : undefined);
  }
  return { ...result, verdict: { faithful: true } };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The whole record
// ---------------------------------------------------------------------------------------------------------------------------------

let pythonOnce: Promise<PythonInfo | null> | undefined;

/** The interpreter the adapter would use (python.ts), resolved once per process. */
export function resolveReplayPython(): Promise<PythonInfo | null> {
  pythonOnce ??= resolvePython({ platform: process.platform, configPath: null, envPath: process.env.PI_FOREMAN_PYTHON ?? null, spawner: defaultSpawner }).then((r) => (r.ok ? r.info : null));
  return pythonOnce;
}

/** The harness script of a module, or undefined. */
export function scriptOf(module: string, root: string = PACKAGE_ROOT): string | undefined {
  const extra = testSeamsOn() ? process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR : undefined; // test seam: a folder with toy scripts, only under a test run
  for (const d of [...(extra ? [extra] : []), path.join(root, "scripts"), path.join(root, "core", "scripts")]) {
    const p = path.join(d, `${module}.py`);
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

export interface ShadowInput {
  parityDir: string;
  ref: RecordRef;
  /** A folder for this record's sandboxes; the caller removes it afterwards. */
  tmpDir: string;
  now?: () => Date;
  python?: PythonInfo | null;
  dataDir?: string;
  hook?: string;
  timeoutMs?: number;
}

const folderBase = (dir: string): TmpBase => ({
  make: (prefix) => fs.mkdtempSync(path.join(dir, prefix)),
  remove: (d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }),
});

const reportedBad = new Set<string>();
/** A volatile rule one side cannot compile: one line in the worker log per process, module and field. */
function reportBadVolatile(parityDir: string, module: string, field: string, side: string): void {
  const key = `${module}|${field}|${side}`;
  if (reportedBad.has(key)) return;
  reportedBad.add(key);
  logHookError(parityDir, module, `volatile rule "${field}" is not a valid ${side} pattern: records of the module are skipped (bad-volatile)`);
}

const PLACEHOLDER = /«masked:[0-9a-f]{16}»/g;

/** `f` applied to every string of a JSON-like value (keys stay). */
function mapStrings<T>(v: T, f: (s: string) => string): T {
  if (typeof v === "string") return f(v) as T;
  if (Array.isArray(v)) return v.map((x: unknown) => mapStrings(x, f)) as T;
  if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, f)])) as T;
  return v;
}

/** The recorder's mask key; undefined when it is missing, unreadable or shorter than the recorder accepts. Never created here. */
function readMaskKey(parityDir: string): Buffer | undefined {
  try {
    const k = fs.readFileSync(path.join(parityDir, "mask.key"));
    return k.length >= 32 ? k : undefined;
  } catch {
    return undefined;
  }
}

/**
 * An in-memory copy of a masked record that can be replayed: a placeholder whose text the record itself shows in a path, or that is a word of
 * the package's own public files (`source`, see `publicText`), is that text again, every other placeholder becomes a made-up
 * value (40 hex characters: valid as a commit id and as a file name on every OS), equal ones the same. The replay decides whether the made-up
 * input still gives the recorded result. The copy goes into the sandbox only: never store or print it. A binary blob (`b64`) holds no
 * placeholder in readable form and stays as it is.
 */
export function unmaskForReplay(record: ParityRecord, key: Buffer | undefined, source = ""): ParityRecord {
  const shown = new Map<string, string>();
  if (key) {
    const raw = [
      record.cwd,
      ...record.reads.map((r) => r.path),
      ...record.lists.flatMap((l) => [l.dir, ...l.names]),
      ...record.effects.flatMap((e) => ("path" in e ? [e.path] : [e.from, e.to])),
      source,
    ];
    // the two shapes of the recorder's last mask rules (`hexrun`, `b64run`), the only ones a plain file name meets
    const runs = new Set(raw.flatMap((p) => [...(p.match(/\b[0-9a-fA-F]{24,}\b/g) ?? []), ...(p.match(/[A-Za-z0-9+]{24,}={0,2}/g) ?? [])]));
    for (const run of runs) shown.set(`«masked:${createHmac("sha256", key).update(run, "utf8").digest("hex").slice(0, 16)}»`, run);
  }
  const standIn = (ph: string): string => createHash("sha256").update(ph, "utf8").digest("hex").slice(0, 40);
  const copy = mapStrings(record, (s) => s.replace(PLACEHOLDER, (ph) => shown.get(ph) ?? standIn(ph)));
  const { masked: _masked, ...flags2 } = copy.flags2;
  return { ...copy, flags2 };
}

/** The public text a hidden word may come from: the harness script and the packaged default settings (setting names of 24 letters and more). Never a user's or a project's file. */
const publicText = (script: string | undefined): string =>
  [...(script ? [script] : []), path.join(PACKAGE_ROOT, "config", "foreman.defaults.json")].map((f) => fs.readFileSync(f, "utf8")).join("\n");

/** A stored record without any input or output: over the total cap (records before the hook set `capped` for it), nothing to replay. */
function isEnvelope(json: unknown): boolean {
  const j = json as Record<string, unknown>;
  const none = (k: string): boolean => Array.isArray(j[k]) && j[k].length === 0;
  return j.stdin === null && j.stdout === null && j.stderr === null && ["reads", "lists", "children", "effects"].every(none);
}

/**
 * The record with the parent of each folder it made as one more (empty) listing: a `mkdir` whose parent the run did not make itself shows that
 * the parent was there, but no event names it, and a sandbox without it gives an extra `mkdir`. Left out: a parent outside the roots, one the
 * record opened as a file, and a run that failed (the `mkdir` may have failed on a missing parent). In memory only.
 */
export function withParentFolders(record: ParityRecord): ParityRecord {
  if (record.exit !== 0) return record;
  const win = (p: string): boolean => /^[A-Za-z]:[\\/]/.test(p);
  const keyOf = (p: string): string => (win(p) ? path.win32.normalize(p).toLowerCase() : path.posix.normalize(p));
  const made = record.effects.flatMap((e) => (e.op === "mkdir" ? [e.path] : []));
  const known = new Set([...made, ...record.reads.map((r) => r.path)].map(keyOf));
  const parents = made.map((p) => (win(p) ? path.win32 : path.posix).dirname(p));
  const roots = Object.values(record.roots).filter(Boolean);
  const add = [...new Set(parents)].filter((p) => !known.has(keyOf(p)) && roots.some((r) => strictlyInside(r, p)));
  return add.length === 0 ? record : { ...record, lists: [...record.lists, ...add.map((dir) => ({ dir, names: [] }))] };
}

/**
 * A port's observation with its probes of the temp folder marked as the recorder marks Python's (`unknown`: no net effect). A probe is exactly
 * what `probeDir` (ledgercore.ts) does: `blat` written to a new file `tmp<8 characters>` directly in the temp folder and removed again.
 * Any other write or remove stays as it is.
 */
export function markTempProbes(o: Observed, sandbox: Sandbox, record: ParityRecord): Observed {
  const effects = o.effects ?? [];
  const there = new Set([...record.reads.map((r) => r.path), ...record.lists.flatMap((l) => l.names.map((n) => `${l.dir}/${n}`))].map((p) => sandbox.mapPath(p)));
  const named = (e: Effect, p: string): boolean => ("path" in e ? e.path === p : e.from === p || e.to === p);
  const marked = effects.map((e, i): Effect => {
    if (e.op !== "write" || !/^tmp[a-z0-9_]{8}$/.test(path.relative(sandbox.roots.tmp, e.path)) || blobText(e.blob) !== "blat" || there.has(e.path)) return e;
    const others = effects.filter((x, k) => k !== i && named(x, e.path));
    return others.length === 1 && others[0]!.op === "remove" && effects.indexOf(others[0]!) > i ? { ...e, unknown: true } : e;
  });
  const { writes, ops, unknown } = finalState(marked);
  const { unknownWrites: _was, ...rest } = o;
  return { ...rest, writes, ops, effects: marked, ...(unknown.size > 0 ? { unknownWrites: unknown } : {}) };
}

/**
 * Runs a port whose lookup of a program sees the folders of the host's PATH, as the Python replay does: the sandbox's file root refuses them, so a port that starts git
 * would answer that there is none. Only this question leaves the sandbox; a start is still answered by the record.
 */
const withHostPrograms: NonNullable<RunOptions["run"]> = (main, argv, io) => {
  const isExecutable = (p: string): boolean => {
    try {
      return io.fs.isExecutable!(p);
    } catch (e) {
      if (!isSandboxRefusal(e)) throw e;
      try {
        if (!fs.statSync(p).isFile()) return false;
        fs.accessSync(p, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    }
  };
  return main(argv, { ...io, fs: { ...io.fs, isExecutable } });
};

// As in ReplayRec._replay_git_remove: materialize the child's deletion, not a port effect.
function projectGitRemove(program: string, args: readonly string[], cwd: string | undefined, io: PortIo): void {
  const paths = pyPathFor(process.platform);
  const name = paths.basename(program).toLowerCase();
  if (name !== "git" && name !== "git.exe") return;
  if (args[0] === "-c" && args[1] === "core.fsmonitor=false" && args[2] === "-c" && args[3] === "protocol.ext.allow=never" &&
      args[4] === "-c" && args[5]?.startsWith("core.hooksPath=")) args = args.slice(6);
  if (args.length !== 3 || args[0] !== "worktree" || args[1] !== "remove") return;
  const sandbox = io.fs.root;
  const raw = paths.join(paths.join(io.cwd, cwd ?? ""), args[2]!);
  if (["", ".", ".."].includes(paths.basename(raw))) return;
  const target = path.resolve(raw);
  const rel = path.relative(paths.normcase(sandbox), paths.normcase(target));
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return;
  const isReal = (p: string, want = p): boolean => paths.normcase(fs.realpathSync.native(p)) === paths.normcase(want);
  try {
    if (!isReal(raw, target)) return;
    const disk = createFileRoot(sandbox); // no effect sink; on Windows lstat also checks the parent's reparse marks
    if (disk.lstat!(target).kind !== "dir") return;
    const pending = [{ at: target, expanded: false }];
    while (pending.length) {
      const { at, expanded } = pending.pop()!;
      if (!isReal(path.dirname(at))) return;
      const { kind } = disk.lstat!(at);
      if (kind !== "dir") {
        if (at === target || expanded) return;
        disk.unlink!(at); // nested links are leaves, never traversed
      } else {
        if (!isReal(at)) return;
        if (expanded) disk.rmdirEntry!(at, true);
        else {
          pending.push({ at, expanded: true });
          for (const { name } of disk.scanNames!(at)) pending.push({ at: path.join(at, name), expanded: false });
        }
      }
    }
  } catch {
    // Leave anything the checked walk could not remove for comparison.
  }
}

/** Run a shadow port with matched child answers and their projected sandbox effects. */
export function replayPortOnRecord(main: PortMain, record: ParityRecord, options: Pick<RunOptions, "base" | "volatile"> = {}): Promise<PortRun> {
  return runPortOnRecord(main, record, {
    ...options,
    hostPath: true,
    run: (port, argv, io) => {
      let child = 0;
      return withHostPrograms(port, argv, {
        ...io,
        spawn: async (program, args, opts) => {
          const recorded = record.children[child++];
          const answer = await io.spawn(program, args, opts);
          if (recorded?.exit === 0 && !recorded.error && answer.code === 0) projectGitRemove(program, args, opts.cwd, io);
          return answer;
        },
      });
    },
  });
}

/** One record, one outcome line. Never throws: a fault is a `skipped` line. */
export async function shadowRecord(i: ShadowInput): Promise<OutcomeLine> {
  const started = Date.now();
  const json = loadRecordJson(i.parityDir, i.ref);
  const hooked = json === undefined ? undefined : fromHookRecord(json, blobsDir(i.parityDir));
  const base = lineBase(i.parityDir, i.ref, json, hooked?.record);
  const done = (outcome: ShadowOutcome, faithful: boolean, extra: Partial<OutcomeLine> = {}): OutcomeLine => ({
    ...base,
    at: (i.now?.() ?? new Date()).toISOString(),
    outcome,
    faithful,
    ...extra,
    ms: Date.now() - started,
  });
  // A masked record counts only once its replay is faithful; until then every result is `masked`, with the reason kind.
  let hidden = false;
  const fail = (outcome: ShadowOutcome, extra: Partial<OutcomeLine>): OutcomeLine => done(hidden ? "masked" : outcome, false, extra);
  try {
    if (!hooked) return done("skipped", false, { reason: "missing" });
    let rec = hooked.record;
    const f = rec.flags2;
    const flagged = f.interactive ? "interactive" : f.detached ? "detached" : f.capped ? "capped" : f.network ? "network" : undefined;
    const skip = hooked.skip ?? (isEnvelope(json) ? "envelope" : undefined); // the raw record: `fromHookRecord` turns a missing stream into an empty text
    const script = scriptOf(i.ref.module);
    if (f.masked) {
      if (flagged || skip) return done("masked", false);
      hidden = true;
      rec = unmaskForReplay(rec, readMaskKey(i.parityDir), publicText(script));
    }
    if (flagged) return done("skipped", false, { reason: flagged });
    if (skip) return done("skipped", false, { reason: skip });
    rec = withParentFolders(rec);
    const python = i.python === undefined ? await resolveReplayPython() : i.python;
    if (!python) return fail("skipped", { reason: "no-python" });
    const want = /^(\d+)\.(\d+)/.exec(rec.python ?? "");
    if (!want || Number(want[1]) !== python.version[0] || Number(want[2]) !== python.version[1]) return fail("skipped", { reason: "python-version" });
    if (!script) return fail("skipped", { reason: "no-script" });
    const data = moduleData(i.ref.module, i.dataDir);
    if (data.badVolatile.length > 0) {
      reportBadVolatile(i.parityDir, i.ref.module, data.badVolatile[0]!, "JavaScript");
      return fail("skipped", { reason: "bad-volatile" });
    }
    const base2 = folderBase(i.tmpDir);
    const rep = await replayInSandbox({ record: rec, base: base2, python, script, data, hook: i.hook, timeoutMs: i.timeoutMs });
    try {
      const sn = rep.scriptHashNow ? { scriptHashNow: rep.scriptHashNow } : {};
      const v = rep.verdict;
      if (!v.faithful && v.reason === "bad-volatile") reportBadVolatile(i.parityDir, i.ref.module, rep.badVolatile ?? "?", "Python");
      if (!v.faithful) {
        return fail(v.outcome, { ...sn, reason: v.reason, ...(v.divergedAt === undefined ? {} : { divergedAt: v.divergedAt }) });
      }
      hidden = false;
      const entry = portOf(i.ref.module);
      if (!entry) return done("skipped", true, { ...sn, reason: "no-port" });
      const main = await entry.load();
      const pr = await replayPortOnRecord(main, rec, { base: base2, volatile: data.volatile });
      try {
        const j = judge({
          record: rec,
          sandbox: pr.sandbox,
          actual: markTempProbes(pr.observed, pr.sandbox, rec),
          expectedSide: { observed: rep.observed!, norm: rep.sandbox.sandboxNorm, tmpRoot: rep.sandbox.roots.tmp },
          faithful: true,
          volatile: data.volatile,
          rules: data.rules,
        });
        const at = j.diverged ? Number(/child (\d+)/.exec(j.diverged)?.[1]) : undefined;
        return done(j.outcome as ShadowOutcome, true, {
          ...sn,
          ...(j.diffs[0] && j.outcome !== "equal" ? { reason: j.diffs[0].kind } : {}),
          ...(at !== undefined && Number.isFinite(at) ? { divergedAt: at } : {}),
        });
      } finally {
        pr.sandbox.remove();
      }
    } finally {
      rep.sandbox.remove();
    }
  } catch (e) {
    if (e instanceof UnsafeRootError) return fail("skipped", { reason: "unsafe-root" });
    return fail("skipped", { reason: `fault: ${(e as Error).name}` });
  }
}

