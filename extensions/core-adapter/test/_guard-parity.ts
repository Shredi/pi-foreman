// Shared helpers of the two guard parity tests (ledger_guard_spawn.parity.test.ts, ledger_guard_stop.parity.test.ts): the Python script and the TS port on the same stdin, env
// and file tree. A case without file times goes through the kit's `runLive`; a case that needs a ledger of an exact age (stale-complete, newest-wins) goes through
// `runLiveTimed`, the same comparison with `utimes` applied to both trees. Not a test (the glob matches only *.test.ts).
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { moduleData } from "../parity-ports.ts";
import type { PythonInfo } from "../python.ts";
import { applyVolatile, createFileRoot, homeEnv, liveArgv, Normaliser, runLive, sandboxEnv, throwingFetch, throwingSpawner, type LiveCase, type PortMain, type RecordRoots, type VolatileField } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

export const GUARD_FLAGS = [["-X", "utf8", "-E", "-s"], ["-I"]];

export interface GuardCase {
  name: string;
  /** The hook payload (a string is sent as is, anything else as JSON). */
  stdin: unknown;
  /** Files relative to the cwd of the sandbox (`../tmp/...` is the temp dir, `../home/...` the home dir). */
  files?: Record<string, string>;
  env?: Record<string, string>;
  /** Seconds before the start of the run that a file was last modified (both trees get the same times). Needs `runLiveTimed`. */
  ago?: Record<string, number>;
  /** File modes (chmod) applied to both trees after the files are written. Needs `runLiveTimed`. */
  modes?: Record<string, number>;
  /** Symlinks made in the cwd of both trees: link path -> target text (as `fs.symlinkSync` takes it). Needs `runLiveTimed`. */
  links?: Record<string, string>;
  /** HOME is left out of both environments (Python then asks the passwd entry). Needs `runLiveTimed`; FABLE_ORCH_METRICS must be "0" so neither side writes into the real home. */
  unsetHome?: boolean;
  /** No `.git` marker in the cwd (the ledger search then climbs to the root). */
  noGit?: boolean;
  flags?: string[][];
}

export const payload = (c: GuardCase): string => (typeof c.stdin === "string" ? c.stdin : JSON.stringify(c.stdin));

export interface GuardResultLive {
  flags: string[];
  equal: boolean;
  detail: string;
}

/** Epoch-seconds and marker-temp fields of the module's parity-volatile.json. */
export const volatileOf = (module: string): readonly VolatileField[] => moduleData(module).volatile;

/** The Python side as the kit's `runLive` takes it. */
export async function runGuardCase(py: PythonInfo, script: string, main: PortMain, module: string, c: GuardCase): Promise<GuardResultLive[]> {
  if (c.ago || c.modes || c.links || c.unsetHome) return runLiveTimed(py, script, main, module, c);
  const results = await runLive(py, { python: { script }, main, argv: [], stdin: payload(c), files: c.files ?? {}, env: c.env ?? {}, flagSets: c.flags ?? GUARD_FLAGS, volatile: volatileOf(module) });
  return results.map((r) => ({ flags: r.flags, equal: r.comparison.equal, detail: JSON.stringify(r.comparison.diffs) }));
}

function build(dir: string, files: Record<string, string>, ago: Record<string, number>, base: number, modes: Record<string, number> = {}, links: Record<string, string> = {}): { roots: RecordRoots; cwd: string } {
  const roots: RecordRoots = { home: path.join(dir, "home"), agentDir: path.join(dir, "agent"), cwd: path.join(dir, "cwd"), repoTop: path.join(dir, "repo"), tmp: path.join(dir, "tmp") };
  for (const r of Object.values(roots)) fs.mkdirSync(r, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(roots.cwd, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  for (const [rel, secs] of Object.entries(ago)) {
    const t = base - secs;
    fs.utimesSync(path.join(roots.cwd, ...rel.split("/")), t, t);
  }
  for (const [rel, target] of Object.entries(links)) fs.symlinkSync(target, path.join(roots.cwd, ...rel.split("/")));
  for (const [rel, mode] of Object.entries(modes)) fs.chmodSync(path.join(roots.cwd, ...rel.split("/")), mode);
  return { roots, cwd: roots.cwd };
}

/** Gives every directory below `dir` (and `dir`) u+rwx again, so a case that made one read-only (c.modes) can be removed. Links are not followed. */
export function restoreModes(dir: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return;
  }
  if (!st.isDirectory()) return;
  if (process.platform !== "win32") fs.chmodSync(dir, st.mode | 0o700);
  for (const name of fs.readdirSync(dir)) restoreModes(path.join(dir, name));
}

function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.set(path.relative(dir, p), fs.readFileSync(p, "utf8"));
    }
  };
  walk(dir);
  return out;
}

