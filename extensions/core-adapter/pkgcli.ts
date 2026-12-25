// The package part of `foreman update-check` (scripts/foreman_pkg_updates.mjs). Exit 0: the result was printed; 1: the config or Pi's package list could
// not be read, or the hand-over was refused; 2: a usage error. Every text is printed only: the state file never holds an error text.
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadMergedConfig, pythonPathHint, type MergedConfig } from "./config.ts";
import { homeFor, piAgentDir, type Env } from "./env.ts";
import { commitsText, releasesText, type SourceResult } from "./forksource.ts";
import { bundledNames, runCheck, type CheckInput } from "./pkgcheck.ts";
import { handOver, startLine } from "./pkghandover.ts";
import { attemptedToday, currentUpdates, interruptedText, isOffline, offerText, readUpdateState, updatePackages } from "./pkgupdates.ts";
import type { CurrentUpdates, InterruptedRun, RowStatus, SkipReason, UpdateState } from "./pkgupdates.ts";
import { resolvePython } from "./python.ts";
import { defaultSpawner, type Spawner } from "./spawn.ts";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const USAGE = "usage: foreman update-check --packages [--now] [--json] [--hand-over <name>]";

const REASONS: Record<SkipReason, string> = {
  "local-path": "not checked: installed from a local path",
  "unsupported-url": "not checked: its address is not https, ssh or git@, or it holds a credential",
  "custom-ssh": "not checked: a custom ssh command is set (GIT_SSH_COMMAND or core.sshCommand)",
  "package-manager": "not checked: Pi's npmCommand setting does not run npm",
  "duplicate": "not checked: your packages list has more than one entry for it",
  "pinned-commit": "not checked: pinned to a commit, or to a ref that is no version and no branch",
  "no-manifest": "not checked: not installed, or its package.json names another package or no version",
  "failed": "the last check failed",
};

export interface CliDeps {
  env: Env;
  out: (text: string) => void;
  err: (text: string) => void;
  loadConfig: (agentDir: string) => Promise<Pick<MergedConfig, "config" | "errors" | "safetyFallback">>;
  /** Replaces parts of the check (tests). */
  check?: Partial<CheckInput>;
}

export function realDeps(env: Env = process.env): CliDeps {
  return {
    env,
    out: (text) => void process.stdout.write(`${text}\n`),
    err: (text) => void process.stderr.write(`${text}\n`),
    // no provider and no project: only the user's own layers may name packages
    loadConfig: async (agentDir) => {
      // not where the command was started: Windows searches a bare `python` there first
      const spawner: Spawner = (command, args, options) => defaultSpawner(command, args, { cwd: agentDir, ...options });
      const python = await resolvePython({ configPath: pythonPathHint(PKG_ROOT, agentDir), envPath: env.PI_FOREMAN_PYTHON, platform: process.platform, spawner });
      return loadMergedConfig({ python: python.ok ? python.info.executable : null, pkgRoot: PKG_ROOT, agentDir, projectDir: agentDir, trusted: false, spawner });
    },
  };
}

interface Args {
  daily: boolean;
  now: boolean;
  json: boolean;
  piRoot: string;
  handOver?: string;
}
function argsOf(argv: string[]): Args | null {
  try {
    const { values: v } = parseArgs({ args: argv, options: { daily: { type: "boolean" }, packages: { type: "boolean" }, now: { type: "boolean" }, json: { type: "boolean" }, "pi-root": { type: "string" }, "hand-over": { type: "string" } } });
    const name = v["hand-over"];
    if (!!v.daily === !!v.packages || (v.daily && (v.now || v.json)) || (name !== undefined && (v.daily || v.now))) return null;
    return { daily: !!v.daily, now: !!v.now, json: !!v.json, piRoot: v["pi-root"] ? path.resolve(v["pi-root"]) : "", ...(name !== undefined && { handOver: name }) };
  } catch {
    return null;
  }
}

export interface PackageLine {
  name: string;
  /** `RowStatus`, or `unchecked` without a stored row. */
  status: RowStatus | "unchecked";
  reason?: SkipReason;
  /** Pinned to a commit of a GitHub fork: what the fork's source has that this commit lacks. */
  source?: SourceResult;
  text: string;
}
const minute = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

function sourceText(s: SourceResult): string {
  // the first question failed: nobody knows whether it is a fork
  if (!s.repo) return `${REASONS["pinned-commit"]}; source not checked (${s.error})`;
  return `pinned to commit ${s.commit!.slice(0, 8)} of the fork ${s.fork}; source ${s.repo}${s.error ? ` not checked (${s.error})` : `: ${commitsText(s)}, ${releasesText(s)}`}`;
}

function packageLine(name: string, state: UpdateState, current: CurrentUpdates, bundled: ReadonlySet<string>): PackageLine {
  const status = current.status.get(name);
  const { reason, source } = state.skipped.find((s) => s.name === name) ?? {};
  if (!status) {
    const none = bundled.has(name) ? "part of pi-foreman, updated with it" : "no result: not one of your Pi packages, or not checked yet";
    return { name, status: "unchecked", ...(reason && { reason }), ...(source && { source }), text: `${name}: ${source ? sourceText(source) : reason ? REASONS[reason] : none}` };
  }
  const offer = current.updates.find((r) => r.name === name);
  const text = offer ? offerText(offer) : `${name}: ${status === "current" ? "nothing newer" : "the last result no longer fits, check again"}`;
  // a failed check keeps the row of the last answer
  const row = reason === "failed" ? state.packages.find((r) => r.name === name) : undefined;
  return { name, status, ...(reason && { reason }), text: row ? `${text}; ${REASONS.failed}, this is from ${minute(row.checkedAt)}` : text };
}

