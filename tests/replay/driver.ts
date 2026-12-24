// Replay driver for pi-foreman (design section 10), the TypeScript twin of driver.py. No external dependencies; Node 22.19+ (native type stripping).
//
// Each Rig owns a fresh temp root with:
//   agent/    PI_CODING_AGENT_DIR: settings.json (packages: this repo, which bundles pi-subagents, the permission system and pi-intercom;
//             the generated subagents block) and the L2 foreman.json (fake providers, trace on, the fake provider as a required child extension)
//   project/  a throwaway git repo, the cwd of every Pi process
//   tmp/      TMPDIR/TEMP/TMP for Pi and its detached children
// The user's real Pi agent dir is never read or written: PI_CODING_AGENT_DIR always points into the temp root, and inherited
// PI_* / FOREMAN_* / HERDR_* / HC_* variables are dropped (so is NODE_TEST_CONTEXT, which `node --test` sets for a scenario file).
//
// Environment knobs (same as driver.py):
//   FOREMAN_PI_CLI         path to Pi's cli.js; wins over the defaults, which are tried in order:
//                          Node's global node_modules, then Pi's managed install under ~/.pi/agent/install/releases,
//                          and finally the global node_modules reported by `npm root -g`
//   FOREMAN_REPLAY_KEEP=1  keep temp roots for inspection
//
// Python -> TypeScript names (keyword arguments became options objects; every method that waits on a process is async, timeouts stay in seconds):
//   npm_root_global -> npmRootGlobal        pi_cli_candidates(npm_root=None) -> piCliCandidates(environ, npmRoot: null or undefined = default lookup)   resolve_pi_cli -> resolvePiCli    pi_cli -> piCli
//   bundled_check -> bundledCheck           deep_merge -> deepMerge                provider_map -> providerMap
//   scenario_tmp_base -> scenarioTmpBase    stop_intercom_broker -> stopIntercomBroker
//   Rig(name, script, providers=, config=, settings=, unmapped=, project_config=, l2_providers=, intercom=)
//        -> new Rig(name, script, { providers, config, settings, unmapped, projectConfig, l2Providers, intercom })
//   Rig.state_dir -> stateDir   Rig.pi_args -> piArgs   Rig.start(provider, extra_args, env) -> start(provider, { extraArgs, env }) (async)
//   Rig.run_print(prompt, provider, mode, timeout, extra_args) -> runPrint(prompt, { provider, mode, timeout, extraArgs }) (async, [code, out, stderr])
//   Rig.traces -> traces   Rig.wait_trace(pred, timeout, interval) -> waitTrace(pred, { timeout, interval }) (async)   Rig.close -> close (async)
//   PiRpc: next_id -> nextId   session_id -> sessionId   wait_child_notify(timeout, answers) -> waitChildNotify({ timeout, answers })
//          prompt(text, answers, timeout) -> prompt(text, { answers, timeout })   request(record, timeout) -> request(record, timeout)
//          drain(seconds, answers) -> drain(seconds, answers)   close(timeout) -> close(timeout)   (all async except nextId)
//   tool_results -> toolResults   notifications   normalise_wake -> normaliseWake   wake_messages -> wakeMessages   shape
//   load_fixture -> loadFixture   marker   trace_of -> traceOf   load_golden -> loadGolden   wait_until(pred, timeout, describe, interval)
//        -> waitUntil(pred, { timeout, describe, interval }) (async)
//   Constants: PROVIDER_A, PROVIDER_B, ROLES, DIALOGS, PAD, WAKE_TYPES. Python tuples are arrays; TimeoutError and EOFError are classes here.
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { removeTreeWithRetry } from "../../scripts/rm_retry.mjs";
import { recordDescendants } from "./_record-descendants.ts";

export const REPO = path.resolve(import.meta.dirname, "..", "..");
export const HERE = import.meta.dirname;
export const FAKE_PROVIDER = path.join(HERE, "fake_provider.ts");
export const PROVIDER_A = "foreman-fake";
export const PROVIDER_B = "foreman-fake-b";
export const ROLES = ["foreman", "planner", "explorer", "builder", "reviewer", "senior-reviewer", "finalizer"];
export const DIALOGS = ["select", "confirm", "input", "editor"];

export type Rec = Record<string, any>;
export type Answer = Rec | ((rec: Rec) => Rec);

export class TimeoutError extends Error {
  override name = "TimeoutError";
}
export class EOFError extends Error {
  override name = "EOFError";
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const nowSecs = () => Date.now() / 1000;
const elapsedMs = (start: number) => Math.round(performance.now() - start);

// ------------------------------------------------------------ Python-shaped text (diagnostics keep the Python wording)

/** JSON as Python's json.dumps writes it: ", " and ": " separators, non-ASCII escaped. */
function pyJson(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "string") return JSON.stringify(v).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  if (Array.isArray(v)) return `[${v.map(pyJson).join(", ")}]`;
  if (typeof v === "object") {
    return `{${Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `${pyJson(k)}: ${pyJson(x)}`).join(", ")}}`;
  }
  return String(v as number | boolean | bigint);
}

