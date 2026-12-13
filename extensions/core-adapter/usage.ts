// Usage counting (D8): every Pi process running the adapter, foreman and children, appends one
// JSON line per assistant `message_end` (error and aborted ones too, so retries count) to
// `<agentDir>/pi-foreman/state/usage/<foreman-session>.jsonl`. Parallel children write the same
// file, so a line is one appendFileSync call and nothing is ever read back and rewritten.
//
// How a child learns who it is: pi-subagents 0.89.0 forwards the launch parameter
// `extensionBindings` ({"<package>/<n>": JSON}) to the child as the env var
// PI_SUBAGENT_EXTENSION_BINDINGS (runs/shared/child-launch.js, childProcessEnv; runs/shared/extension-bindings.js
// drops it for an unbound launch), applied in the
// runner per child before its extensions load, one launch at a time (runs/shared/child-session.js
// applyProcessEnv / `loading`). The foreman's adapter writes its binding into the launch input in
// the tool_call hook; the child's adapter reads it when its instance is created. pi-subagents
// honours the parameter on single launches only (runs/background/async-execution.js, single path),
// so `tasks`/`chain` launches get no binding: their children log role "child", launchId null.
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import type { Env } from "./env.ts";
import { stripChildBindingEnv } from "./childenv.ts";
import { PR_MESSAGE_TYPE } from "./prwatch.ts";
import { priceRecord } from "./cost.ts";
import type { PriceTable, Rate } from "./cost.ts";

export const BINDING_NS = "pi-foreman/1";
export const BINDINGS_ENV = "PI_SUBAGENT_EXTENSION_BINDINGS";
/** Env of a worktree child: the foreman's checkout (the launch binding's workspace). */
export const CHECKOUT_ENV = "FOREMAN_CHECKOUT";
/** Env a builder or reviewer child exports: the seconds one tool call may take (the test wrapper returns before it ends). */
export const CALL_LIMIT_ENV = "FOREMAN_CALL_LIMIT_SECONDS";
export const PARENT_SESSION_ENV = "PI_SUBAGENT_PARENT_SESSION";

export const LAUNCH_KINDS = ["foreman", "first", "revision", "strong-relaunch", "fallback"] as const;
export type LaunchKind = (typeof LAUNCH_KINDS)[number];

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** What a child needs to know about its own launch. */
export interface LaunchBinding {
  foremanSession: string;
  workspace: string;
  role: string;
  launchId: string;
  kind: LaunchKind;
  model: string | null;
  /** Ladder (ladder.ts): the child's limits and rung; absent = no check. */
  ladder?: LadderLimits;
  /** Child scratch dir (childscratch.ts), set in the child as env FOREMAN_SCRATCH. */
  scratch?: string;
  /** Child kept output dir (childscratch.ts createKept), set in the child as env FOREMAN_OUT; never set without `scratch`. */
  out?: string;
  /** The launching session's own child-side handoff dir (its `PI_FOREMAN_HANDOFF_DIR`; the child's env is stripped of it): the child writes the allow-list names there (pathrules.ts childHandoffWrite). */
  handoffDir?: string;
  /** The foreman's effective retro was on: the child traces when its `trace.enabled` is null (retro.ts sessionTrace). */
  retro?: boolean;
  /** Launch `mcp` list (r68): names the MCP servers and tools this child gets, inside roles.<role>.mcp; `[]` or absent = no MCP. */
  mcp?: string[];
  /** R46: the child's read deny for this launch (childreads.ts launchReadAllowance); absent = the config limits. */
  reads?: number;
  /** R46: launch `install: true`; the child's `npm ci`/`npm install` in its owned dirs runs unasked. */
  install?: true;
  /** ceremony-fixes-2: a single launch with `worktree: true` (tasks/chain launches carry no binding yet); the child exports FOREMAN_CHECKOUT=<workspace>. */
  worktree?: true;
  /** A `[high-stakes]` review launch (highstakes.ts): its child marks no ledger item, item V included (the ledger tool refuses the mark). */
  highStakes?: true;
  /** Builder and reviewer: seconds a child tool call may take (launchmodel.ts childCallLimitSeconds); the child exports it as FOREMAN_CALL_LIMIT_SECONDS. */
  callLimitSeconds?: number;
  /** Single builder/reviewer launch: seconds of active time (run time minus test-queue wait and test runs) the child may use; the child's tool calls are refused past it (activelimit.ts). */
  activeLimitSeconds?: number;
  /** The parent-owned ask dir (childask.ts) where the child's gate writes `ask.md` for a policy ask; absent = the child cannot ask. */
  askDir?: string;
  /** Why the launch has no ask dir: the parent's `gate.childAsk` is `deny`, or the parent has no pane; absent = unknown. */
  noAsk?: "deny" | "no-pane";
  /** A review launch: the parent-owned record folder where the child's `review_verdict` tool writes `verdict.json` (verdict.ts); absent = the tool refuses. */
  verdictDir?: string;
  /** A review launch: the ledger item ids the verdict tool accepts (the launch's `items` field, resolved at the launch). */
  items?: (number | "V")[];
  /** A builder launch with `parts`: the record folder where the child's `work_report` tool writes `work.json` (worktool.ts); absent = the tool refuses. */
  workDir?: string;
  /** A builder launch with `parts`: the number of numbered parts the task has (1..20). */
  parts?: number;
  /**
   * The plan the launching session's owner approved in its own plan dialog: the plan file (absolute path) and its version hash. Written only by the adapter at the launch (index.ts recordLaunchUsage), from a plan
   * record with status approved, by the user, source dialog and an unchanged hash; a foreman-supplied binding is dropped (`stripBinding`). The helper only names the plan here: it re-checks the file and the
   * approval store at every judge call (`approvedPlanFact`), so a ref alone never gives the judge a fact.
   */
  plan?: { path: string; hash: string };
}

