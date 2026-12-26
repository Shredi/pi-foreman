// What this session itself owns, as the harness knows it from its own records, for the permission judge (classifier.ts `SESSION OWNS` block;
// docs/permissions.md, "What the judge knows about the session's own things"). Nothing here reads a command line: every fact comes from a record
// (the watcher's active PR records, the session registry, the terminal tool's list, the session manifest, the test wrapper's run records).
// Fail-closed: a source that is missing, unreadable, malformed, slow or stale contributes nothing, and no source throws.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openChildren } from "./childblocked.ts";
import { taskEndedCheck } from "./paneresume.ts";
import { pidAlive } from "./paneresume-core.ts";
import type { AddonTask } from "./bg.ts";
import type { PrKey } from "./prhost.ts";
import type { WatchRecord } from "./prwatch.ts";
import { roundWorktreeEntries } from "./roundsurface.ts";
import { readRegistryStrict } from "./session.ts";

export interface OwnFacts {
  /** Open PRs the session opened or watches by number: `host repo#n`, its checkout, the short head, the failed workflow run ids of that head. */
  prs: { pr: string; cwd: string; head: string; failedRuns: string[] }[];
  /** Pending workflow run ids proven to belong to the checked-out branch in its own repository. */
  cancellableRuns?: string[];
  /** Open child sessions by label (`label@machine` for remote children), newest first, with the hc address when it is live. */
  children: { label: string; terminal?: string }[];
  /** Open children left out by the child list cap, before the rendered block is cut. */
  childrenOmitted?: number;
  /** The session's own terminal and the hc terminals whose parent is exactly the own terminal. */
  terminals: string[];
  /** Worktrees the session made (unremoved manifest entries) with their branch. */
  worktrees: { path: string; branch?: string }[];
  /** Finished hc terminals this session started, by address: parent is the own terminal, not a child session's terminal (registry, or `fm-` named). The one `hc rm <address>` of such a terminal is own work. */
  finishedTerminals?: string[];
  /** Running test runs of the session or of a child session (matched by the checkout): the run id, the wrapper's pid and the cwd that matched. */
  tests: { id: string; pid: number; cwd: string }[];
}

export const MAX_OWN_PER_LIST = 8;
export const MAX_OWN_CHILDREN = 24;
export const HC_LS_TIMEOUT_MS = 1500;
export const HC_LS_MAX_BYTES = 256 * 1024;
export const HC_LS_CACHE_MS = 15_000;
const SOURCE_TIMEOUT_MS = 2000;

type Env = Record<string, string | undefined>;
export const noOwnFacts = (): OwnFacts => ({ prs: [], children: [], terminals: [], finishedTerminals: [], worktrees: [], tests: [] });
export const hasOwnFacts = (o: OwnFacts | undefined): o is OwnFacts => !!o && (o.prs.length > 0 || (o.cancellableRuns?.length ?? 0) > 0 || o.children.length > 0 || o.terminals.length > 0 || (o.finishedTerminals?.length ?? 0) > 0 || o.worktrees.length > 0 || o.tests.length > 0);

export interface OwnInput {
  piSessionId: string;
  /** The foreman session id (the manifest owner, what the gate passes to `roundWorktrees`). */
  foremanSession: string;
  /** The intercom id the registry stores as `parent` of the children this session opened. */
  intercomId: string;
  cwd: string;
  agentDir: string;
  env: Env;
  /** The watcher's active records. */
  watches: WatchRecord[];
  /** The failed workflow run ids the watcher saw for `key` on `head`. */
  failedRuns: (key: PrKey, head: string) => string[];
  /** Optional for a judge call with file reads and no inherited repository override. */
  cancellableRuns?: () => Promise<string[]>;
  /** `hc ls --json` parsed (any shape); undefined: not available. Default: runs `hc`. */
  hcList?: () => Promise<unknown>;
  pidAlive?: (pid: number) => boolean;
  uptime?: () => number;
  now?: () => number;
  homedir?: () => string;
}

