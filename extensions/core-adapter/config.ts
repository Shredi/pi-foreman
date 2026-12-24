// Merged config through the config CLI (`scripts/foreman_config.py`), with a fail-closed
// fallback to the L1 defaults file when the CLI cannot run.
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnScript } from "./board.ts";
import { pythonArgv } from "./python.ts";
import type { Spawner } from "./spawn.ts";

export type Json = Record<string, unknown>;

/** The reloadable layers' fingerprint before this merged config was read. */
export const configLoadFingerprint = Symbol("configLoadFingerprint");

export interface MergedConfig {
  [configLoadFingerprint]?: string;
  config: Json;
  warnings: string[];
  errors: string[];
  safetyFallback: boolean;
  roles: Record<string, Json>;
  /** "cli" = foreman_config.py answered; "defaults" = L1 file read directly. */
  source: "cli" | "defaults";
  /** Why the CLI fallback ran (source "defaults" only). */
  fallbackReason?: string;
  /** safety.permissions after L1 -> L3 -> L2, before the project and session layers (cli only). */
  basePermissions?: Json;
}

const CONFIG_TIMEOUT_MS = 10_000;

const BUILTIN_DEFAULTS: Json = {
  ceremony: { default: "standard", heavySignals: [], foremanEdits: "scratchpad", scratchDir: ".workflow/scratch", reviewBeforePr: true, foremanReads: { before: { warn: 8, every: 8 }, after: { warn: 8, every: 8 } }, launchWait: "detach", dedupeNotify: true, reviewGate: "pass", orientation: { enabled: true, maxLines: 120 }, ledgerHelper: "tool", reviewPerRevision: true },
  safety: { requiredChildExtensions: [] },
  python: { path: null },
  ui: { symbols: "unicode" },
  close: { autoClean: true, worktreeDir: "../<repo>.worktrees", childWaitMs: 60000 },
};

function readJsonFile(file: string): Json | null {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Json) : null;
  } catch {
    return null;
  }
}

export function readDefaults(pkgRoot: string): Json {
  return readJsonFile(path.join(pkgRoot, "config", "foreman.defaults.json")) ?? BUILTIN_DEFAULTS;
}

export function get(obj: unknown, dotted: string): unknown {
  let cur: unknown = obj;
  for (const k of dotted.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Json)[k];
  }
  return cur;
}

/**
 * python.path before the CLI can run (the CLI itself needs Python): last wins over
 * L1 defaults and L2 `<agent dir>/foreman.json`. Never the project file: python.path picks
 * the executable that runs every guard (the CLI ignores a project or session value too).
 */
export function pythonPathHint(pkgRoot: string, agentDir: string): string | null {
  let value: unknown = get(readDefaults(pkgRoot), "python.path");
  const l2 = readJsonFile(path.join(agentDir, "foreman.json"));
  if (l2 && get(l2, "python.path") !== undefined) value = get(l2, "python.path");
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * `tools.deferred` as the trusted project file states it (undefined when absent or unreadable). The merged config already applies the
 * union rule; this raw value lets the session warn about a project list that tries to remove names (deferred.ts).
 */
export function readProjectDeferred(projectDir: string): unknown {
  return get(readJsonFile(path.join(projectDir, ".pi", "foreman.json")), "tools.deferred");
}

export interface LoadInput {
  python: string | null;
  pkgRoot: string;
  provider?: string;
  agentDir: string;
  projectDir: string;
  trusted: boolean;
  spawner: Spawner;
  env?: Record<string, string>;
}

const configScript = (pkgRoot: string): string => path.join(pkgRoot, "scripts", "foreman_config.py");

/** The arguments of `foreman_config.py merged` after the script. */
function mergedScriptArgs(input: LoadInput): string[] {
  const args = ["merged", "--json"];
  if (input.provider) args.push("--provider", input.provider);
  args.push("--agent-dir", input.agentDir, "--project-dir", input.projectDir);
  if (input.trusted) args.push("--trusted-project");
  return args;
}

export function configCliArgs(input: LoadInput): string[] {
  return pythonArgv(configScript(input.pkgRoot), mergedScriptArgs(input), { agentDir: input.agentDir });
}

/** Stats one file as `mtimeMs:size`, or "missing" (a missing file is its own state). */
function statPrint(file: string): string {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

/** Same file as `d / rel` in Python's discover_l3. Never fold `..` across a POSIX symlink. */
function overlayConfigPath(d: string, rel: string): string {
  if (process.platform === "win32") return path.resolve(d, rel);
  const file = path.isAbsolute(rel) ? rel : `${d}/${rel}`;
  // pathlib drops trailing separators and `.`; POSIX would otherwise require a directory there.
  const parts = file.split("/");
  while (parts.at(-1) === "" || parts.at(-1) === ".") parts.pop();
  return parts.join("/") || file;
}

/**
 * A stat fingerprint of the live config layers: `<agentDir>/foreman.json` and the overlay layer
 * (`<agentDir>/npm/node_modules`, each scoped `@*` directory, each `package.json` with
 * `pi.foreman.config` and the file it points to, as scripts/foreman_config.py `discover_l3` finds them).
 */
export function configFingerprint(agentDir: string): string {
  const parts = [`L2 ${statPrint(path.join(agentDir, "foreman.json"))}`];
  const nm = path.join(agentDir, "npm", "node_modules");
  parts.push(`nm ${statPrint(nm)}`);
  const dirs: string[] = [];
  const subdirs = (dir: string): string[] => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => path.join(dir, e.name)).sort();
    } catch {
      return [];
    }
  };
  for (const d of subdirs(nm)) {
    if (path.basename(d).startsWith("@")) {
      parts.push(`scope ${d} ${statPrint(d)}`);
      dirs.push(...subdirs(d));
    } else dirs.push(d);
  }
  for (const d of dirs) {
    const pj = path.join(d, "package.json");
    let rel: unknown;
    try {
      rel = JSON.parse(fs.readFileSync(pj, "utf8"))?.pi?.foreman?.config;
    } catch {
      continue;
    }
    if (typeof rel !== "string") continue;
    const file = overlayConfigPath(d, rel);
    parts.push(`pj ${pj} ${statPrint(pj)}`, `cfg ${file} ${statPrint(file)}`);
  }
  return parts.join("\n");
}