export interface LadderLimits {
  /** Context limit, bottom rung only. */
  strongAbove?: number;
  maxTurns?: number;
  /** Absolute context tokens of one call at which the child hands off (ladder.contextCap), any rung. */
  contextCap?: number;
  /** On the bottom rung of a role that has a strong rung. */
  bottom?: boolean;
}

export interface UsageCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface UsageLine {
  ts: string;
  workspace: string;
  foremanSession: string;
  role: string;
  provider: string | null;
  model: string | null;
  launchId: string | null;
  /** `keepalive`: a Pi cache-warming refresh (keepalive.ts), not a model turn. `tool-usage`: a ToolUsageLine, not a model call (isCostLine). */
  kind: LaunchKind | "keepalive" | "tool-usage";
  stopReason: string | null;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  cost: UsageCost;
  /** Set only when the token counts are a character-based estimate (the provider reported zero usage). */
  estimated?: true;
  /** The cost was priced from the registry or config/prices.json because the provider reported none (cost.ts). */
  costEstimated?: true;
  /** Keep-alive lines only: id of the Pi session entry (dedupe on resume). */
  entryId?: string;
  /** Keep-alive lines only: who sent the warm, Pi's CacheWarmer or pi-foreman's self-warm (selfwarm.ts). */
  source?: "pi" | "foreman";
}

/** What a session declared, hid, listed, used, found and read (toolusage.ts); names only. Lives in the usage file next to the cost lines. */
export interface ToolUsageLine {
  ts: string;
  kind: "tool-usage";
  /** The writer's own Pi session id (a child has its own); the retro counts sessions by it. */
  session: string;
  workspace?: string;
  foremanSession?: string;
  role: string;
  declared: string[];
  hidden: string[];
  used: string[];
  found: string[];
  skillsListed: string[];
  skillsHidden: string[];
  skillsRead: string[];
  /** Tool name -> package it comes from ("unknown" when Pi's source info names none). */
  sources: Record<string, string>;
}

/** False for a `tool-usage` line, true for every line a cost reader counts (a keep-alive refresh is summed apart). */
export function isCostLine(l: { kind?: unknown } | null | undefined): boolean {
  return l?.kind !== "tool-usage";
}

export function usageDir(agentDir: string): string {
  return path.join(agentDir, "pi-foreman", "state", "usage");
}