/** repr() of a Python str: single quotes unless the text holds a single quote and no double quote. */
function pyStr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  const body = s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
  return quote + (quote === "'" ? body.replace(/'/g, "\\'") : body) + quote;
}

/** repr() of a JSON-like value as Python prints it. */
function pyRepr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "string") return pyStr(v);
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(", ")}]`;
  if (typeof v === "object") return `{${Object.entries(v).map(([k, x]) => `${pyStr(k)}: ${pyRepr(x)}`).join(", ")}}`;
  return String(v as string); // symbols and functions never come from JSON
}

/** str() of a JSON-like value as Python's `%s` prints it: a string as is, anything else as its repr. */
export function pyText(v: unknown): string {
  return typeof v === "string" ? v : pyRepr(v);
}

const isObject = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

// ------------------------------------------------------------------ Pi CLI resolution

/** The path of an executable on PATH (PATHEXT on Windows), or throws like the Python `_tool`. */
function tool(name: string): string {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext.toLowerCase());
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // not here
      }
    }
  }
  throw new Error(`${name} not found on PATH`);
}

let npmRootCache: string | null = null;

/** `npm root -g`, looked up once. */
export function npmRootGlobal(): string {
  if (npmRootCache === null) {
    const npm = tool("npm");
    const viaShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(npm); // a .cmd shim needs a shell since Node 20.12
    const r = viaShell
      ? spawnSync(`"${npm}" root -g`, { shell: true, encoding: "utf8", timeout: 60_000, windowsHide: true })
      : spawnSync(npm, ["root", "-g"], { encoding: "utf8", timeout: 60_000, windowsHide: true });
    if (r.error) throw r.error;
    npmRootCache = String(r.stdout).trim();
  }
  return npmRootCache;
}

const PI_PACKAGE = ["@earendil-works", "pi-coding-agent"];

/** [version, range] from packages.lock.json, so the install hint follows the supported range. */
function piPin(): [string, string] {
  try {
    const pi = JSON.parse(fs.readFileSync(path.join(REPO, "packages.lock.json"), "utf8")).pi;
    if (typeof pi.version !== "string" || typeof pi.range !== "string") throw new Error("no pin");
    return [pi.version, pi.range];
  } catch {
    return ["<pinned>", "<supported>"];
  }
}

const bundledPiCli = (root: string) => path.join(root, ...PI_PACKAGE, "dist", "bundle", "cli.js");
const isPiCli = (cli: string) => path.basename(cli) === "cli.js" && fs.statSync(cli, { throwIfNoEntry: false })?.isFile();

/** Pi CLI paths in lookup order. FOREMAN_PI_CLI is the only candidate when set. An injected npmRoot (path or function) replaces the
 * default global lookup and comes before the managed install. Otherwise try Node's global node_modules, then Pi's managed install,
 * and only ask `npm root -g` if neither has a CLI. A failed npm lookup drops that candidate. */
export function piCliCandidates(
  environ: Record<string, string | undefined> = process.env,
  npmRoot?: string | null | (() => string),
  home: string = os.homedir(),
): string[] {
  const explicit = environ.FOREMAN_PI_CLI;
  if (explicit) return [explicit];
  const out: string[] = [];
  if (npmRoot != null) {
    try {
      const root = typeof npmRoot === "function" ? npmRoot() : npmRoot;
      if (root) out.push(bundledPiCli(root));
    } catch {
      // the injected lookup failed
    }
  } else {
    const bin = path.dirname(process.execPath);
    if (process.platform === "win32") {
      if (environ.APPDATA) out.push(bundledPiCli(path.join(environ.APPDATA, "npm", "node_modules")));
      out.push(bundledPiCli(path.join(bin, "node_modules")));
    } else {
      out.push(bundledPiCli(path.resolve(bin, "..", "lib", "node_modules")));
    }
  }
  const install = path.join(home, ".pi", "agent", "install");
  let current = "";
  try {
    current = fs.readFileSync(path.join(install, "current-version"), "utf8").trim();
  } catch {
    // no managed install
  }
  if (current && !current.includes("/") && !current.includes("\\") && current !== "." && current !== "..") {
    out.push(path.join(install, "releases", current, "node_modules", ...PI_PACKAGE, "dist", "cli.js"));
  } else {
    out.push(path.join(install, "current-version")); // named in the error so the reader sees where it looked
  }
  if (npmRoot == null && !out.some(isPiCli)) {
    try {
      const root = npmRootGlobal();
      if (root) out.push(bundledPiCli(root));
    } catch {
      // npm could not supply a root
    }
  }
  return out;
}

/** First existing candidate; an Error naming every path tried otherwise. */
export function resolvePiCli(
  environ?: Record<string, string | undefined>,
  npmRoot?: string | null | (() => string),
  home?: string,
): string {
  const tried = piCliCandidates(environ, npmRoot, home);
  const cli = tried.find(isPiCli);
  if (cli) return cli;
  const [version, range] = piPin();
  throw new Error(
    `Pi CLI not found; tried: ${tried.join(", ")} (Pi ${range} is supported: npm install -g @earendil-works/pi-coding-agent@${version}, or set FOREMAN_PI_CLI to its cli.js)`,
  );
}

export function piCli(): string {
  return resolvePiCli();
}

/** The repo package entry brings pi-subagents and pi-intercom from <repo>/node_modules. */
export function bundledCheck(): void {
  for (const rel of ["pi-subagents", "pi-intercom"]) {
    if (!fs.statSync(path.join(REPO, "node_modules", rel, "package.json"), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`${rel} missing under ${path.join(REPO, "node_modules")} (run npm install in the repo)`);
    }
  }
}

// ------------------------------------------------------------------ config helpers

export function deepMerge(base: Rec, over: Rec): Rec {
  const out: Rec = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = isObject(v) && isObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out;
}

export function providerMap(providers: string[], unmapped: string[] = []): Rec {
  // every fake provider also gets a review model: the gate sends lines that are neither floor nor default to review
  const out: Rec = {};
  for (const p of providers) {
    const roles: Rec = {};
    for (const r of ROLES) if (!unmapped.includes(r)) roles[r] = { model: `${p}/${r}` };
    out[p] = { roles, review: { model: `${p}/review-allow` } };
  }
  return out;
}

/** True if `p` (literal or resolved) is /tmp or below it. Never on Windows. */
function underTmp(p: string): boolean {
  if (process.platform === "win32") return false;
  let real = path.resolve(p);
  try {
    real = fs.realpathSync(p);
  } catch {
    // keep the literal form
  }
  return [path.resolve(p), real].some((c) => c === "/tmp" || c.startsWith("/tmp/"));
}

/** Base dir for scenario workspaces, never under a literal /tmp. The overlay adds /tmp as a write root on non-win32, so a workspace
 * below it (Linux CI: os.tmpdir() == /tmp) would be classed tmp-scratch and hide the containment the scenarios assert.
 * PI_FOREMAN_TEST_TMP overrides the base (mirrors extensions/core-adapter/test/_tmpbase.ts). */
export function scenarioTmpBase(): string {
  const env = (process.env.PI_FOREMAN_TEST_TMP ?? "").trim();
  let base = env || os.tmpdir();
  if (underTmp(base)) base = path.join(os.homedir(), ".cache", "pi-foreman-tests");
  fs.mkdirSync(base, { recursive: true });
  return base;
}

/** SIGTERM the pi-intercom broker a session left in `agent` (its <agent>/intercom/broker.pid); it exits on SIGTERM. */
export function stopIntercomBroker(agent: string): void {
  let pid: number;
  try {
    const text = fs.readFileSync(path.join(agent, "intercom", "broker.pid"), "utf8").trim();
    if (!/^[+-]?\d+$/.test(text)) return;
    pid = Number(text);
  } catch {
    return;
  }
  // driver.py has the same gap (a pid of 0 or a negative one would signal a process group); step 30 deletes it, so it is not edited here.
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // already gone (ESRCH), or not ours
  }
}

// ------------------------------------------------------------------ Rig

export interface RigOptions {
  providers?: string[];
  config?: Rec | null;
  settings?: Rec | null;
  unmapped?: string[];
  /** Written to project/.pi/foreman.json after the user block is generated (Pi runs with --approve, so the adapter trusts it). */
  projectConfig?: Rec | null;
  /** false leaves the L2 `providers` map, and so the generated agentOverridesByProvider, empty. */
  l2Providers?: boolean;
  intercom?: boolean;
}

const sh = (cmd: string, args: string[], cwd?: string) =>
  spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 60_000, windowsHide: true });

function pythonCommand(): string {
  return process.env.PI_FOREMAN_PYTHON || (process.platform === "win32" ? "python" : "python3");
}

/** One throwaway Pi world: agent dir + project + tmp, plus the processes started in it. */
export class Rig {
  root: string;
  procs: PiRpc[] = [];
  closeDiagnostics = "Rig.close has not run";
  agent: string;
  private readonly spawnedPids: string;
  private aliveAtWaitBound: string[] = [];
  project = "";
  tmp = "";
  okHost = "";
  script = "";
  private readonly replayCache = process.env.FOREMAN_REPLAY_CACHE;
  private nodeCache: string | null | undefined;

  constructor(name: string, script: Rec, opts: RigOptions = {}) {
    // pi-intercom's broker socket lives in the agent dir; macOS caps socket paths at 103 bytes, which the default temp dir there exceeds,
    // so intercom rigs use /tmp on POSIX.
    const base = opts.intercom && process.platform !== "win32" && fs.existsSync("/tmp") ? "/tmp" : scenarioTmpBase();
    this.root = fs.realpathSync(fs.mkdtempSync(path.join(base, `pf-replay-${name}-`)));
    this.agent = path.join(this.root, "agent");
    this.spawnedPids = path.join(this.root, "spawned-pids");
    try {
      this.setup(script, opts);
    } catch (err) {
      // The constructor cannot await close() and the caller's cleanup is not registered yet.
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      stopIntercomBroker(this.agent);
      for (const ms of this.waitForProcesses()) Atomics.wait(sleeper, 0, 0, ms);
      this.cleanup();
      throw err;
    }
  }

  private setup(script: Rec, opts: RigOptions): void {
    const providers = opts.providers ?? [PROVIDER_A];
    const unmapped = opts.unmapped ?? [];
    const l2Providers = opts.l2Providers ?? true;
    const intercom = opts.intercom ?? false;
    this.project = path.join(this.root, "project");
    this.tmp = path.join(this.root, "tmp");
    for (const d of [this.agent, this.project, this.tmp]) fs.mkdirSync(d);
    sh("git", ["init", "-q"], this.project);
    // the pressure sampler never reads the live host in a rig: an ok host sample unless a case passes its own PI_FOREMAN_PRESSURE_FIXTURE
    this.okHost = path.join(this.root, "host-ok.json");
    fs.writeFileSync(this.okHost, JSON.stringify({ loadPerCore: 0.1, load1PerCore: 0.1, freeMemMB: 16000, freeDiskGB: 500 }));
    this.script = path.join(this.root, "script.json");
    fs.writeFileSync(this.script, JSON.stringify(script, null, 1));
    let l2: Rec = {
      providers: l2Providers
        ? providerMap(providers, unmapped)
        : Object.fromEntries(providers.map((p) => [p, { review: { model: `${p}/review-allow` } }])), // the review model is user-layer only
      trace: { enabled: true },
      // the presence probe never reads the host's keyboard state in a rig; a case that tests the gate sets presence itself
      presence: { enabled: false },
      safety: { requiredChildExtensions: [FAKE_PROVIDER] },
      // Scenarios written for detached launches keep them; launch-wait scenarios set "block".
      ceremony: { launchWait: "detach" },
      // the open-PRs refresher never runs in a rig: its fake-gh calls would race the goldens and the pr_gate marker
      radar: { openPrs: { enabled: false } },
      // the replay scenarios pin the routine unclassified-allow path; the shipped default is "judge" (a case that tests it sets gate.unclassified itself)
      gate: { unclassified: "allow" },
    };
    if (opts.config) l2 = deepMerge(l2, opts.config);
    fs.writeFileSync(path.join(this.agent, "foreman.json"), JSON.stringify(l2, null, 1));
    const gen = sh(pythonCommand(), [
      path.join(REPO, "scripts", "foreman_config.py"), "generate-subagents", "--json",
      "--agent-dir", this.agent, "--project-dir", this.project,
    ]);
    if (gen.error) throw gen.error;
    // Exit 3 = roles without a model (expected when `unmapped` is set); the block is still written.
    if (gen.status !== 0 && !((unmapped.length > 0 || !l2Providers) && gen.status === 3)) {
      throw new Error(`generate-subagents failed: ${gen.stderr}`);
    }
    const block = JSON.parse(gen.stdout).subagents;
    bundledCheck();
    // one package entry: the repo brings pi-subagents and intercom; non-intercom rigs filter intercom out; every rig filters the
    // bundled pi-background-tasks out (the replay baselines never had bg_run)
    const entry = {
      source: REPO,
      extensions: intercom
        ? ["!node_modules/pi-background-tasks/**"]
        : ["!node_modules/pi-intercom/**", "!node_modules/pi-background-tasks/**"],
    };
    let st: Rec = { packages: [entry], subagents: block };
    if (opts.settings) st = deepMerge(st, opts.settings);
    fs.writeFileSync(path.join(this.agent, "settings.json"), JSON.stringify(st, null, 1));
    if (opts.projectConfig != null) {
      fs.mkdirSync(path.join(this.project, ".pi"));
      fs.writeFileSync(path.join(this.project, ".pi", "foreman.json"), JSON.stringify(opts.projectConfig, null, 1));
    }
  }

  get stateDir(): string {
    return path.join(this.agent, "pi-foreman", "state");
  }

  env(extra: Record<string, string> = {}): Record<string, string> {
    // Set up the link once before the first Pi start. Pi's bundled jiti uses <tmp>/jiti; rmSync leaves the target alone.
    if (this.replayCache && this.nodeCache === undefined) {
      try {
        const cache = path.resolve(this.replayCache);
        const jiti = path.join(cache, "jiti");
        fs.mkdirSync(jiti, { recursive: true });
        fs.symlinkSync(jiti, path.join(this.tmp, "jiti"), process.platform === "win32" ? "junction" : "dir");
        this.nodeCache = path.join(cache, "node");
      } catch (err) {
        this.nodeCache = null;
        process.stderr.write(`replay cache: cannot link jiti; starting cold: ${String(err).split(/\r?\n/, 1)[0]}\n`);
      }
    }
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      const up = k.toUpperCase();
      if (v === undefined || /^(PI_|FOREMAN_|HERDR_|HC_)/.test(up) || ["TMPDIR", "TEMP", "TMP", "NODE_TEST_CONTEXT"].includes(up)) continue;
      if (this.replayCache && up === "NODE_COMPILE_CACHE") continue;
      env[process.platform === "win32" && up === "NODE_OPTIONS" ? up : k] = v;
    }
    if (this.nodeCache) env.NODE_COMPILE_CACHE = this.nodeCache;
    Object.assign(env, {
      PI_CODING_AGENT_DIR: this.agent,
      FOREMAN_FAKE_SCRIPT: this.script,
      TMPDIR: this.tmp,
      TEMP: this.tmp,
      TMP: this.tmp,
      PI_FOREMAN_PRESSURE_FIXTURE: this.okHost,
      // no network, and no detached package check (updatestart.ts) that would outlive the rig and write into the shared compile cache; a case that wants it passes "0"
      PI_OFFLINE: "1",
    });
    Object.assign(env, extra);
    const preload = JSON.stringify(path.join(HERE, "_spawn-record.cjs"));
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --require=${preload}`.trimStart();
    env.FOREMAN_REPLAY_PID_FILE = this.spawnedPids;
    return env;
  }

  piArgs(provider: string, modeArgs: string[], extraArgs: string[] = []): string[] {
    return [process.execPath, piCli(), ...modeArgs, "-e", FAKE_PROVIDER, "--model", `${provider}/foreman`, "--approve", ...extraArgs];
  }

  async start(provider: string = PROVIDER_A, opts: { extraArgs?: string[]; env?: Record<string, string> } = {}): Promise<PiRpc> {
    const p = new PiRpc(this.piArgs(provider, ["--mode", "rpc"], opts.extraArgs ?? []), this.project, this.env(opts.env), this.spawnedPids);
    this.procs.push(p);
    return p;
  }

  /** One-shot `pi --mode json|text -p` (text = print mode): resolves to [exit code, stdout records or text, stderr]. */
  async runPrint(
    prompt: string,
    opts: { provider?: string; mode?: string; timeout?: number; extraArgs?: string[] } = {},
  ): Promise<[number, Rec[] | string, string]> {
    const mode = opts.mode ?? "json";
    const timeout = opts.timeout ?? 60;
    const args = this.piArgs(opts.provider ?? PROVIDER_A, ["--mode", mode, "-p", prompt], opts.extraArgs ?? []);
    const child = spawn(args[0] as string, args.slice(1), { cwd: this.project, env: this.env(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    const code = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new TimeoutError(`pi --mode ${mode} -p timed out after ${timeout}s`));
      }, timeout * 1000);
      child.once("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.once("close", (c, signal) => {
        clearTimeout(timer);
        resolve(c ?? (signal ? -(os.constants.signals[signal] ?? 1) : -1));
      });
    });
    const stdout = Buffer.concat(out).toString("utf8");
    const stderr = Buffer.concat(err).toString("utf8");
    if (mode !== "json") return [code, stdout, stderr];
    const recs: Rec[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      try {
        recs.push(JSON.parse(line));
      } catch {
        // not a record
      }
    }
    return [code, recs, stderr];
  }

  // ----------------------------------------------------------------- trace

  /** {file stem: [records]} for every trace file in the state dir. */
  traces(): Record<string, Rec[]> {
    const out: Record<string, Rec[]> = {};
    let names: string[];
    try {
      names = fs.readdirSync(this.stateDir);
    } catch {
      return out;
    }
    for (const f of names.filter((n) => /^trace-.*\.jsonl$/.test(n)).sort()) {
      const recs: Rec[] = [];
      for (const line of fs.readFileSync(path.join(this.stateDir, f), "utf8").split(/\r?\n/)) {
        if (line.trim()) recs.push(JSON.parse(line));
      }
      out[f.replace(/\.jsonl$/, "")] = recs;
    }
    return out;
  }

  /** Poll the trace files until predicate(traces) is truthy; resolve to the traces. */
  async waitTrace(predicate: (traces: Record<string, Rec[]>) => unknown, opts: { timeout?: number; interval?: number } = {}): Promise<Record<string, Rec[]>> {
    const timeout = opts.timeout ?? 60;
    const interval = opts.interval ?? 0.25;
    const deadline = nowSecs() + timeout;
    while (true) {
      const t = this.traces();
      if (predicate(t)) return t;
      if (nowSecs() > deadline) throw new TimeoutError(`trace condition not met within ${timeout.toFixed(0)}s: ${pyJson(t).slice(0, 2000)}`);
      await sleep(interval * 1000);
    }
  }

  /** Removes the root when it sits directly in a temp base and carries the pf-replay- prefix; never throws. */
  private removeRoot(): string {
    const real = (p: string) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    const tmpRoots = new Set([real(os.tmpdir()), real("/tmp"), real(scenarioTmpBase())]);
    if (!tmpRoots.has(path.dirname(this.root)) || !path.basename(this.root).startsWith("pf-replay-")) return "skipped (not a rig temp root)";
    try {
      removeTreeWithRetry(this.root);
      return "ok";
    } catch (e) {
      const err = e as (NodeJS.ErrnoException & { path?: string }) | undefined;
      const code = err?.code ?? "UNKNOWN";
      process.stderr.write(`replay: could not remove rig root ${JSON.stringify(this.root)} (${code})\n`);
      return err?.path ? `${code} at ${JSON.stringify(path.relative(this.root, err.path) || ".")}` : code;
    }
  }

  /** Yield the poll delays so both close() and failed synchronous setup can drain before cleanup. */
  private *waitForProcesses(timeout = 15): Generator<number> {
    this.aliveAtWaitBound = [];
    const read = () => {
      try {
        return fs.readFileSync(this.spawnedPids, "utf8");
      } catch {
        return ""; // may not exist, e.g. if setup failed before starting Pi
      }
    };
    const livePids = (snapshot: string) => {
      const pids = new Map<number, string>();
      for (const line of snapshot.split("\n")) {
        const [id, command = ""] = line.split("\t", 2);
        if (!id || !/^\d+$/.test(id)) continue;
        const pid = Number(id);
        if (pid > 0 && !pids.get(pid)) pids.set(pid, command);
      }
      return [...pids].filter(([pid]) => {
        try {
          return process.kill(pid, 0);
        } catch (e) {
          return (e as NodeJS.ErrnoException).code === "EPERM";
        }
      }).sort(([a], [b]) => a - b);
    };
    const deadline = performance.now() + Math.min(timeout, 15) * 1000;
    for (;;) {
      const snapshot = read();
      // Once the recorded parents are gone, any children they started are already on disk.
      if (livePids(snapshot).length === 0 && snapshot === read()) return;
      const left = deadline - performance.now();
      if (!(left > 0)) {
        const alive = livePids(read());
        if (alive.length) process.stderr.write(`replay: processes still alive after close: ${alive.map(([pid]) => pid).join(", ")}\n`);
        this.aliveAtWaitBound = alive.map(([pid, command]) => command ? `${pid} (${command})` : String(pid));
        return;
      }
      yield Math.min(50, left);
    }
  }

  async close(processWaitTimeout?: number): Promise<void> {
    let start = performance.now();
    for (const p of this.procs) await p.close();
    const rpcMs = elapsedMs(start);
    start = performance.now();
    stopIntercomBroker(this.agent);
    const brokerMs = elapsedMs(start);
    start = performance.now();
    for (const ms of this.waitForProcesses(processWaitTimeout)) await sleep(ms);
    const waitMs = elapsedMs(start);
    start = performance.now();
    const removal = this.cleanup();
    this.closeDiagnostics = `Rig.close: removal=${removal}; alive at wait bound=${this.aliveAtWaitBound.join(", ") || "none"}; `
      + `rpc=${rpcMs}ms broker=${brokerMs}ms descendants=${waitMs}ms remove=${elapsedMs(start)}ms; `
      + (this.procs.map((p) => p.closeDiagnostics).join("; ") || "no Pi");
  }

  /** Keep the root (FOREMAN_REPLAY_KEEP=1) or remove it after the processes have drained. */
  private cleanup(): string {
    if (process.env.FOREMAN_REPLAY_KEEP === "1") {
      process.stderr.write(`replay: kept ${this.root}\n`);
      return "kept";
    }
    return this.removeRoot();
  }
}

