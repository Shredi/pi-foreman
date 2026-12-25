// The package update check: finds the user's packages through Pi, asks each one's own source (npm or git) for something newer and writes the
// state file pkgupdates.ts reads. Runs only in `scripts/foreman_pkg_updates.mjs`, a process of its own: Pi's package lookup may block on npm.
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { askSource, githubGet, NOT_FORK, NOT_GITHUB, sourceBudget, type Budget, type SourceResult } from "./forksource.ts";
import { programLaunch, whichProgram } from "./npmlaunch.ts";
import { importPi } from "./piroot.ts";
import { gitRefOf, isCommit, isFeedUrl, isGitSource, isPlainSource, isRefName, isTagName, npmSpecOf, quietEnv } from "./pkgfeed.ts";
import { attemptedToday, installedManifest, readJsonObject, readUpdateState, updatesCwd, updatesStateFile, updatesStateLock } from "./pkgupdates.ts";
import type { Pin, SkippedPackage, SkipReason, UpdateRow, UpdateState } from "./pkgupdates.ts";
import { highest, isOffer, parseSemver, tagVersion } from "./pkgversion.ts";
import { defaultSpawner, type Spawner } from "./spawn.ts";
import { withFileLock, writeAtomic } from "./statefile.ts";

/** Limit of each git or npm call. */
export const CALL_TIMEOUT_MS = 20_000;

export interface PackageEntry {
  source: string;
  installedPath?: string;
}
export interface PiPackages {
  /** The user's `packages` entries; project entries are left out. */
  entries: PackageEntry[];
  /** Pi's `npmCommand` setting, or `["npm"]`. */
  npmCommand: string[];
}

/**
 * The configured packages as Pi resolves them, read from a neutral directory and without project trust, so no project's settings count. This process
 * moves into that directory (`agentDir` must be absolute): on Windows a program is searched in the current directory first, by Pi's lookup and by ours.
 */
export async function piPackages(piRoot: string, agentDir: string): Promise<PiPackages> {
  const pi = await importPi([piRoot]);
  if (!pi) throw new Error(`no Pi package in ${piRoot}`);
  const cwd = updatesCwd(agentDir);
  process.chdir(cwd);
  const settingsManager = pi.SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  const entries = new pi.DefaultPackageManager({ cwd, agentDir, settingsManager }).listConfiguredPackages().filter((p) => p.scope === "user");
  const npmCommand = settingsManager.getNpmCommand();
  return { entries: entries.map(({ source, installedPath }) => ({ source, installedPath })), npmCommand: npmCommand?.length ? npmCommand : ["npm"] };
}

/** The names pi-foreman ships itself (`packages.lock.json`): never checked, also when the user has an entry of their own for one. */
export function bundledNames(pkgRoot: string): Set<string> {
  const packages = readJsonObject(path.join(pkgRoot, "packages.lock.json"))?.packages;
  return new Set((Array.isArray(packages) ? packages : []).map((p: { name?: unknown } | null) => p?.name).filter((n) => typeof n === "string"));
}

export interface CheckInput {
  agentDir: string;
  pkgRoot: string;
  piRoot: string;
  /** `updatePackages` of the merged config. */
  names: readonly string[];
  env: Record<string, string | undefined>;
  spawner?: Spawner;
  /** Asks GitHub about the source of a fork. */
  fetch?: typeof fetch;
  packages?: typeof piPackages;
  now?: () => number;
  platform?: string;
}

interface Target {
  name: string;
  source: string;
  installedPath: string;
  installed: string;
}
type Found = Pick<UpdateRow, "pin" | "feed"> & Partial<Pick<UpdateRow, "latest" | "tag" | "branch" | "headCommit" | "localHead">>;