/** Sources that answer slowly give nothing. */
function bounded<T>(p: Promise<T> | T, ms: number, empty: T): Promise<T> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(empty), ms);
    t.unref?.();
    Promise.resolve(p).then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      () => {
        clearTimeout(t);
        resolve(empty);
      },
    );
  });
}

const str = (v: unknown, max = 200): string => (typeof v === "string" ? v.slice(0, max) : "");

/** One `hc ls <args>` without a shell: the parsed output, undefined on an error, a non-zero exit, a timeout, an oversize or unparsable reply. */
function runHcLsOnce(env: Env, args: string[], timeoutMs: number): Promise<unknown> {
  return new Promise((resolve) => {
    let done = false;
    let child: ReturnType<typeof spawn> | undefined;
    const out: Buffer[] = [];
    let size = 0;
    const finish = (v: unknown): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => {
      child?.kill();
      finish(undefined);
    }, timeoutMs);
    try {
      child = spawn(env.HC_BIN?.trim() || "hc", args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], env: env as NodeJS.ProcessEnv });
    } catch {
      finish(undefined);
      return;
    }
    child.on("error", () => finish(undefined));
    child.stdout?.on("data", (d: Buffer) => {
      size += d.length;
      if (size > HC_LS_MAX_BYTES) {
        child?.kill();
        finish(undefined);
        return;
      }
      out.push(d);
    });
    child.on("close", (code) => {
      if (code !== 0) return finish(undefined);
      try {
        finish(JSON.parse(Buffer.concat(out).toString("utf8")));
      } catch {
        finish(undefined);
      }
    });
  });
}

/** `hc ls --all --json` (finished terminals too); an `hc` that rejects `--all` (non-zero exit) is asked once more with `hc ls --json`, which lists no finished terminal. The timeout covers both runs. */
export async function runHcLs(env: Env, timeoutMs: number = HC_LS_TIMEOUT_MS): Promise<unknown> {
  const t0 = Date.now();
  const all = await runHcLsOnce(env, ["ls", "--all", "--json"], timeoutMs);
  if (all !== undefined) return all;
  const left = timeoutMs - (Date.now() - t0);
  return left > 0 ? runHcLsOnce(env, ["ls", "--json"], left) : undefined;
}

interface HcTerminal {
  address: string;
  name: string;
  parent: string;
  state: string;
}

/** The terminals of an `hc ls --json` answer: a bare array or the `{"terminals": [...]}` wrapper; any other shape gives null. Entries without a string address are dropped. */
export function hcTerminals(v: unknown): HcTerminal[] | null {
  const list = Array.isArray(v) ? v : v && typeof v === "object" && Array.isArray((v as { terminals?: unknown }).terminals) ? (v as { terminals: unknown[] }).terminals : null;
  if (!list) return null;
  const out: HcTerminal[] = [];
  for (const t of list) {
    if (!t || typeof t !== "object") continue;
    const r = t as Record<string, unknown>;
    if (typeof r.address !== "string" || !r.address) continue;
    out.push({ address: r.address, name: typeof r.name === "string" ? r.name : "", parent: typeof r.parent === "string" ? r.parent : "", state: typeof r.state === "string" ? r.state : "" });
  }
  return out;
}

const hcCache = new Map<string, { at: number; value: Promise<unknown> }>();
/** Forget the cached `hc ls` answers (tests). */
export const resetHcCache = (): void => hcCache.clear();

function ownTerminal(env: Env): string {
  const pane = (env.HERDR_PANE_ID ?? "").trim();
  return pane || (env.HC_TERMINAL_ID ?? "").trim();
}

