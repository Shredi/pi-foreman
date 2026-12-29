// Loader and role resolution of the TypeScript twin of scripts/foreman_config.py (step 08 of the ts move): `load_config` (L1 defaults, L3 packages, L2, project,
// session), `resolve_role`, `display_name`, and the small file helpers they use. The rules and the validator are in configcore.ts. Temporary migration code.
//
// Exports (step 10 imports them): loadConfig, resolveRole, resolveAll, childRoles, displayName, effectiveCodemode, resolveAgentDir, discoverL3,
// absolutizeRoleFiles, readJson, homeDir, ConfigResult.
import { PyOSError, PyUncaught, pyCRecursionLimit, pyOSError, pyRepr } from "./pytext.ts";
import { ValueError, pyJsonParse, pyJsonReadFile, pyStr, pyTruthy, pyValueRepr, pyIn } from "./pyjson.ts";
import { pyPathFor } from "./pynorm.ts";
import {
  ConfigError, SESSION_FOREMAN, CHILD_ROLES, capThinking, deepMerge, dropInvalidSafety, dropLoosening,
  fixBridgeTtl, fixMalformedCeremony, projectApply, roleAllowlist, scratchDirEscape, semanticIssues, usesChildModelList, validateSchema, warnRemovedCompaction,
  withGitPack, withPrPack, withReviewTools, withToolSearch, withWorkTools, type ConfigCtx, type Issue,
} from "./configcore.ts";
import { dropRemovedModelKeys } from "./configignored.ts";
import {
  clone, cmpCodePoints, get, isDict, isValueError, isDirStrictP, isFileStrictP, mapGet, orDict, pathlibFor, pyList, typeName, uncaughtOS, type D, type V,
} from "./configvalue.ts";
import { modelRef } from "./model-ref.mjs";
import { pyStrip } from "./pytext.ts";


const sandbox = (e: unknown): boolean => e instanceof Error && e.message.startsWith("file access outside the sandbox: ");

/** `Path.home()` of the posix flavour: `$HOME` (trailing slashes stripped, `/` when nothing is left). */
export function homeDir(ctx: ConfigCtx): string {
  const home = ctx.env.HOME;
  if (home === undefined) throw new PyUncaught("RuntimeError", "Could not determine home directory.");
  return home.replace(/\/+$/, "") || "/";
}

export function resolveAgentDir(ctx: ConfigCtx, agentDir: string | null): string {
  const pl = pathlibFor(ctx.platform);
  if (agentDir) return pl.join(agentDir);
  const env = ctx.env.PI_CODING_AGENT_DIR;
  if (env) return pl.join(env);
  return pl.join(homeDir(ctx), ".pi", "agent");
}

/**
 * The OSError `open()` raises on Windows (`_wopen` sets errno, not a WinError): a missing path (also one below a file) is `[Errno 2]`, a directory, a sharing
 * violation or an access error is `[Errno 13] Permission denied`. Other errors keep `pyOSError`'s text. `null` where this is not Windows.
 */
function winOpenError(e: unknown, path: string, platform: string): PyOSError | null {
  if (platform !== "win32") return null;
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return new PyOSError(`[Errno 2] No such file or directory: ${pyRepr(path)}`);
  if (code === "EISDIR" || code === "EACCES" || code === "EPERM" || code === "EBUSY") return new PyOSError(`[Errno 13] Permission denied: ${pyRepr(path)}`);
  return null;
}

/** `read_json(path)`: `json.load(open(str(path), encoding="utf-8"))`. A path outside the file root reads as missing. */
export function readJson(ctx: ConfigCtx, path: string): V {
  // `open` converts the name by PyUnicode_FSConverter on posix ("embedded null byte") and PyUnicode_AsWideCharString on Windows ("embedded null character")
  if (path.includes("\0")) throw new ValueError(ctx.platform === "win32" ? "embedded null character" : "embedded null byte");
  let bytes: Uint8Array;
  try {
    bytes = ctx.fs.readFile(path);
  } catch (e) {
    if (sandbox(e)) throw new PyOSError(`[Errno 2] No such file or directory: ${pyRepr(path)}`);
    throw winOpenError(e, path, ctx.platform) ?? pyOSError(e, [path], ctx.platform);
  }
  return pyJsonReadFile(bytes, pyCRecursionLimit(ctx.platform, process.arch));
}