/** The name an entry without a readable manifest most likely has, so its skip reason can be shown. */
const guessedName = (source: string): string | undefined => npmSpecOf(source)?.name ?? /([^/:]+?)(?:\.git)?(?:[@#][^/]*)?\/?$/.exec(source)?.[1];

/** The entries to ask for `names`, and why the other named ones cannot be checked. */
export function selectPackages(entries: readonly PackageEntry[], names: readonly string[], bundled: ReadonlySet<string>): { targets: Target[]; skipped: SkippedPackage[] } {
  const found = entries.map((e) => {
    const manifest = e.installedPath ? installedManifest(e.installedPath) : null;
    return { ...e, manifest, name: manifest?.name ?? guessedName(e.source) };
  });
  const targets: Target[] = [];
  const skipped: SkippedPackage[] = [];
  for (const name of names) {
    if (bundled.has(name)) continue;
    const own = found.filter((f) => f.name === name);
    const [first] = own;
    if (!first) continue;
    const { source, installedPath, manifest } = first;
    const skip = (reason: SkipReason) => skipped.push({ name, reason });
    if (own.length > 1) skip("duplicate");
    else if (!source.startsWith("npm:") && !isGitSource(source)) skip("local-path");
    else if (!isPlainSource(source)) skip("unsupported-url");
    else if (!installedPath || !manifest) skip("no-manifest");
    else targets.push({ name, source, installedPath, installed: manifest.version });
  }
  return { targets, skipped };
}

/** True when `npmCommand` runs npm, itself or through a wrapper (`mise exec -- npm`); pnpm and bun answer other commands. Windows ignores the case of a name. */
export function runsNpm(command: readonly string[], platform: string = process.platform): boolean {
  const sep = command.lastIndexOf("--");
  const words = sep > 0 && command[sep + 1] ? [command[sep + 1]!] : command;
  const nameOf = (w: string): string => (platform === "win32" ? path.win32.basename(w).toLowerCase() : path.basename(w));
  const managers = words.map((w) => nameOf(w).replace(/\.(cmd|exe)$/i, "")).filter((w) => ["npm", "pnpm", "bun"].includes(w));
  return managers.length > 0 && managers.every((m) => m === "npm");
}

const isExecutable = (file: string): boolean => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/** Asks one package's source. Every thrown error means "no answer" and becomes the reason `failed`; its text is dropped. */
class Asker {
  private readonly input: CheckInput;
  private readonly npmCommand: readonly string[];
  private readonly env: Record<string, string>;
  private readonly spawner: Spawner;
  private readonly platform: string;
  constructor(input: CheckInput, npmCommand: readonly string[]) {
    this.input = input;
    this.npmCommand = npmCommand;
    this.env = quietEnv(input.env);
    this.spawner = input.spawner ?? defaultSpawner;
    this.platform = input.platform ?? process.platform;
  }

  private async call(command: string, args: string[], extra: { windowsVerbatimArguments?: true } = {}): Promise<{ code: number | null; stdout: string }> {
    const r = await this.spawner(command, args, { ...extra, env: this.env, cwd: updatesCwd(this.input.agentDir), timeoutMs: CALL_TIMEOUT_MS });
    if (r.error || r.timedOut) throw new Error("no answer");
    return r;
  }

  private async npmView(spec: string, field: "version" | "versions"): Promise<unknown> {
    const [program = "npm", ...before] = this.npmCommand;
    // a bare name on Windows is a .cmd file, which starts only through cmd.exe
    const file = this.platform === "win32" && !/[\\/]/.test(program) ? whichProgram(program, { env: this.env, fs: { isExecutable } }, this.platform) : program;
    if (!file) throw new Error("no npm");
    // the prefix Pi installs into: an .npmrc there counts for the check too
    const args = [...before, "view", spec, field, "--json", "--prefix", path.join(this.input.agentDir, "npm")];
    const { command, args: argv, ...extra } = programLaunch(file, args, this.env, this.platform);
    const r = await this.call(command, argv, extra);
    if (r.code !== 0) throw new Error("npm view failed");
    return JSON.parse(r.stdout) as unknown;
  }

  private async npm(t: Target): Promise<Found | SkipReason> {
    if (!runsNpm(this.npmCommand, this.platform)) return "package-manager";
    const { name, spec } = npmSpecOf(t.source)!;
    // an alias folder or a renamed manifest: the feed would answer for another package
    if (name !== t.name) return "no-manifest";
    const pin: Pin = !spec ? "none" : parseSemver(spec.replace(/^[v=\s]+/, "")) ? "npm-exact" : "npm-other";
    const answer = pin === "npm-exact" ? await this.npmView(name, "versions") : await this.npmView(`${name}@${spec || "latest"}`, "version");
    const versions: unknown[] = Array.isArray(answer) ? answer : [answer];
    // a range or dist tag: the version Pi would install, offered or not; an exact pin: the newest one that may be offered
    const candidate = highest(pin === "npm-exact" ? versions.filter((v) => isOffer(v as string, t.installed)) : versions);
    if (candidate === null && pin !== "npm-exact") throw new Error("no version in the answer");
    return { pin, feed: `npm:${name}`, latest: candidate !== null && isOffer(candidate, t.installed) ? candidate : "" };
  }

  /** The output of a local git command in the clone, "" when it reports nothing. */
  private async clone(t: Target, ...args: string[]): Promise<string> {
    const r = await this.call("git", ["-C", t.installedPath, ...args]);
    return r.code === 0 ? r.stdout.trim() : "";
  }

  /** The refs the server lists, by full name; a line without its line break is a cut-off answer and does not count. */
  private async remote(options: string[], url: string, ...refs: string[]): Promise<Map<string, string>> {
    const r = await this.call("git", ["ls-remote", ...options, "--", url, ...refs]);
    if (r.code !== 0) throw new Error("git ls-remote failed");
    return new Map(r.stdout.split("\n").slice(0, -1).map((l) => l.replace(/\r$/, "").split("\t")).filter((p) => p.length === 2).map(([commit, ref]) => [ref!, commit!]));
  }

  private async git(t: Target): Promise<Found | SkipReason> {
    const url = await this.clone(t, "config", "--get", "remote.origin.url");
    if (!isFeedUrl(url)) return "unsupported-url";
    const own = Object.entries(this.input.env).some(([k, v]) => k.toUpperCase() === "GIT_SSH_COMMAND" && v);
    if (own || (await this.clone(t, "config", "--get", "core.sshCommand"))) return "custom-ssh";
    const ref: string | null = gitRefOf(t.source);
    if (ref === null) {
      // on no branch (checked out by a pin that is gone): the server's default branch, as Pi's own update does
      const head = (await this.clone(t, "symbolic-ref", "-q", "HEAD")) || (await this.clone(t, "symbolic-ref", "-q", "refs/remotes/origin/HEAD"));
      return this.branch(t, url, "none", head.replace(/^refs\/(?:heads|remotes\/origin)\//, ""));
    }
    if (/^[0-9a-f]{40}$/.test(ref) || !isRefName(ref)) return "pinned-commit";
    const refs = await this.remote([], url, `refs/tags/${ref}`, `refs/heads/${ref}`);
    if (refs.has(`refs/tags/${ref}`)) return tagVersion(ref) ? this.tag(t, url) : "pinned-commit";
    return refs.has(`refs/heads/${ref}`) ? this.branch(t, url, "git-branch", ref) : "pinned-commit";
  }

  private async tag(t: Target, url: string): Promise<Found> {
    const tags = new Map<string, string>();
    for (const ref of (await this.remote(["--tags", "--refs"], url)).keys()) {
      const tag = ref.replace(/^refs\/tags\//, "");
      const version = isTagName(tag) ? tagVersion(tag) : null;
      if (version && isOffer(version, t.installed)) tags.set(version, tag);
    }
    const latest = highest([...tags.keys()]) ?? "";
    return { pin: "git-ref", feed: url, latest, tag: tags.get(latest) ?? "" };
  }

  private async branch(t: Target, url: string, pin: Pin, branch: string): Promise<Found> {
    const localHead = await this.clone(t, "rev-parse", "HEAD");
    if (!isRefName(branch) || !isCommit(localHead)) throw new Error("no branch");
    const headCommit = (await this.remote([], url, `refs/heads/${branch}`)).get(`refs/heads/${branch}`);
    if (!isCommit(headCommit)) throw new Error("no such branch");
    return { pin, feed: url, branch, headCommit, localHead };
  }

  /** For a clone on a commit of a GitHub fork: what the fork's source has that this commit lacks. Undefined for any other clone. */
  async source(t: Target, budget: Budget): Promise<SourceResult | undefined> {
    try {
      const [url, head] = [await this.clone(t, "config", "--get", "remote.origin.url"), await this.clone(t, "rev-parse", "HEAD")];
      if (!isCommit(head)) return undefined;
      const source = await askSource(url, head, githubGet(this.input.fetch ?? fetch), budget);
      return source.error === NOT_GITHUB || source.error === NOT_FORK ? undefined : source;
    } catch {
      return undefined;
    }
  }

  async ask(t: Target): Promise<UpdateRow | SkipReason> {
    try {
      const npm = t.source.startsWith("npm:");
      const found = await (npm ? this.npm(t) : this.git(t));
      if (typeof found === "string") return found;
      if (found.branch === undefined && !t.installed) return "no-manifest"; // nothing to compare a version with
      return { ...t, latest: "", tag: "", ...found, checkedAt: (this.input.now ?? Date.now)() };
    } catch {
      return "failed";
    }
  }
}

/** `checked`: written. `fresh`: checked less than a day ago. `busy`: another process holds the state file. `superseded`: a later run owns it now. */
export type CheckOutcome = "checked" | "fresh" | "busy" | "superseded";

/** One check. `daily` runs at most once a day; the attempt is written before any network call, so a failed or killed run is not repeated the same day. */
export async function runCheck(input: CheckInput, daily: boolean): Promise<CheckOutcome> {
  const { agentDir } = input;
  const now = input.now ?? Date.now;
  const runId = randomBytes(8).toString("hex");
  fs.mkdirSync(updatesCwd(agentDir), { recursive: true });
  const locked = <T>(fn: () => T): T | "busy" => {
    try {
      return withFileLock(updatesStateLock(agentDir), fn);
    } catch {
      return "busy";
    }
  };
  const write = (state: UpdateState): void => writeAtomic(updatesStateFile(agentDir), state);
  const claim = locked(() => {
    const state = readUpdateState(agentDir);
    if (daily && attemptedToday(state, now())) return "fresh";
    write({ packages: [], skipped: [], ...state, attemptedAt: now(), runId, piRoot: input.piRoot });
    return "claimed";
  });
  if (claim !== "claimed") return claim;

  const { entries, npmCommand } = await (input.packages ?? piPackages)(input.piRoot, agentDir);
  const { targets, skipped } = selectPackages(entries, input.names, bundledNames(input.pkgRoot));
  const asker = new Asker(input, npmCommand);
  const answers = await Promise.all(targets.map(async (t) => ({ t, answer: await asker.ask(t) })));
  // one after the other: they share one time budget
  const budget = sourceBudget();
  const sources = new Map<string, SourceResult>();
  for (const { t, answer } of answers) {
    const source = answer === "pinned-commit" ? await asker.source(t, budget) : undefined;
    if (source) sources.set(t.name, source);
  }
  return locked(() => {
    const state = readUpdateState(agentDir);
    if (state?.runId !== runId) return "superseded";
    const packages = answers.flatMap(({ t, answer }) => {
      if (typeof answer !== "string") return [answer];
      return answer === "failed" ? state.packages.filter((r) => r.name === t.name && r.source === t.source) : [];
    });
    const refused = answers.flatMap(({ t, answer }): SkippedPackage[] => {
      const source = sources.get(t.name);
      return typeof answer === "string" ? [{ name: t.name, reason: answer, ...(source && { source }) }] : [];
    });
    write({ ...state, packages, skipped: [...skipped, ...refused] });
    return "checked";
  });
}