/** The runs dir the test wrapper uses (`scripts/foreman_test_run.mjs` lockPath/runsDirOf) and whether it lies in the guarded state dir. */
function testRunsDir(env: Env, agentDir: string, homedir: string): string | null {
  const guarded = path.join(path.resolve(agentDir), "pi-foreman", "state");
  let dir: string;
  if (env.FOREMAN_TEST_LOCK_DIR) dir = env.FOREMAN_TEST_LOCK_DIR;
  else {
    let a = env.PI_CODING_AGENT_DIR || path.join(homedir, ".pi", "agent");
    if (a === "~" || a.startsWith("~/") || a.startsWith("~\\")) a = path.join(homedir, a.slice(1));
    a = path.resolve(a);
    if (!fs.existsSync(a)) return null; // the wrapper falls back to the temp dir: agent-writable
    dir = path.join(a, "pi-foreman", "state");
  }
  const rel = path.relative(guarded, path.resolve(dir));
  const inside = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  return inside ? path.join(path.resolve(dir), "test-runs") : null;
}

function testsSource(i: OwnInput, childCwds: string[]): OwnFacts["tests"] {
  const dir = testRunsDir(i.env, i.agentDir, (i.homedir ?? os.homedir)());
  if (!dir) return [];
  const cwds = new Set([i.cwd, ...childCwds].filter((c) => c).map((c) => path.resolve(c)));
  const now = (i.now ?? Date.now)();
  const uptimeS = (i.uptime ?? os.uptime)();
  const ended = taskEndedCheck(() => uptimeS, i.pidAlive ?? pidAlive);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out: OwnFacts["tests"] = [];
  for (const n of names) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")) as Record<string, unknown>;
      const id = str(r.id, 80);
      if (!/^[a-z0-9-]+$/.test(id) || id !== n.slice(0, -".json".length)) continue;
      if (r.state !== "running" && r.state !== "waiting") continue;
      if (typeof r.pid !== "number" || !Number.isInteger(r.pid) || r.pid <= 0) continue;
      const cwd = str(r.cwd, 500);
      if (!cwd || !cwds.has(path.resolve(cwd))) continue;
      const started = typeof r.started === "string" ? Date.parse(r.started) : NaN;
      if (!Number.isFinite(started)) continue;
      if (ended({ id, label: "", ageSeconds: Math.max(0, (now - started) / 1000), tail: [], pid: r.pid } as AddonTask)) continue;
      out.push({ id, pid: r.pid, cwd: path.resolve(cwd) });
    } catch {
      // an unreadable record gives no fact
    }
    if (out.length >= MAX_OWN_PER_LIST) break;
  }
  return out;
}

function prsSource(i: OwnInput): OwnFacts["prs"] {
  const out: OwnFacts["prs"] = [];
  for (const w of i.watches) {
    if (!(w.own || w.created || w.opened)) continue;
    // a watch pr_create just armed has no head until the first poll: the head it opened the PR on stands in
    const head = (typeof w.state?.head === "string" && w.state.head) || (typeof w.state?.createdHead === "string" ? w.state.createdHead : "");
    if (!head || !w.key || typeof w.key.repo !== "string" || typeof w.key.host !== "string" || !Number.isInteger(w.key.n)) continue;
    let failed: string[] = [];
    try {
      failed = i.failedRuns(w.key, head).filter((x) => /^[0-9]{1,20}$/.test(x)).slice(0, MAX_OWN_PER_LIST);
    } catch {
      // no run ids: a rerun is asked as today
    }
    out.push({ pr: `${w.key.host} ${w.key.repo}#${w.key.n}`, cwd: str(w.cwd, 500), head: head.slice(0, 12), failedRuns: failed });
    if (out.length >= MAX_OWN_PER_LIST) break;
  }
  return out;
}

/** The finished hc terminals this session started (by address): its own children by parent, not its own terminal, not a child session's terminal (a registry entry's hc address, open or closed, or the harness's `fm-` name), and only rows that name a parent and a state. An unreadable registry gives none. */
function finishedSource(agentDir: string, hc: HcTerminal[], hcOwn: string, own: string): string[] {
  const reg = readRegistryStrict(agentDir);
  if (!reg) return [];
  const kidAddresses = new Set(reg.sessions.flatMap((e) => ((e.hc as { address?: unknown } | undefined)?.address && typeof (e.hc as { address?: unknown }).address === "string" ? [(e.hc as { address: string }).address] : [])));
  const out: string[] = [];
  for (const t of hc) {
    if (t.parent !== hcOwn || !t.state || t.state === "live" || t.address === own || t.address === hcOwn || t.name.startsWith("fm-") || kidAddresses.has(t.address)) continue;
    out.push(t.address.slice(0, 80));
    if (out.length >= MAX_OWN_PER_LIST) break;
  }
  return out;
}