const ioError = (e: unknown): e is Error => e instanceof PyOSError || isValueError(e);

function readdirSorted(ctx: ConfigCtx, p: string): string[] {
  let names: string[];
  try {
    names = ctx.fs.readdir(p);
  } catch (e) {
    if (sandbox(e)) return [];
    const o = pyOSError(e, [p], ctx.platform);
    throw o instanceof PyOSError ? uncaughtOS(o) : o;
  }
  return names.sort(cmpCodePoints);
}

/** A config layer path as `Path.is_file()` / `is_dir()` read it; a path outside the file root is a ConfigError (exit 2), never a missing layer. */
function layerProbe(ctx: ConfigCtx, probe: (fs: ConfigCtx["fs"], p: string) => boolean | null, p: string, what: string): boolean {
  const r = probe(ctx.fs, p);
  if (r === null) throw new ConfigError(`cannot read the ${what} ${p}: the path is outside the file root`);
  return r;
}

/** `discover_l3`: (package name, config path) of every installed package with `pi.foreman.config`. */
export function discoverL3(ctx: ConfigCtx, agentDir: string): [string, string][] {
  const pl = pathlibFor(ctx.platform);
  const P = pl.join;
  const nm = P(agentDir, "npm", "node_modules");
  if (!layerProbe(ctx, isDirStrictP, nm, "agent directory")) return [];
  const dirs: string[] = [];
  for (const name of readdirSorted(ctx, nm)) {
    const entry = P(nm, name);
    if (name.startsWith("@") && layerProbe(ctx, isDirStrictP, entry, "package directory")) {
      for (const sub of readdirSorted(ctx, entry)) if (layerProbe(ctx, isDirStrictP, P(entry, sub), "package directory")) dirs.push(P(entry, sub));
    } else if (layerProbe(ctx, isDirStrictP, entry, "package directory")) dirs.push(entry);
  }
  const out: [string, string][] = [];
  for (const d of dirs) {
    let data: V;
    let rel: V;
    try {
      data = readJson(ctx, P(d, "package.json"));
      rel = nav(nav(nav(data, "pi"), "foreman"), "config");
    } catch (e) {
      if (ioError(e) || e instanceof NavFail) continue;
      throw e;
    }
    if (typeof rel === "string") out.push([pyStr(pyTruthy(get(data, "name")) ? get(data, "name") : pl.name(d)), P(d, rel)]);
  }
  return out;
}

class NavFail extends Error {}
/** `data[key]` for the KeyError / TypeError the script catches. */
function nav(v: V, key: string): V {
  if (v instanceof Map && v.has(key)) return v.get(key)!;
  throw new NavFail();
}

/** A relative `roles.<id>.file` resolves against the directory of the config file that set it. */
export function absolutizeRoleFiles(ctx: ConfigCtx, data: D, base: string): void {
  const roles = data.get("roles");
  if (!isDict(roles ?? null)) return;
  const path = pyPathFor(ctx.platform);
  for (const entry of (roles as D).values()) {
    const f = isDict(entry) ? (entry.get("file") ?? null) : null;
    if (typeof f === "string" && f !== "" && !(f.startsWith("/") || f.startsWith("\\") || f.startsWith("~") || /^[A-Za-z]:/.test(f) || path.isabs(f))) {
      (entry as D).set("file", path.normpath(path.join(base, f)));
    }
  }
}

export interface ConfigResult {
  config: D;
  warnings: string[];
  errors: string[];
  safetyFallback: boolean;
  layers: string[];
  basePermissions: V;
}