/** The L1 defaults with presence forced off: a failed config CLI must not turn the away-mode deny on by itself. */
function fallback(pkgRoot: string, why: string, print: string): MergedConfig {
  const defaults = readDefaults(pkgRoot);
  const presence = defaults.presence && typeof defaults.presence === "object" ? (defaults.presence as Json) : {};
  return {
    [configLoadFingerprint]: print,
    config: { ...defaults, presence: { ...presence, enabled: false } },
    warnings: [],
    errors: [`pi-foreman: config CLI failed (${why}); using the built-in L1 defaults.`],
    safetyFallback: true,
    roles: {},
    source: "defaults",
    fallbackReason: why,
  };
}

export async function loadMergedConfig(input: LoadInput): Promise<MergedConfig> {
  const print = configFingerprint(input.agentDir);
  if (!input.python) return fallback(input.pkgRoot, "no Python ≥ 3.13", print);
  const r = await spawnScript({ spawner: input.spawner, python: input.python, script: configScript(input.pkgRoot), args: mergedScriptArgs(input), agentDir: input.agentDir, options: { timeoutMs: CONFIG_TIMEOUT_MS, env: input.env, cwd: input.projectDir } });
  if (r.error) return fallback(input.pkgRoot, r.error.message, print);
  if (r.timedOut) return fallback(input.pkgRoot, "timed out", print);
  let data: Json;
  try {
    data = JSON.parse(r.stdout) as Json;
  } catch {
    const err = r.stderr.trim().split(/\r?\n/).slice(-1)[0] ?? "";
    return fallback(input.pkgRoot, `exit ${r.code}, unreadable output${err ? `: ${err.slice(0, 200)}` : ""}`, print);
  }
  if (!data || typeof data.config !== "object" || data.config === null) return fallback(input.pkgRoot, "no config in output", print);
  const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return {
    [configLoadFingerprint]: print,
    config: data.config as Json,
    warnings: strs(data.warnings),
    errors: strs(data.errors),
    safetyFallback: data.safetyFallback === true,
    roles: data.roles && typeof data.roles === "object" ? (data.roles as Record<string, Json>) : {},
    source: "cli",
    basePermissions: data.basePermissions && typeof data.basePermissions === "object" ? (data.basePermissions as Json) : undefined,
  };
}

/** `generate-subagents --json` -> `{subagents: {...}}`, or null. */
export async function generateSubagents(input: { python: string | null; pkgRoot: string; agentDir: string; projectDir: string; trusted: boolean; spawner: Spawner; env?: Record<string, string> }): Promise<Json | null> {
  if (!input.python) return null;
  const args = ["generate-subagents", "--json", "--agent-dir", input.agentDir, "--project-dir", input.projectDir];
  if (input.trusted) args.push("--trusted-project");
  const r = await spawnScript({ spawner: input.spawner, python: input.python, script: configScript(input.pkgRoot), args, agentDir: input.agentDir, options: { timeoutMs: CONFIG_TIMEOUT_MS, env: input.env, cwd: input.projectDir } });
  if (r.error || r.timedOut || r.code !== 0) return null;
  try {
    const data = JSON.parse(r.stdout) as Json;
    return data && typeof data.subagents === "object" ? (data.subagents as Json) : null;
  } catch {
    return null;
  }
}

/** Stable stringify (sorted keys) for comparing generated blocks. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Json;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