/** The facts of one session. Never throws; each source has its own try/catch and timeout. */
export async function sessionOwns(i: OwnInput): Promise<OwnFacts> {
  const facts = noOwnFacts();
  const attempt = <T>(f: () => T, empty: T): T => {
    try {
      return f();
    } catch {
      return empty;
    }
  };
  facts.prs = attempt(() => prsSource(i), []);
  if (i.cancellableRuns) {
    const ids = await bounded(attempt(i.cancellableRuns, Promise.resolve([])), SOURCE_TIMEOUT_MS, []);
    if (ids.length) facts.cancellableRuns = ids.filter((id) => /^[0-9]{1,20}$/.test(id)).slice(0, MAX_OWN_PER_LIST);
  }
  facts.worktrees = attempt(() => roundWorktreeEntries(path.join(i.agentDir, "pi-foreman", "state"), i.foremanSession).slice(0, MAX_OWN_PER_LIST), []);
  // children: registry entries this session opened and that are still open; the strings are checked at runtime (SessionEntry has an index signature only)
  const kids = attempt(() => openChildren(i.agentDir, i.intercomId).flatMap((e) => {
    if (typeof e.label !== "string" || !e.label) return [];
    const machine = typeof e.machine === "string" ? e.machine : undefined;
    const label = e.label.slice(0, 120);
    return [{ label: machine ? `${label}@${machine}` : label, backend: e.backend, address: (e.hc as { address?: unknown } | undefined)?.address, cwd: typeof e.cwd === "string" && machine === undefined ? e.cwd : "" }];
  }), []);
  const own = ownTerminal(i.env);
  const hcOwn = (i.env.HC_TERMINAL_ID ?? "").trim();
  const wantHc = !!hcOwn || kids.some((k) => k.backend === "hc" && typeof k.address === "string");
  let hc: HcTerminal[] | null = null;
  if (wantHc) {
    const get = i.hcList ?? ((): Promise<unknown> => runHcLs(i.env));
    const key = i.piSessionId;
    const now = (i.now ?? Date.now)();
    let c = hcCache.get(key);
    if (!c || now - c.at > HC_LS_CACHE_MS || now < c.at) {
      c = { at: now, value: bounded(attempt(get, Promise.resolve(undefined)), HC_LS_TIMEOUT_MS + 500, undefined) };
      hcCache.set(key, c);
    }
    hc = hcTerminals(await c.value);
  }
  const liveAddresses = new Set((hc ?? []).filter((t) => t.state === "live").map((t) => t.address));
  facts.children = kids.slice(-MAX_OWN_CHILDREN).reverse().map((k) => ({ label: k.label, ...(k.backend === "hc" && typeof k.address === "string" && k.address && liveAddresses.has(k.address) ? { terminal: k.address.slice(0, 80) } : {}) }));
  if (kids.length > MAX_OWN_CHILDREN) facts.childrenOmitted = kids.length - MAX_OWN_CHILDREN;
  const terms: string[] = [];
  if (own) terms.push(own.slice(0, 80));
  if (hcOwn && hc) for (const t of hc) if (t.parent === hcOwn && t.state === "live" && t.address !== own) terms.push(t.address.slice(0, 80));
  facts.terminals = terms.slice(0, MAX_OWN_PER_LIST);
  facts.finishedTerminals = hcOwn && hc ? finishedSource(i.agentDir, hc, hcOwn, own) : [];
  facts.tests = await bounded(Promise.resolve().then(() => testsSource(i, kids.map((k) => k.cwd))), SOURCE_TIMEOUT_MS, []);
  return facts;
}