export interface LoadOptions {
  agentDir: string | null;
  projectDir: string | null;
  trustedProject: boolean;
  sessionJson: string | null;
  l3Paths: string[];
  userFile: string | null;
}

// Keep layer provenance off the serialized settings: reviewer selection also sees the session layer.
const roleSources = new WeakMap<D, { reviewer: V; child: V; outdated: Set<string> }>();
const roleKey = (provider: string, role: string): string => JSON.stringify([provider, role]);

/** `load_config`: the merged-result dict. */
export function loadConfig(ctx: ConfigCtx, o: LoadOptions): ConfigResult {
  const warnings: string[] = [];
  const errors: string[] = [];
  const layers = ["L1"];
  const pl = pathlibFor(ctx.platform);
  const P = pl.join;
  let l1: D;
  let schema: V;
  try {
    l1 = readJson(ctx, P(ctx.root, "config", "foreman.defaults.json")) as D;
    schema = readJson(ctx, P(ctx.root, "config", "foreman.schema.json"));
  } catch (e) {
    if (ioError(e)) throw new ConfigError(`cannot read L1 defaults or schema: ${e.message}`);
    throw e;
  }
  const agent = resolveAgentDir(ctx, o.agentDir);
  let cfg = clone(l1) as D;
  const outdated = new Set<string>();
  const projectDir = o.projectDir || ctx.cwd;

  const loadLayer = (name: string, path: string): D | null => {
    let data: V;
    try {
      data = readJson(ctx, path);
    } catch (e) {
      if (ioError(e)) {
        errors.push(`${name} config unreadable (${path}): ${e.message}`);
        return null;
      }
      throw e;
    }
    if (!isDict(data)) {
      errors.push(`${name} config is not a JSON object (${path})`);
      return null;
    }
    warnRemovedCompaction(name, data, warnings);
    fixBridgeTtl(name, data, warnings);
    const removed = dropRemovedModelKeys(name, data, warnings);
    if (name !== "project") for (const [section, provider, , role, key] of removed) {
      if (section === "providers" && key === "strong" && provider !== undefined && role !== undefined) outdated.add(roleKey(provider, role));
    }
    dropInvalidSafety(name, data, schema, warnings);
    fixMalformedCeremony(ctx, name, data, l1, errors);
    return data;
  };

  const l3 = [...discoverL3(ctx, agent), ...o.l3Paths.map((p): [string, string] => [pl.name(p), P(p)])];
  for (const [pkg, path] of l3) {
    const data = loadLayer(`L3:${pkg}`, path);
    if (data !== null) {
      absolutizeRoleFiles(ctx, data, pl.parent(path));
      cfg = deepMerge(cfg, data) as D;
      layers.push(`L3:${pkg}`);
    }
  }
  const l2 = o.userFile ? P(o.userFile) : P(agent, "foreman.json");
  if (layerProbe(ctx, isFileStrictP, l2, "user config")) {
    const data = loadLayer("L2", l2);
    if (data !== null) {
      absolutizeRoleFiles(ctx, data, pl.parent(l2));
      cfg = deepMerge(cfg, data) as D;
      layers.push("L2");
    }
  }
  let basePermissions = clone(get(orDict(get(cfg, "safety")), "permissions"));
  const childProviders = clone(get(cfg, "providers"));
  let ownerProviders = get(cfg, "providers");
  if (o.trustedProject) {
    const pf = P(projectDir, ".pi", "foreman.json");
    if (layerProbe(ctx, isFileStrictP, pf, "project config")) {
      const data = loadLayer("project", pf);
      if (data !== null) {
        cfg = projectApply(ctx, cfg, data, warnings, "project", projectDir);
        layers.push("project");
      }
    }
  }
  if (o.sessionJson) {
    try {
      const data = pyJsonParse(o.sessionJson, pyCRecursionLimit(ctx.platform, process.arch));
      if (!isDict(data)) throw new ValueError("not an object");
      warnRemovedCompaction("session", data, warnings);
      dropRemovedModelKeys("session", data, warnings);
      const comp = data.get("compaction") ?? null;
      if (isDict(comp) && comp.has("maxTokens")) {
        comp.delete("maxTokens");
        warnings.push("session compaction.maxTokens ignored: session layer ignored: setup applies maxTokens");
      }
      fixBridgeTtl("session", data, warnings);
      dropInvalidSafety("session", data, schema, warnings);
      fixMalformedCeremony(ctx, "session", data, l1, errors);
      dropLoosening(data, "session", warnings);
      cfg = projectApply(ctx, cfg, data, warnings, "session", projectDir);
      if (data.has("providers")) ownerProviders = deepMerge(ownerProviders, get(data, "providers"));
      layers.push("session");
    } catch (e) {
      if (!isValueError(e)) throw e;
      errors.push(`session config invalid: ${(e as Error).message}`);
    }
  }

  const issues: Issue[] = [];
  validateSchema(cfg, schema, "", issues);
  issues.push(...semanticIssues(cfg));
  let fallback = false;
  const inSafety = (path: string): boolean => path === "safety" || path.startsWith("safety.");
  for (const [kind, path] of issues) if (kind === "error" && inSafety(path)) fallback = true;
  for (const [kind, path, msg] of issues) {
    if (kind === "warning") warnings.push(msg);
    else if (inSafety(path)) warnings.push(`invalid safety value: ${msg}`);
    else errors.push(msg);
  }
  const cer = cfg.get("ceremony") ?? null;
  if (isDict(cer) && cer.has("scratchDir")) {
    const why = scratchDirEscape(ctx, cer.get("scratchDir")!, projectDir);
    if (why) {
      const fixed = get(orDict(l1.get("ceremony") ?? null), "scratchDir");
      errors.push(`ceremony.scratchDir ${pyValueRepr(cer.get("scratchDir")!)} invalid: ${why}; using ${pyStr(fixed)}`);
      cer.set("scratchDir", fixed);
    }
  }
  if (fallback) {
    if (!l1.has("safety")) throw new PyUncaught("KeyError", "'safety'");
    cfg.set("safety", clone(l1.get("safety")!));
    basePermissions = clone(get(l1.get("safety")!, "permissions"));
    warnings.push("safety config invalid: reverted to L1 safety values");
  }
  roleSources.set(cfg, { reviewer: ownerProviders, child: childProviders, outdated });
  return { config: cfg, warnings, errors, safetyFallback: fallback, layers, basePermissions };
}