/** `runLive` for a case with file times: both trees get the same `utimes`; stdout, stderr, exit code and every file are compared (paths and volatile fields normalised). */
export async function runLiveTimed(py: PythonInfo, script: string, main: PortMain, module: string, c: GuardCase): Promise<GuardResultLive[]> {
  const volatile = volatileOf(module);
  const out: GuardResultLive[] = [];
  for (const flags of c.flags ?? GUARD_FLAGS) {
    const base = Math.floor(Date.now() / 1000);
    const pyDir = fs.realpathSync.native(mkTestTmp("pf-guard-py-"));
    const tsDir = fs.realpathSync.native(mkTestTmp("pf-guard-ts-"));
    try {
      const a = build(pyDir, c.files ?? {}, c.ago ?? {}, base, c.modes, c.links);
      const b = build(tsDir, c.files ?? {}, c.ago ?? {}, base, c.modes, c.links);
      if (c.unsetHome && c.env?.FABLE_ORCH_METRICS !== "0") throw new Error("unsetHome needs FABLE_ORCH_METRICS=0: the passwd home is the real one");
      const env = (r: RecordRoots): Record<string, string> => {
        const e: Record<string, string> = { ...c.env, ...sandboxEnv(r), ...homeEnv(r.home) };
        if (c.unsetHome) delete e.HOME;
        return e;
      };
      const r = spawnSync(py.executable, liveArgv(flags, { python: { script } } as LiveCase, []), { input: payload(c), env: env(a.roots), cwd: a.cwd, encoding: "utf8", timeout: 60_000 });
      if (r.error) throw new Error(`python did not run: ${r.error.message}`);
      const io = { spawn: throwingSpawner, fs: createFileRoot(tsDir, { cwd: b.cwd }), now: () => Date.now(), stdin: payload(c), env: env(b.roots), cwd: b.cwd, fetch: throwingFetch };
      const got = await main([], io);
      const na = new Normaliser({ ...a.roots });
      const nb = new Normaliser({ ...b.roots });
      const norm = (n: Normaliser, s: string): string => applyVolatile(n.text(s), volatile);
      const diffs: string[] = [];
      if ((r.status ?? -1) !== got.exit) diffs.push(`exit ${r.status} vs ${got.exit}`);
      if (norm(na, r.stdout) !== norm(nb, got.stdout)) diffs.push(`stdout ${JSON.stringify(norm(na, r.stdout))} vs ${JSON.stringify(norm(nb, got.stdout))}`);
      if (norm(na, r.stderr) !== norm(nb, got.stderr)) diffs.push(`stderr ${JSON.stringify(norm(na, r.stderr))} vs ${JSON.stringify(norm(nb, got.stderr))}`);
      const fa = snapshot(pyDir);
      const fb = snapshot(tsDir);
      const keys = new Set([...fa.keys(), ...fb.keys()]);
      for (const k of keys) {
        const x = fa.get(k);
        const y = fb.get(k);
        if (x === undefined || y === undefined || norm(na, x) !== norm(nb, y)) diffs.push(`file ${k}: ${JSON.stringify(x === undefined ? null : norm(na, x))} vs ${JSON.stringify(y === undefined ? null : norm(nb, y))}`);
      }
      out.push({ flags, equal: diffs.length === 0, detail: diffs.join("; ") });
    } finally {
      restoreModes(pyDir);
      restoreModes(tsDir);
      rmTestTmp(pyDir);
      rmTestTmp(tsDir);
    }
  }
  return out;
}