export function usageFile(agentDir: string, foremanSession: string): string {
  const safe = foremanSession.replace(/[^A-Za-z0-9_-]/g, "") || "session";
  return path.join(usageDir(agentDir), `${safe}.jsonl`);
}

export function newLaunchId(): string {
  return `L${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

/** `fallback` when the launch's provider differs from the active one, else `first`. */
export function launchKind(model: string | null, activeProvider: string | undefined): LaunchKind {
  const slash = model ? model.indexOf("/") : -1;
  if (!model || slash <= 0 || !activeProvider) return "first";
  return model.slice(0, slash) === activeProvider ? "first" : "fallback";
}

export interface RecordLaunchInput {
  foremanSession: string;
  workspace: string;
  role: string;
  model: string | null;
  /** Explicit kind (`revision`, `strong-relaunch` from later callers); default first/fallback. */
  kind?: LaunchKind;
  activeProvider?: string;
  ladder?: LadderLimits;
}

/** A new launch id with role, model and kind, kept in `registry` (keyed by launch id). */
export function recordUsageLaunch(registry: Map<string, LaunchBinding>, input: RecordLaunchInput): LaunchBinding {
  const b: LaunchBinding = {
    foremanSession: input.foremanSession,
    workspace: input.workspace,
    role: input.role,
    launchId: newLaunchId(),
    kind: input.kind ?? launchKind(input.model, input.activeProvider),
    model: input.model,
    ...(input.ladder ? { ladder: input.ladder } : {}),
  };
  registry.set(b.launchId, b);
  return b;
}

/** Single-child launch (top-level `agent`, no tasks/chain/action): its role, else null. */
export function singleLaunchRole(input: Json): string | null {
  if (!isObj(input) || input.action !== undefined) return null;
  if (Array.isArray(input.tasks) || Array.isArray(input.chain)) return null;
  return str(input.agent);
}

/**
 * The objects of a group launch that can carry launch fields: every `tasks[i]`, `chain[i]`, `chain[i].parallel[j]`, and the
 * object of a dynamic fan-out step (`chain[i].parallel` given as an object).
 */
export function groupEntryObjects(input: Json): Json[] {
  const out: Json[] = [];
  if (!isObj(input)) return out;
  if (Array.isArray(input.tasks)) for (const t of input.tasks) if (isObj(t)) out.push(t);
  if (Array.isArray(input.chain)) {
    for (const step of input.chain) {
      if (!isObj(step)) continue;
      out.push(step);
      if (Array.isArray(step.parallel)) {
        for (const p of step.parallel) if (isObj(p)) out.push(p);
      } else if (isObj(step.parallel)) out.push(step.parallel);
    }
  }
  return out;
}

function dropBinding(o: Json): void {
  if (!isObj(o.extensionBindings) || !(BINDING_NS in o.extensionBindings)) return;
  const { [BINDING_NS]: _dropped, ...rest } = o.extensionBindings;
  if (Object.keys(rest).length > 0) o.extensionBindings = rest;
  else delete o.extensionBindings;
}

/** Drop a foreman-supplied pi-foreman binding from any `subagent` call, per-entry ones included; only the adapter writes it. */
export function stripBinding(input: Json): void {
  if (!isObj(input)) return;
  dropBinding(input);
  for (const entry of groupEntryObjects(input)) dropBinding(entry);
}

/** Write the binding into the launch input's `extensionBindings` (other namespaces are kept). */
export function bindLaunch(input: Json, b: LaunchBinding): void {
  const prev = isObj(input.extensionBindings) ? input.extensionBindings : {};
  input.extensionBindings = { ...prev, [BINDING_NS]: { ...b } };
}

/** Env a child exports: the foreman's checkout for a worktree binding, nothing otherwise. */
export function checkoutEnv(b: LaunchBinding | null): Record<string, string> {
  return b?.worktree && b.workspace ? { [CHECKOUT_ENV]: b.workspace } : {};
}

const itemId = (v: unknown): number | "V" | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : v === "V" ? "V" : null);

const BINDING_CACHE = Symbol.for("pi-foreman.launch-binding");

/** Remove this package's key from the bindings env var, keeping every other key; the var goes when nothing is left. */
export function scrubBinding(env: Env): void {
  const raw = env[BINDINGS_ENV];
  if (!raw) return;
  try {
    const all = JSON.parse(raw) as unknown;
    if (!isObj(all) || !(BINDING_NS in all)) return;
    const { [BINDING_NS]: _own, ...rest } = all;
    if (Object.keys(rest).length > 0) env[BINDINGS_ENV] = JSON.stringify(rest);
    else delete env[BINDINGS_ENV];
  } catch {
    // unparsable: left as it is
  }
}

/** This process's launch binding (child side), or null. */
export function readBinding(env: Env): LaunchBinding | null {
  const raw = env[BINDINGS_ENV];
  if (!raw) return null;
  try {
    const all = JSON.parse(raw) as unknown;
    const b = isObj(all) ? all[BINDING_NS] : null;
    if (!isObj(b)) return null;
    const kind = (LAUNCH_KINDS as readonly string[]).includes(String(b.kind)) ? (b.kind as LaunchKind) : "first";
    const foremanSession = str(b.foremanSession);
    const role = str(b.role);
    const launchId = str(b.launchId);
    if (!foremanSession || !role || !launchId) return null;
    const pos = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined);
    const l = isObj(b.ladder) ? b.ladder : null;
    const limit = l ? { ladder: { strongAbove: pos(l.strongAbove), maxTurns: pos(l.maxTurns), contextCap: pos(l.contextCap), bottom: l.bottom === true } } : {};
    const scratch = str(b.scratch);
    const out = str(b.out);
    const askDir = str(b.askDir);
    const handoffDir = str(b.handoffDir);
    const noAsk = b.noAsk === "deny" || b.noAsk === "no-pane" ? b.noAsk : undefined;
    const verdictDir = str(b.verdictDir);
    const workDir = str(b.workDir);
    const planRef = isObj(b.plan) && typeof b.plan.path === "string" && path.isAbsolute(b.plan.path) && typeof b.plan.hash === "string" && /^[0-9a-f]{64}$/.test(b.plan.hash) ? { plan: { path: b.plan.path, hash: b.plan.hash } } : {};
    const items = Array.isArray(b.items) ? b.items.map(itemId).filter((x): x is number | "V" => x !== null) : null;
    const mcp = b.mcp === undefined ? {} : { mcp: Array.isArray(b.mcp) && b.mcp.every((x) => typeof x === "string") ? (b.mcp as string[]) : [] }; // malformed fails closed
    return { foremanSession, workspace: str(b.workspace) ?? "", role, launchId, kind, model: str(b.model), ...limit, ...(scratch && path.isAbsolute(scratch) ? { scratch } : {}), ...(scratch && out && path.isAbsolute(scratch) && path.isAbsolute(out) ? { out } : {}), ...(askDir && path.isAbsolute(askDir) ? { askDir } : {}), ...(noAsk ? { noAsk } : {}), ...(verdictDir && path.isAbsolute(verdictDir) ? { verdictDir } : {}), ...(items ? { items } : {}), ...(workDir && path.isAbsolute(workDir) ? { workDir } : {}), ...(pos(b.parts) && (b.parts as number) <= 20 ? { parts: b.parts as number } : {}), ...(handoffDir && (path.isAbsolute(handoffDir) || path.win32.isAbsolute(handoffDir)) ? { handoffDir } : {}), ...(b.retro === true ? { retro: true } : {}), ...mcp, ...(pos(b.reads) ? { reads: b.reads as number } : {}), ...(b.install === true ? { install: true as const } : {}), ...(b.worktree === true ? { worktree: true as const } : {}), ...(b.highStakes === true ? { highStakes: true as const } : {}), ...(pos(b.callLimitSeconds) ? { callLimitSeconds: b.callLimitSeconds as number } : {}), ...(pos(b.activeLimitSeconds) ? { activeLimitSeconds: b.activeLimitSeconds as number } : {}), ...planRef };
  } catch {
    return null;
  }
}

const CONSUMED = "consumed:";
const SLOT = Symbol.for("pi-foreman.childBindings");

/** token -> binding of the children this process already read. `globalThis`: pi rebuilds extensions on reload without a module cache. */
function slot(): Map<string, LaunchBinding> {
  const g = globalThis as unknown as Record<symbol, Map<string, LaunchBinding> | undefined>;
  return (g[SLOT] ??= new Map());
}

/**
 * A child's launch binding (child side), read once per load, and removed from `env` so nothing the child starts inherits it.
 * Invariant: only a single launch carries a binding, and pi-subagents deletes the variable for an unbound launch, so a child
 * never sees a binding that is not its own. A real value is read and replaced by `consumed:<token>`; the binding stays in this
 * process's slot, so a reload or session replacement of this child (a later load that finds its marker) keeps its role. A pi the
 * child starts is a new process: empty slot, so its marker (or missing variable) is no binding and its role is `child`.
 * A binding written by hand into the env of such a pi is read as a real value; this is not stopped (docs/safety.md).
 */
export function takeBinding(env: Env): LaunchBinding | null {
  const g = globalThis as unknown as Record<symbol, LaunchBinding | undefined>;
  const key = Object.keys(env).find((k) => k.toUpperCase() === BINDINGS_ENV);
  const raw = key === undefined ? undefined : env[key];
  if (!raw) return null;
  if (raw.startsWith(CONSUMED)) return slot().get(raw.slice(CONSUMED.length)) ?? null;
  const b = readBinding(env);
  if (!b) {
    // a reload after the key strip below: other packages' keys remain, this child's binding stays on the process
    if (g[BINDING_CACHE]) return g[BINDING_CACHE] ?? null;
    stripChildBindingEnv(env);
    return null;
  }
  const token = randomBytes(16).toString("hex");
  slot().set(token, b);
  g[BINDING_CACHE] = b;
  // own key out (verdict.ts, T12): other packages' keys stay; when none is left the variable carries the consumed marker
  scrubBinding(env);
  if (!env[BINDINGS_ENV]) stripChildBindingEnv(env, `${CONSUMED}${token}`);
  return b;
}

export interface LineContext {
  workspace: string;
  foremanSession: string;
  role: string;
  launchId: string | null;
  kind: LaunchKind;
}

/** One usage line from an assistant message (missing numbers count as 0). */
export function usageLine(ctx: LineContext, message: unknown, now: Date = new Date()): UsageLine {
  const m = isObj(message) ? message : {};
  const u = isObj(m.usage) ? m.usage : {};
  const c = isObj(u.cost) ? u.cost : {};
  return {
    ts: now.toISOString(),
    workspace: ctx.workspace,
    foremanSession: ctx.foremanSession,
    role: ctx.role,
    provider: str(m.provider),
    model: str(m.model),
    launchId: ctx.launchId,
    kind: ctx.kind,
    stopReason: str(m.stopReason),
    input: num(u.input),
    cacheRead: num(u.cacheRead),
    cacheWrite: num(u.cacheWrite),
    output: num(u.output),
    cost: { input: num(c.input), output: num(c.output), cacheRead: num(c.cacheRead), cacheWrite: num(c.cacheWrite), total: num(c.total) },
    ...(m.estimated === true ? { estimated: true as const } : {}),
  };
}

/** The line with its cost priced (registry rate, else the table) when the provider reported none. */
export function pricedLine(line: UsageLine, table: PriceTable | null | undefined, registryRate?: Rate | null): UsageLine {
  const p = priceRecord(line, table, registryRate);
  return p.estimated ? { ...line, cost: p.cost, costEstimated: true } : line;
}

/** Append one line (one write call; the directory is created on demand). Never throws; false on error. */
export function appendUsage(file: string, line: UsageLine | ToolUsageLine): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(line) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ reading

export function parseLines(text: string): UsageLine[] {
  const out: UsageLine[] = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      const v = JSON.parse(l) as unknown;
      if (isObj(v) && typeof v.role === "string") out.push(v as unknown as UsageLine);
    } catch {
      // a torn line from a crash: skip
    }
  }
  return out;
}

/** Lines of one session file, or of every file in the folder whose lines match `workspace`. */
export function readUsage(agentDir: string, opts: { session?: string; workspace?: string }): UsageLine[] {
  const files: string[] = [];
  if (opts.workspace === undefined && opts.session) files.push(usageFile(agentDir, opts.session));
  else {
    try {
      for (const f of fs.readdirSync(usageDir(agentDir))) if (f.endsWith(".jsonl")) files.push(path.join(usageDir(agentDir), f));
    } catch {
      // no folder yet
    }
  }
  const lines: UsageLine[] = [];
  for (const f of files) {
    try {
      lines.push(...parseLines(fs.readFileSync(f, "utf8")));
    } catch {
      // missing file
    }
  }
  return opts.workspace === undefined ? lines : filterWorkspace(lines, opts.workspace);
}

export function filterWorkspace(lines: UsageLine[], workspace: string): UsageLine[] {
  const want = path.resolve(workspace);
  return lines.filter((l) => typeof l.workspace === "string" && l.workspace !== "" && path.resolve(l.workspace) === want);
}

export interface Totals {
  calls: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  cost: UsageCost;
  /** Some of the cost is priced from list prices (a record without a reported cost). */
  estimated?: true;
}

export interface UsageSummary {
  byRole: Map<string, Totals>;
  byModel: Map<string, Totals>;
  total: Totals;
  /** Per kind: distinct launches (foreman: distinct foreman sessions) and model calls. */
  byKind: Map<LaunchKind, { launches: number; calls: number }>;
  /** Keep-alive lines (kind "keepalive"), which are not part of the totals above. */
  keepalive: Totals;
  /** Keep-alive calls by sender, set only when pi-foreman sent some itself (a log of Pi warms only keeps the plain line). */
  keepaliveBySource?: { pi: number; foreman: number };
}

const zero = (): Totals => ({ calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

function add(t: Totals, l: UsageLine, prices?: PriceTable | null): void {
  t.calls += 1;
  t.input += num(l.input);
  t.cacheRead += num(l.cacheRead);
  t.cacheWrite += num(l.cacheWrite);
  t.output += num(l.output);
  const p = priceRecord(l, prices);
  if (p.estimated || l.costEstimated === true) t.estimated = true;
  t.cost.input += p.cost.input;
  t.cost.output += p.cost.output;
  t.cost.cacheRead += p.cost.cacheRead;
  t.cost.cacheWrite += p.cost.cacheWrite;
  t.cost.total += p.cost.total;
}

/** Totals per role, model and kind; a record without a cost is priced from `prices` (cost.ts). */
export function aggregate(lines: UsageLine[], prices?: PriceTable | null): UsageSummary {
  const byRole = new Map<string, Totals>();
  const byModel = new Map<string, Totals>();
  const total = zero();
  const launches = new Map<LaunchKind, Set<string>>();
  const byKind = new Map<LaunchKind, { launches: number; calls: number }>();
  const keepalive = zero();
  const bySource = { pi: 0, foreman: 0 };
  let sourced = false;
  for (const l of lines) {
    if (!isCostLine(l)) continue;
    if (l.kind === "keepalive") {
      add(keepalive, l, prices);
      if (l.source === "foreman") sourced = true;
      bySource[l.source === "foreman" ? "foreman" : "pi"] += 1;
      continue;
    }
    const model = l.provider && l.model ? `${l.provider}/${l.model}` : l.model ?? "(unknown)";
    for (const [map, key] of [[byRole, l.role], [byModel, model]] as const) {
      const t = map.get(key) ?? zero();
      add(t, l, prices);
      map.set(key, t);
    }
    add(total, l, prices);
    const kind = l.kind as LaunchKind;
    const k = byKind.get(kind) ?? { launches: 0, calls: 0 };
    k.calls += 1;
    byKind.set(kind, k);
    const ids = launches.get(kind) ?? new Set<string>();
    ids.add(kind === "foreman" ? `s:${l.foremanSession}` : l.launchId ?? `none:${l.foremanSession}:${l.role}`);
    launches.set(kind, ids);
  }
  for (const [kind, ids] of launches) byKind.get(kind)!.launches = ids.size;
  return { byRole, byModel, total, byKind, keepalive, ...(sourced ? { keepaliveBySource: bySource } : {}) };
}

function cell(v: number, money = false): string {
  return money ? v.toFixed(4) : String(v);
}

/** Plain-text tables: per role, per model, totals, launches by kind. */
export function formatSummary(sum: UsageSummary, title: string): string {
  const head = ["", "calls", "input", "cacheRead", "cacheWrite", "output", "$input", "$cacheRead", "$cacheWrite", "$output", "$total"];
  const row = (name: string, t: Totals): string[] => [name, cell(t.calls), cell(t.input), cell(t.cacheRead), cell(t.cacheWrite), cell(t.output), cell(t.cost.input, true), cell(t.cost.cacheRead, true), cell(t.cost.cacheWrite, true), cell(t.cost.output, true), cell(t.cost.total, true) + (t.estimated ? "~" : "")];
  const table = (label: string, rows: string[][]): string[] => {
    const all = [[label, ...head.slice(1)], ...rows];
    const w = head.map((_, i) => Math.max(...all.map((r) => r[i].length)));
    return all.map((r) => r.map((c, i) => (i === 0 ? c.padEnd(w[i]) : c.padStart(w[i]))).join("  "));
  };
  const sorted = (m: Map<string, Totals>): string[][] => [...m.keys()].sort().map((k) => row(k, m.get(k)!));
  const out = [title];
  const ka = sum.keepalive.calls > 0 ? ["", `keep-alive: ${sum.keepalive.calls} call(s), $${sum.keepalive.cost.total.toFixed(4)}${sum.keepaliveBySource ? ` (pi ${sum.keepaliveBySource.pi}, foreman ${sum.keepaliveBySource.foreman})` : ""}`] : [];
  if (sum.total.calls === 0) return [...out, "no usage recorded", ...ka].join("\n");
  out.push("", ...table("role", [...sorted(sum.byRole), row("total", sum.total)]));
  out.push("", ...table("model", sorted(sum.byModel)));
  if (sum.total.estimated) out.push("", "~ = estimated from list prices (the provider reported no cost)");
  out.push("", "launches by kind:");
  for (const kind of LAUNCH_KINDS) {
    const k = sum.byKind.get(kind);
    if (k) out.push(`  ${kind.padEnd(16)} ${String(k.launches).padStart(4)} launch(es), ${k.calls} call(s)`);
  }
  return [...out, ...ka].join("\n");
}

// ------------------------------------------------------------- turn cause (D9)

export type TurnCause = "user" | "child" | "intercom" | "wake" | "close" | "other";

/**
 * pi-subagents custom messages that report a child's end (notify.js, subagent-executor.js, wait-subscriptions.js) or wake the parent
 * about a child. 0.89 sends the wake itself with triggerTurn (a custom run, no `input`), so these types are the only child signal:
 * control notices (src/extension/control-notices.js), steering notices (steering-notices.js) and the compaction resume (src/extension/index.js).
 * `subagent_watchdog_clarification` (the main session's watchdog, src/watchdog/register-main.js) is not a child message.
 */
export const CHILD_MESSAGE_TYPES = ["subagent-notify", "subagent-incremental-child-notify", "subagent-wait-subscription", "subagent_control_notice", "subagent_steering_notice", "subagent-compaction-resume"];
/**
 * Its native intercom (supervisor) channel: a child's contact_supervisor request (intercom/native-supervisor-channel.js),
 * and pi-intercom's inbound message (fork sync-0.19.0 index.ts:1411-1419).
 */
export const INTERCOM_MESSAGE_TYPES = ["subagent_supervisor_request", "intercom_message"];
/**
 * Legacy wake line: on Pi before 1.2.0 pi-intercom appends a message to an idle session without
 * starting a run (no extension `message_end`), then wakes it with this extension prompt (fork sync-0.19.0
 * index.ts:1424, version switch :178-185). On Pi 1.2.0+ it sends the message with triggerTurn and no
 * wake line (no `input` event). Hooks find an inbound message through intercomInbound (intercomguard.ts);
 * only the pure classifiers causeOfInput and isOwnerPrompt compare the text.
 */
export const INTERCOM_WAKE_TEXT = "New intercom message above.";
/** pi-foreman's own long-wait wake-up (wait.ts). */
export const WAKE_MESSAGE_TYPE = "foreman_wake";

/** Cause from an `input` event: typed or RPC prompts are the user's, pi-intercom's wake prompt is intercom. */
export function causeOfInput(source: unknown, text?: unknown): TurnCause {
  if (source === "extension" && text === INTERCOM_WAKE_TEXT) return "intercom";
  return source === "interactive" || source === "rpc" ? "user" : "other";
}

/** Cause from a custom message's type; null = not a trigger this measures (the cause is kept). */
export function causeOfCustom(customType: unknown): TurnCause | null {
  if (typeof customType !== "string") return null;
  if (CHILD_MESSAGE_TYPES.includes(customType)) return "child";
  if (INTERCOM_MESSAGE_TYPES.includes(customType)) return "intercom";
  if (customType === WAKE_MESSAGE_TYPE || customType === PR_MESSAGE_TYPE) return "wake";
  return null;
}

/**
 * Request messages with every `<name>: null` system-prompt section patch removed, or null when
 * nothing changed (security review S3). The section then keeps the value it had before the patch.
 * When no system message carries the section any more (a compaction stored a head without it,
 * review N2), `fallback` is put back on the first system message (or a new leading one).
 */
export function keepSection<M>(messages: readonly M[], name: string, fallback?: string): M[] | null {
  type Sys = { role?: unknown; sections?: Record<string, unknown> };
  let hit = false;
  let present = false;
  const out = messages.map((m) => {
    const sec = (m as Sys).sections;
    if ((m as Sys).role !== "system" || !sec || typeof sec !== "object" || !(name in sec)) return m;
    if (sec[name] !== null) {
      present = true;
      return m;
    }
    hit = true;
    const { [name]: _drop, ...rest } = sec;
    return { ...m, sections: rest };
  });
  if (present || !fallback) return hit ? out : null;
  const i = out.findIndex((m) => (m as Sys).role === "system");
  if (i < 0) return [{ role: "system", content: "", sections: { [name]: fallback }, timestamp: Date.now() } as M, ...out];
  const head = out[i] as Sys;
  out[i] = { ...head, sections: { ...head.sections, [name]: fallback } } as M;
  return out;
}

/**
 * Pi renders the provider's leading prompt by replaying every system message (contents joined with
 * blank lines, then the sections in Map order: a patch keeps an old key in place and appends a new
 * key at the end). `ctx.getSystemPrompt()` is a fresh build with the sections in insertion order.
 * Both hold the same texts when a section first appears mid-session, but in another order, and a
 * client that compares the two byte for byte (pi-claude-bridge) refuses the turn. When the replay
 * differs from `canonical` only in section order, the first system message gets every current
 * section in the canonical order and the later system messages lose their sections (contents stay).
 * Returns null when nothing needs to change or the texts differ in any other way.
 */
export function alignSections<M>(messages: readonly M[], canonical: string): M[] | null {
  type Sys = { role?: unknown; content?: unknown; sections?: Record<string, unknown> };
  const sys = messages.map((m, i) => ({ m: m as Sys, i })).filter((x) => x.m.role === "system");
  if (!sys.length) return null;
  const text = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "");
  const content = sys.map((x) => text(x.m.content)).filter((t) => t.length > 0).join("\n\n");
  const merged = new Map<string, string>();
  for (const { m } of sys) {
    for (const [name, v] of Object.entries(m.sections ?? {})) {
      if (v === null) merged.delete(name);
      else if (typeof v === "string") merged.set(name, v);
    }
  }
  const render = (entries: [string, string][]): string => [content, ...entries.map((e) => e[1])].filter((p) => p.length > 0).join("\n\n");
  const current = [...merged];
  if (render(current) === canonical) return null;
  if (current.some(([, t]) => t.length === 0 || !canonical.includes(t))) return null;
  const ordered = [...current].sort((a, b) => canonical.indexOf(a[1]) - canonical.indexOf(b[1]));
  if (render(ordered) !== canonical) return null;
  const first = sys[0].i;
  return messages.map((m, i) => {
    if (i === first) return { ...(m as object), sections: Object.fromEntries(ordered) } as M;
    if (!sys.some((x) => x.i === i) || !(m as Sys).sections) return m;
    const { sections: _drop, ...rest } = m as Sys & object;
    return rest as M;
  });
}