// ---------------------------------------------------------------------------------------------------------------------------------- resolution

/** `effective_codemode(cfg, provider, role)`. */
export function effectiveCodemode(cfg: V, provider: V, role: V): boolean {
  const pr = get(get(orDict(get(orDict(get(cfg, "providers")), provider)), "roles", new Map()), role, new Map());
  const own = get(pr, "codemode");
  if (typeof own === "boolean") return own;
  return pyTruthy(get(get(orDict(get(cfg, "roles")), role, new Map()), "codemode", false));
}

/** `resolve_role(cfg, role, provider)`: {model, thinking, codemode, tools[, entries][, modelListOutdated][, idle]}. */
export function resolveRole(cfg: V, role: string, provider: string): D {
  const providers = orDict(get(cfg, "providers"));
  const provenance = isDict(cfg) ? roleSources.get(cfg) : undefined;
  const child = usesChildModelList(role);
  const modelProviders = orDict((child ? provenance?.child : role === "reviewer" ? provenance?.reviewer : undefined) ?? providers);
  const entryOf = (map: V, p: V): V => orDict(get(get(orDict(get(map, p)), "roles", new Map()), role));
  const fb = get(orDict(get(orDict(get(modelProviders, provider)), "fallback")), "provider");
  let model = get(entryOf(modelProviders, provider), "model");
  let mapProvider = provider;
  if (model === null) {
    model = pyTruthy(fb) ? get(entryOf(modelProviders, fb), "model") : null;
    if (model === null) throw new ConfigError(`role ${role} has no model for provider ${provider} and no fallback`);
    if (typeof fb === "string") mapProvider = fb;
  }
  const source = entryOf(providers, mapProvider);
  const roleThinking = mapGet(child ? entryOf(modelProviders, mapProvider) : source, "thinking");
  const maxThinking = get(cfg, "maxThinking");
  let thinking = capThinking(roleThinking, maxThinking);
  const refs = isDict(model) ? [] : Array.isArray(model) ? model : [model];
  if ((Array.isArray(model) && !child && role !== "reviewer") || refs.length === 0 ||
    !refs.every((x): x is string => typeof x === "string" && pyStrip(x) !== "")) {
    throw new ConfigError(`providers.${provider}.roles.${role}.model is invalid`);
  }
  const wasList = Array.isArray(model);
  let entries: D[] | undefined;
  if (child) {
    entries = refs.map((ref) => {
      const { base, level } = modelRef(ref, mapProvider);
      const written = level ?? roleThinking;
      return new Map<string, V>([["model", base], ["level", written], ["thinking", capThinking(capThinking(written, maxThinking), get(cfg, "childMaxThinking"))]]);
    });
    model = get(entries[0]!, "model");
    thinking = get(entries[0]!, "thinking");
  } else if (role === "reviewer") {
    const rungs = refs.map((ref) => modelRef(ref, mapProvider).rung);
    model = wasList ? rungs : rungs[0]!;
  }
  const codemode = effectiveCodemode(cfg, provider, role);
  let tools: V[] = pyList(get(get(orDict(get(cfg, "roles")), role, new Map()), "tools", []));
  if (role !== "foreman") {
    tools = withToolSearch(withPrPack(cfg, role, withGitPack(cfg, role, withWorkTools(cfg, role, withReviewTools(cfg, role, roleAllowlist(cfg, role))))));
  }
  if (codemode && !pyIn("codemode", tools)) tools.push("codemode");
  const out: D = new Map<string, V>([
    ["model", model],
    ["thinking", thinking],
    ["codemode", codemode],
    ["tools", tools],
  ]);
  if (entries) {
    out.set("entries", entries);
    if (!wasList && provenance?.outdated.has(roleKey(mapProvider, role))) {
      out.set("modelListOutdated", true);
      out.set("modelListOutdatedProvider", mapProvider);
    }
  }
  const idle = get(source, "idle");
  if (isDict(idle) && typeof idle.get("model") === "string" && idle.get("model") !== "") {
    out.set("idle", new Map<string, V>([["model", idle.get("model")!], ["thinking", capThinking(get(idle, "thinking"), maxThinking)]]));
  }
  return out;
}

/** The built-in child roles, then every other role id of the merged `roles` (not foreman). */
export function childRoles(cfg: V): string[] {
  const roles = orDict(get(cfg, "roles"));
  const keys: string[] = isDict(roles) ? [...roles.keys()] : pyList(roles).map((x) => pyStr(x));
  const extra = keys.filter((r) => r !== "foreman" && r !== SESSION_FOREMAN && !CHILD_ROLES.includes(r)).sort(cmpCodePoints);
  return [...CHILD_ROLES, ...extra];
}

export function resolveAll(cfg: V, provider: string): D {
  const out: D = new Map();
  for (const role of ["foreman", ...childRoles(cfg)]) {
    try {
      out.set(role, resolveRole(cfg, role, provider));
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      out.set(role, new Map<string, V>([["error", e.message]]));
    }
  }
  return out;
}

/** `display_name(cfg, role)`. */
export function displayName(cfg: V, role: string): string {
  const dn = get(cfg, "displayNames");
  if (isDict(dn)) return pyStr(get(dn, role, role));
  const preset = orDict(get(orDict(get(cfg, "displayPresets")), dn));
  return pyStr(get(preset, role, role));
}

export { typeName };