// ------------------------------------------------------------------ PiRpc

/** Splits a byte stream on LF only (see Pi docs/rpc.md): feed chunks, take the complete lines, then the unterminated rest at EOF. */
class LineSplitter {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const lines: Buffer[] = [];
    let nl = this.buf.indexOf(0x0a);
    while (nl >= 0) {
      lines.push(this.buf.subarray(0, nl));
      this.buf = this.buf.subarray(nl + 1);
      nl = this.buf.indexOf(0x0a);
    }
    return lines;
  }

  rest(): Buffer {
    return this.buf;
  }
}

const stripCr = (b: Buffer): Buffer => {
  let end = b.length;
  while (end > 0 && b[end - 1] === 0x0d) end -= 1;
  return b.subarray(0, end);
};

/** `pi --mode rpc` with stdin kept open. JSONL split on LF only (see Pi docs/rpc.md). */
export class PiRpc {
  proc: ChildProcess;
  stderr: string[] = [];
  seen: Rec[] = [];
  badLines = 0; // stdout lines that were not JSON object records
  badTail: string[] = [];
  private n = 0;
  private queue: (Rec | null)[] = [];
  private waiter: (() => void) | null = null;
  private exited: Promise<void>;
  private outEnded: Promise<void>;
  private errEnded: Promise<void>;
  private readonly started = performance.now();
  private readonly closePhases: string[] = [];
  private termination: string = "no";
  private pipesMs = 0;
  private readonly spawnedPids?: string;