export interface PackageReport {
  /** When the last check started, or null. */
  attemptedAt: number | null;
  packages: PackageLine[];
  interrupted: Pick<InterruptedRun, "name" | "undoLine">[];
  /** An update run is interrupted or running: no other one may start. */
  updatesBlocked: boolean;
  /** Why no check ran or no package is listed. */
  note?: string;
}
function reportText(r: PackageReport): string {
  return [
    ...r.interrupted.map(interruptedText),
    ...r.packages.map((p) => p.text),
    ...(r.note ? [r.note] : []),
    ...(r.attemptedAt === null ? [] : [`Last check: ${minute(r.attemptedAt)}. --now checks again.`]),
  ].join("\n");
}

/** Runs the check asked for; the note says why there was none. */
async function check(input: CheckInput, env: Env): Promise<{ note?: string; failed?: true }> {
  if (!input.names.length) return {};
  if (isOffline(env)) return { note: "No check: offline mode is on (PI_OFFLINE)." };
  try {
    return (await runCheck(input, false)) === "busy" ? { note: "No check: another one is running." } : {};
  } catch (e) {
    return { note: `No check: Pi's package list could not be read (${(e as Error).message.split("\n")[0]}).`, failed: true };
  }
}

/** `--hand-over`: prints the start (`--json`: `{cwd, argv, env}`, or `{error}` when refused) or the command for a shell. */
async function printHandOver(name: string, json: boolean, agentDir: string, piRoot: string, d: CliDeps): Promise<number> {
  const platform = d.check?.platform ?? process.platform;
  const done = await handOver(name, {
    agentDir, piRoot, merged: await d.loadConfig(agentDir), env: d.env, platform,
    pkgRoot: d.check?.pkgRoot ?? PKG_ROOT, spawner: d.check?.spawner ?? defaultSpawner, now: (d.check?.now ?? Date.now)(),
  });
  if ("refused" in done) {
    if (json) d.out(JSON.stringify({ error: done.refused }));
    else d.err(done.refused);
    return 1;
  }
  d.out(json ? JSON.stringify(done.start) : (startLine(done.start, platform) ?? `This folder name cannot be written into a command. Start Pi by hand in the folder of ${done.brief} and tell it to read the brief.`));
  return 0;
}

export async function main(argv: string[], d: CliDeps = realDeps()): Promise<number> {
  const args = argsOf(argv);
  if (!args) {
    d.err(USAGE);
    return 2;
  }
  const agentDir = path.resolve(piAgentDir(d.env, homeFor(d.env)));
  const stored = readUpdateState(agentDir);
  const piRoot = args.piRoot || stored?.piRoot || "";
  const inputOf = (names: string[]): CheckInput => ({ agentDir, pkgRoot: PKG_ROOT, piRoot, names, env: d.env, ...d.check });

  if (args.handOver !== undefined) return printHandOver(args.handOver, args.json, agentDir, piRoot, d);
  if (args.daily) {
    if (isOffline(d.env) || !piRoot || attemptedToday(stored, (d.check?.now ?? Date.now)())) return 0;
    try {
      const names = updatePackages(await d.loadConfig(agentDir));
      if (names.length) await runCheck(inputOf(names), true);
    } catch {
      // a background check never reports; its attempt is stored, so the next one is a day away
    }
    return 0;
  }

  const print = (r: PackageReport): void => d.out(args.json ? JSON.stringify(r) : reportText(r));
  if (!piRoot) {
    print({ attemptedAt: null, packages: [], interrupted: [], updatesBlocked: false, note: "Run /foreman update-check once inside Pi: this command does not know yet where Pi is." });
    return 0;
  }
  const config = await d.loadConfig(agentDir);
  const broken = config.safetyFallback || config.errors.length > 0;
  const names = updatePackages(config);
  const input = inputOf(names);
  const done = args.now ? await check(input, d.env) : {};
  const state = readUpdateState(agentDir);
  const current = await currentUpdates(agentDir, names, { now: d.check?.now?.() }, state);
  const bundled = bundledNames(input.pkgRoot);
  let note = done.note ?? (state ? undefined : "No check yet. --now runs one.");
  if (broken) note = "No package is checked: the config has an error (foreman config validate).";
  else if (!names.length) note = "No package is checked: updates.packages is empty.";
  print({
    attemptedAt: state?.attemptedAt ?? null,
    packages: state ? names.map((n) => packageLine(n, state, current, bundled)) : [],
    interrupted: current.interrupted.map(({ name, undoLine }) => ({ name, undoLine })),
    updatesBlocked: current.running || current.interrupted.length > 0,
    ...(note && { note }),
  });
  return broken || done.failed ? 1 : 0;
}