  constructor(args: string[], cwd: string, env: Record<string, string>, spawnedPids?: string) {
    this.spawnedPids = spawnedPids;
    // no `detached`: on Windows it opens a console window; windowsHide keeps the child quiet
    this.proc = spawn(args[0] as string, args.slice(1), { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const proc = this.proc;
    proc.stdin?.on("error", () => {}); // EPIPE after the child exits: the next read reports the exit
    this.exited = new Promise<void>((resolve) => {
      proc.once("exit", () => resolve());
      proc.once("error", (e) => {
        this.stderr.push(String(e.message));
        this.put(null);
        resolve();
      });
    });
    const splitter = new LineSplitter();
    this.outEnded = new Promise<void>((resolve) => {
      proc.stdout?.on("data", (chunk: Buffer) => {
        for (const line of splitter.push(chunk)) this.readLine(stripCr(line));
      });
      proc.stdout?.once("end", () => {
        const rest = stripCr(splitter.rest());
        if (rest.toString("utf8").trim()) this.readLine(rest); // an unterminated fragment at EOF
        this.put(null);
        resolve();
      });
      proc.stdout?.once("error", () => resolve());
    });
    const errSplitter = new LineSplitter();
    this.errEnded = new Promise<void>((resolve) => {
      const take = (b: Buffer) => this.stderr.push(b.toString("utf8").trimEnd());
      proc.stderr?.on("data", (chunk: Buffer) => {
        for (const line of errSplitter.push(chunk)) take(line);
      });
      proc.stderr?.once("end", () => {
        const rest = errSplitter.rest();
        if (rest.length > 0) take(rest);
        resolve();
      });
      proc.stderr?.once("error", () => resolve());
    });
  }

  private put(rec: Rec | null): void {
    this.queue.push(rec);
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  private readLine(line: Buffer): void {
    if (line.length === 0) return;
    try {
      const rec = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
      if (!isObject(rec)) throw new Error("not a record");
      this.put(rec);
    } catch {
      this.badLines += 1;
      this.badTail = [...this.badTail, line.toString("utf8").slice(0, 300)].slice(-5);
    }
  }

  send(record: Rec): void {
    this.proc.stdin?.write(`${JSON.stringify(record)}\n`);
  }

  nextId(): string {
    this.n += 1;
    return `req-${this.n}`;
  }

  /** The last 25 records seen (type, customType, role) and the unparseable stdout lines, for a timeout message. */
  private diagnostics(): string {
    const tail = this.seen.slice(-25).map((r) => {
      const msg = isObject(r.message) ? r.message : {};
      const entry = isObject(r.entry) ? r.entry : {};
      const parts = [r.type, msg.customType || entry.customType || null, msg.role];
      return `(${parts.map((x) => pyRepr(x ?? null)).join(", ")})`;
    });
    return `stderr tail: ${this.stderr.slice(-15).join("\n")}\nlast ${tail.length} of ${this.seen.length} records (type, customType, role): [${tail.join(", ")}]\nunparseable stdout lines: ${this.badLines}, last: ${pyRepr(this.badTail)}`;
  }

  private async next(deadline: number): Promise<Rec> {
    while (this.queue.length === 0) {
      const left = deadline - nowSecs();
      if (left <= 0) {
        const running = this.proc.pid !== undefined && this.proc.exitCode === null && this.proc.signalCode === null;
        const age = ((performance.now() - this.started) / 1000).toFixed(1);
        throw new TimeoutError(`no RPC record in time; Pi started ${age}s ago (still running: ${running ? "yes" : "no"}); ${this.diagnostics()}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.waiter = null;
          resolve();
        }, left * 1000);
        this.waiter = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    const rec = this.queue.shift() as Rec | null;
    if (rec === null) {
      const code = this.proc.exitCode;
      throw new EOFError(`pi exited (code ${code === null ? "None" : code}); ${this.diagnostics()}`);
    }
    this.seen.push(rec);
    return rec;
  }

  private answer(rec: Rec, answers: Answer[]): void {
    if (rec.type === "extension_ui_request" && DIALOGS.includes(rec.method)) {
      const first = answers.shift() ?? { cancelled: true };
      const ans = { ...(typeof first === "function" ? first(rec) : first) }; // a function sees the open dialog first
      this.send({ ...ans, type: "extension_ui_response", id: rec.id });
    }
  }

  /**
   * Block until `get_state` says the session is neither streaming nor compacting (a late background wake may still be running).
   * Streaming: consume records until `agent_settled`, then ask again. Only compacting (a compaction outside a run may end without
   * `agent_settled`): consume records for up to 0.5 s, then ask again. Every record read goes to `out`; dialogs are answered from `answers`.
   */
  private async waitIdle(answers: Answer[], out: Rec[], deadline: number): Promise<void> {
    while (true) {
      const rid = this.nextId();
      this.send({ id: rid, type: "get_state" });
      let settled = false;
      let state: Rec | null = null;
      while (state === null) {
        const rec = await this.next(deadline);
        out.push(rec);
        this.answer(rec, answers);
        if (rec.type === "agent_settled") settled = true;
        if (rec.type === "response" && rec.id === rid) {
          if (!rec.success) throw new Error(`get_state failed: ${pyText(rec.error ?? null)}`);
          state = rec.data || {};
        }
      }
      if (state.isStreaming) {
        // A settle that landed before the response ended that run already: ask again instead of waiting for another.
        while (!settled) {
          const rec = await this.next(deadline);
          out.push(rec);
          this.answer(rec, answers);
          settled = rec.type === "agent_settled";
        }
      } else if (state.isCompacting) {
        const until = Math.min(deadline, nowSecs() + 0.5);
        while (true) {
          let rec: Rec;
          try {
            rec = await this.next(until);
          } catch (err) {
            if (err instanceof TimeoutError) break;
            throw err;
          }
          out.push(rec);
          this.answer(rec, answers);
        }
      } else {
        return;
      }
    }
  }

  /**
   * Wait until the session is idle, send a prompt and collect records until `agent_settled` (or a handled disposition).
   * The prompt goes with `streamingBehavior: "followUp"`, so a wake that starts in the gap queues it instead of failing; an
   * `agent_settled` counts as the end only after the prompt's own response arrived.
   */
  async prompt(text: string, opts: { answers?: Answer[]; timeout?: number } = {}): Promise<Rec[]> {
    const answers = [...(opts.answers ?? [])];
    let deadline = nowSecs() + (opts.timeout ?? 60);
    const out: Rec[] = [];
    await this.waitIdle(answers, out, deadline);
    const rid = this.nextId();
    this.send({ id: rid, type: "prompt", message: text, streamingBehavior: "followUp" });
    let responded = false;
    let handled = false;
    while (true) {
      let rec: Rec;
      try {
        rec = await this.next(deadline);
      } catch (err) {
        if (err instanceof TimeoutError && handled) return out;
        throw err;
      }
      out.push(rec);
      this.answer(rec, answers);
      if (rec.type === "response" && rec.id === rid) {
        if (!rec.success) throw new Error(`prompt rejected: ${pyText(rec.error ?? null)}`);
        responded = true;
        if ((rec.data || {}).disposition === "handled") {
          // A command ran instead of a model turn: collect its notifications briefly.
          handled = true;
          deadline = Math.min(deadline, nowSecs() + 1.0);
        }
      }
      if (rec.type === "agent_settled" && responded && !handled) return out;
    }
  }

  /** Send a non-prompt command and resolve to its response data. */
  async request(record: Rec, timeout = 15.0): Promise<Rec> {
    const rid = this.nextId();
    this.send({ ...record, id: rid });
    const deadline = nowSecs() + timeout;
    while (true) {
      const rec = await this.next(deadline);
      if (rec.type === "response" && rec.id === rid) {
        if (!rec.success) throw new Error(`${record.type} failed: ${pyText(rec.error ?? null)}`);
        return rec.data || {};
      }
    }
  }

  async sessionId(timeout = 60.0): Promise<string> {
    // The first RPC after launch also waits for pi to boot, which is slow on a loaded Windows runner.
    return (await this.request({ type: "get_state" }, timeout)).sessionId;
  }

  /** Wait for a detached child's completion notice and the parent run it triggers to settle. Resolves to [notice text, records]. */
  async waitChildNotify(opts: { timeout?: number; answers?: Answer[] } = {}): Promise<[string, Rec[]]> {
    const answers = [...(opts.answers ?? [])];
    const deadline = nowSecs() + (opts.timeout ?? 90);
    const out: Rec[] = [];
    let notice: string | null = null;
    while (true) {
      const rec = await this.next(deadline);
      out.push(rec);
      this.answer(rec, answers);
      const msg = isObject(rec.message) ? rec.message : {};
      if (rec.type === "message_end" && msg.customType === "subagent-notify") {
        notice = typeof msg.content === "string" ? msg.content : pyJson(msg.content);
      }
      if (notice !== null && rec.type === "agent_settled") return [notice, out];
    }
  }

  /** Collect whatever arrives in the next `seconds` (answering dialogs). */
  async drain(seconds: number, answers: Answer[] = []): Promise<Rec[]> {
    const pending = [...answers];
    const deadline = nowSecs() + seconds;
    const out: Rec[] = [];
    while (true) {
      let rec: Rec;
      try {
        rec = await this.next(deadline);
      } catch (err) {
        if (err instanceof TimeoutError) return out;
        throw err;
      }
      out.push(rec);
      this.answer(rec, pending);
    }
  }

  private async waitExit(seconds: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), seconds * 1000);
    });
    const result = await Promise.race([this.exited.then(() => true), timedOut]);
    clearTimeout(timer);
    return result;
  }

  get closeDiagnostics(): string {
    const status = this.proc.exitCode ?? this.proc.signalCode ?? "no exit observed";
    return `Pi ${this.proc.pid ?? "not started"} terminated=${this.termination} exit=${status} ${this.closePhases.join(" ")} pipes=${this.pipesMs}ms`;
  }

  private async signalAndWait(signal: "SIGTERM" | "SIGKILL"): Promise<boolean> {
    const pid = this.proc.pid;
    if (pid !== undefined && this.spawnedPids) {
      // A native/synchronous child has no preload spawn record and can outlive a terminated Pi.
      const start = performance.now();
      let failure = "";
      try {
        recordDescendants(pid, this.spawnedPids);
      } catch (e) {
        failure = ` (failed: ${(e as NodeJS.ErrnoException).code ?? "process listing"})`;
      }
      this.closePhases.push(`snapshot=${elapsedMs(start)}ms${failure}`);
    }
    const start = performance.now();
    if (this.proc.kill(signal)) this.termination = signal;
    const exited = await this.waitExit(15);
    this.closePhases.push(`${signal}=${elapsedMs(start)}ms`);
    return exited;
  }

  /** Closes stdin, waits, then terminates, then kills; never throws. */
  async close(timeout = 45.0): Promise<void> {
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      const start = performance.now();
      try {
        this.proc.stdin?.end();
      } catch {
        // already closed
      }
      // Windows: Pi can exit slowly after EOF. Wait longer, then terminate, then kill.
      const exited = await this.waitExit(timeout);
      this.closePhases.push(`EOF=${elapsedMs(start)}ms`);
      if (!exited && !(await this.signalAndWait("SIGTERM"))) await this.signalAndWait("SIGKILL");
    }
    // The streams end at EOF; then release the pipes.
    const start = performance.now();
    await Promise.race([Promise.all([this.outEnded, this.errEnded]), sleep(5000)]);
    for (const s of [this.proc.stdin, this.proc.stdout, this.proc.stderr]) s?.destroy();
    this.pipesMs += elapsedMs(start);
  }
}

// ------------------------------------------------------------------ helpers

/** [toolName, isError, text] from tool_execution_end records. */
export function toolResults(records: Rec[], toolName?: string): [string, boolean, string][] {
  const out: [string, boolean, string][] = [];
  for (const r of records) {
    if (r.type !== "tool_execution_end") continue;
    if (toolName && r.toolName !== toolName) continue;
    const res = r.result || {};
    const text = (res.content || []).filter(isObject).map((c: Rec) => c.text ?? "").join("\n");
    out.push([r.toolName, Boolean(r.isError), text]);
  }
  return out;
}

export function notifications(records: Rec[]): string[] {
  return records.filter((r) => r.type === "extension_ui_request" && r.method === "notify").map((r) => r.message ?? "");
}

// Custom message types that wake or notify the foreman (foreman_wake covers wait, timer and pressure outcomes).
export const WAKE_TYPES = ["foreman_wake", "pi-foreman-pr"];
const WAKE_SUBS: [RegExp, string][] = [ // applied in order: one rule per kind of volatile value, not per wake event
  [/https?:\/\/\S+/g, "<url>"],
  [/\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?/g, "<ts>"],
  [/(?<![\w/.:-])(?:[A-Za-z]:[\\/]|\/)[^\s"'`,;)]+/g, "<path>"],
  [/\bw\d+\b/g, "<id>"],
  [/#\d+\b/g, "#<n>"],
  [/\b\d+(?:\.\d+)? ?(?:ms|s|min|m)\b/g, "<dur>"],
];

/** A wake or notification text with ids, timestamps, paths, urls, PR numbers and durations replaced by placeholders. */
export function normaliseWake(text: string): string {
  let out = text;
  for (const [rx, rep] of WAKE_SUBS) out = out.replace(rx, rep);
  return out;
}

/** [customType, normalised content] of every foreman wake message in an RPC transcript. */
export function wakeMessages(records: Rec[]): [string, string][] {
  const out: [string, string][] = [];
  for (const r of records) {
    const msg = isObject(r.message) ? r.message : {};
    if (r.type === "message_end" && WAKE_TYPES.includes(msg.customType)) {
      let c = msg.content;
      if (Array.isArray(c)) c = c.filter(isObject).map((p: Rec) => p.text ?? "").join("\n");
      out.push([msg.customType, normaliseWake(String(c || ""))]);
    }
  }
  return out;
}

const SHAPE_KEYS = ["event", "role", "toolFamily", "guard", "decision", "model", "tier", "exit"];

/** Golden-comparable view of trace records: volatile fields (ts, latency, tokens, cost) dropped. */
export function shape(records: Rec[], keys: string[] = SHAPE_KEYS): Rec[] {
  // readonly_state_diff: async run-end event, timing-dependent, covered by extensions/core-adapter/test/readonly-state-wiring*.test.ts
  return records.filter((r) => r.event !== "readonly_state_diff").map((r) => Object.fromEntries(keys.filter((k) => k in r).map((k) => [k, r[k]])));
}

export const PAD = "synthetic filler text for an over-threshold delegation. ".repeat(30); // > 1500 characters

/** Fixture script with {{PAD}} expanded (keeps the JSON files readable). */
export function loadFixture(name: string): Rec {
  const raw = fs.readFileSync(path.join(HERE, "fixtures", `${name}.json`), "utf8");
  return JSON.parse(raw.replaceAll("{{PAD}}", PAD.trim()));
}

/** The adapter's session marker (fable-orch-model-<sid>.json) as an object, or null. */
export function marker(rig: Rig, sessionId: string): Rec | null {
  const sid = sessionId.replace(/[^A-Za-z0-9_-]/g, "");
  const f = path.join(rig.stateDir, `fable-orch-model-${sid}.json`);
  return fs.statSync(f, { throwIfNoEntry: false })?.isFile() ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
}

/** Records of the first trace whose session_start has this role (and model prefix). */
export function traceOf(traces: Record<string, Rec[]>, role: string, model?: string): Rec[] | null {
  for (const recs of Object.values(traces)) {
    const head = recs[0] ?? {};
    if (head.event === "session_start" && head.role === role && (model === undefined || String(head.model ?? "").startsWith(model))) return recs;
  }
  return null;
}

export function loadGolden(name: string): Rec {
  return JSON.parse(fs.readFileSync(path.join(HERE, "golden", `${name}.json`), "utf8"));
}

/** Poll `pred()` until it returns a truthy value, and resolve to that value. On timeout throw an AssertionError with the last value
 * `pred` returned (`describe(last)` when given), so a slow CI run fails with the state it saw. */
export async function waitUntil<T>(
  pred: () => T,
  opts: { timeout?: number; describe?: (last: T) => unknown; interval?: number } = {},
): Promise<NonNullable<T>> {
  const timeout = opts.timeout ?? 60;
  const interval = opts.interval ?? 0.25;
  const deadline = nowSecs() + timeout;
  while (true) {
    const last = pred();
    if (last) return last as NonNullable<T>;
    if (nowSecs() > deadline) {
      const shown = opts.describe ? opts.describe(last) : pyRepr(last);
      throw new assert.AssertionError({ message: `condition not met within ${timeout.toFixed(0)}s; last state: ${String(shown).slice(0, 2000)}` });
    }
    await sleep(interval * 1000);
  }
}
