// The stored result of the package update check and the one reader every surface uses (`currentUpdates`): the files under
// `<agentDir>/pi-foreman/`, the row rule and the interrupted update runs. Reads only; the check itself is pkgcheck.ts. No Pi import.
import * as fs from "node:fs";
import * as path from "node:path";
import { packageSlug } from "../../scripts/foreman_release_steps.mjs";
import { get, type MergedConfig } from "./config.ts";
import { readSource, type SourceResult } from "./forksource.ts";
import { pidAlive } from "./paneresume-core.ts";
import { isCommit, isFeedUrl, isPackageName, isPlainSource, isRefName, isTagName, quietEnv } from "./pkgfeed.ts";
import { compareSemver, parseSemver } from "./pkgversion.ts";
import { defaultSpawner, type Spawner } from "./spawn.ts";
import { tokenPid } from "./statefile.ts";

/** Largest state or manifest file that is read. */
export const READ_CAP = 256 * 1024;
export const DAY_MS = 24 * 60 * 60 * 1000;
/** A row whose feed last answered longer ago is not shown. */
export const ROW_MAX_AGE_MS = 14 * DAY_MS;

export const updatesStateFile = (agentDir: string): string => path.join(agentDir, "pi-foreman", "state", "updates-state.json");
export const updatesStateLock = (agentDir: string): string => `${updatesStateFile(agentDir)}.lock`;
/** The neutral working directory of the check: no project settings, no planted program. */
export const updatesCwd = (agentDir: string): string => path.join(agentDir, "pi-foreman", "state", "updates-cwd");
/** Where the readers of the result run git: like `updatesCwd` no project's folder, and it exists whenever there is a row, so a reader makes none. */
export const updatesReadCwd = (agentDir: string): string => path.dirname(updatesStateFile(agentDir));

// Update runs (written by the hand-over and the update script): <agentDir>/pi-foreman/updates/<slug>-<stamp>/run/{phase,old.json,update-<slug>.sh}
export const updatesDir = (agentDir: string): string => path.join(agentDir, "pi-foreman", "updates");
/** Held for a whole update or undo; its text starts with the script's pid and start time: `<pid>-<milliseconds>`. */
export const updateLock = (agentDir: string): string => path.join(updatesDir(agentDir), ".lock");
export const RUN_DIR = "run";
export const RUN_PHASE_FILE = "phase";
/** What was installed before the run: `{name, version, commit, source}`. */
export const RUN_OLD_FILE = "old.json";
export const RUN_PHASES = ["started", "installed", "verified", "settings", "setup", "done", "undoing", "undone"] as const;
export type RunPhase = (typeof RUN_PHASES)[number];
/** The phases that end a run; every other one means it stopped halfway, unless its script still holds the update lock. */
export const RUN_ENDED: readonly string[] = ["done", "undone"] satisfies RunPhase[];

/** A package name as a file name. It starts with `-` for a scoped name: use it in an absolute path or after a prefix. */
export const updateSlug: (name: string) => string = packageSlug;
/** The folder name of one update run; the stamp (UTC, `20260131T120000Z`) holds no `-`, so the slug can be read back. */
export const updateDirName = (name: string, at: Date): string => `${updateSlug(name)}-${at.toISOString().replace(/[-:]|\.\d+/g, "")}`;
export const undoScriptName = (slug: string): string => `update-${slug}.sh`;
/** The command that undoes the run in `runDir`, for a shell the owner opens. */
export function undoLine(runDir: string, slug: string, platform: string = process.platform): string {
  const file = path.join(runDir, undoScriptName(slug));
  const text = platform === "win32" ? file.replaceAll("\\", "/") : file;
  return `sh ${/["$`\\!]/.test(text) ? `'${text.replaceAll("'", "'\\''")}'` : `"${text}"`} undo`;
}

/** How the install entry names its version (docs/install.md): decides which command asks the feed and what an update may change. */
export const PINS = ["none", "git-ref", "git-branch", "npm-exact", "npm-other"] as const;
export type Pin = (typeof PINS)[number];
/** Why a package was not checked; `failed` is a transient error of the last run. */
export const SKIP_REASONS = ["local-path", "unsupported-url", "custom-ssh", "package-manager", "duplicate", "pinned-commit", "no-manifest", "failed"] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

/** One checked package. Written for every package whose feed answered, also when nothing newer exists (then `latest` is "" or `headCommit` equals `localHead`). */
export interface UpdateRow {
  name: string;
  /** The exact string of the user's `packages` entry. */
  source: string;
  installedPath: string;
  /** The installed manifest's version; "" only for a followed git branch whose manifest names none. */
  installed: string;
  /** The version offered over `installed`, or "". Always "" for a followed branch. */
  latest: string;
  /** `git-ref`: the exact tag of `latest`; else "". */
  tag: string;
  /** A followed git branch (`git-branch`, or an unpinned git entry): its name, the feed's head and the installed head the check saw. */
  branch?: string;
  headCommit?: string;
  localHead?: string;
  pin: Pin;
  /** `npm:<name>` or the clone's `remote.origin.url`. */
  feed: string;
  /** When this package's feed last answered (epoch milliseconds). */
  checkedAt: number;
}
export interface SkippedPackage {
  name: string;
  reason: SkipReason;
  /** `pinned-commit` in a clone of a GitHub fork: what the fork's source has that `source.commit` lacks. */
  source?: SourceResult;
}
export interface UpdateState {
  /** When the last check started (epoch milliseconds); the daily gate. */
  attemptedAt: number;
  /** The run that owns the file: a run writes its result only while this is its own id. */
  runId: string;
  /** The Pi package folder of the last run, for a check started outside Pi. */
  piRoot: string;
  packages: UpdateRow[];
  skipped: SkippedPackage[];
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

/** A JSON object from a file of at most `READ_CAP` bytes, or null. */
export function readJsonObject(file: string, cap = READ_CAP): Json | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > cap) return null;
    const doc: unknown = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    return isObject(doc) ? doc : null;
  } catch {
    return null;
  }
}

function rowOf(v: unknown): UpdateRow | null {
  if (!isObject(v)) return null;
  const { name, source, installedPath, installed, latest, tag, branch, headCommit, localHead, pin, feed, checkedAt } = v;
  const version = (x: unknown): x is string => x === "" || parseSemver(x) !== null;
  if (!isPackageName(name) || !isPlainSource(source) || typeof installedPath !== "string" || !path.isAbsolute(installedPath) || !version(installed) || !version(latest)) return null;
  if ((tag !== "" && !isTagName(tag)) || !PINS.includes(pin as Pin) || (feed !== `npm:${name}` && !isFeedUrl(feed)) || !Number.isFinite(checkedAt)) return null;
  const row: UpdateRow = { name, source, installedPath, installed, latest, tag: tag as string, pin: pin as Pin, feed: feed as string, checkedAt: checkedAt as number };
  if (branch === undefined) return installed === "" ? null : row;
  return isRefName(branch) && isCommit(headCommit) && isCommit(localHead) ? { ...row, branch, headCommit, localHead } : null;
}

/** The state file with every field checked again; rows and entries that fail are left out. Null without a usable file. */
export function readUpdateState(agentDir: string): UpdateState | null {
  const doc = readJsonObject(updatesStateFile(agentDir));
  if (!doc) return null;
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  return {
    attemptedAt: typeof doc.attemptedAt === "number" && Number.isFinite(doc.attemptedAt) ? doc.attemptedAt : 0,
    runId: typeof doc.runId === "string" ? doc.runId : "",
    piRoot: typeof doc.piRoot === "string" && path.isAbsolute(doc.piRoot) ? doc.piRoot : "",
    packages: list(doc.packages).map(rowOf).filter((r) => r !== null),
    skipped: list(doc.skipped).filter((s): s is Json & SkippedPackage => isObject(s) && isPackageName(s.name) && SKIP_REASONS.includes(s.reason as SkipReason)).map((s) => {
      const source = s.reason === "pinned-commit" ? readSource(s.source) : null;
      return { name: s.name, reason: s.reason, ...(source && { source }) };
    }),
  };
}

/** The packages to check: `updates.packages`, or none when the config has an error, so a broken file cannot bring the default back. */
export function updatePackages(merged: Pick<MergedConfig, "config" | "errors" | "safetyFallback">): string[] {
  if (merged.safetyFallback || merged.errors.length) return [];
  const names = get(merged.config, "updates.packages");
  return Array.isArray(names) ? [...new Set(names.filter(isPackageName))] : [];
}

/** Pi's own rule for PI_OFFLINE (its package manager does not export it). */
export function isOffline(env: Record<string, string | undefined>): boolean {
  return ["1", "true", "yes"].includes((env.PI_OFFLINE ?? "").toLowerCase());
}

/** True while the last attempt is younger than a day; a time in the future (a changed clock) does not count. */
export const attemptedToday = (state: UpdateState | null, now: number): boolean => !!state && now >= state.attemptedAt && now - state.attemptedAt < DAY_MS;

/** The installed manifest's name and version, or null when there is no readable manifest with a package name. */
export function installedManifest(dir: string): { name: string; version: string } | null {
  const doc = readJsonObject(path.join(dir, "package.json"));
  return doc && isPackageName(doc.name) ? { name: doc.name, version: parseSemver(doc.version) ? (doc.version as string) : "" } : null;
}

/** The `source` strings of the user's `packages` list in `<agentDir>/settings.json`. */
function userSources(agentDir: string): Set<string> {
  const packages = readJsonObject(path.join(agentDir, "settings.json"), Infinity)?.packages;
  return new Set((Array.isArray(packages) ? packages : []).map((p: unknown) => (isObject(p) ? p.source : p)).filter((s) => typeof s === "string"));
}

/** `update`: shown. `current`: nothing newer at the last check. `outdated`: the result no longer fits the installed package, or is too old. */
export type RowStatus = "update" | "current" | "outdated";
export interface ReaderDeps {
  now?: number;
  /** The commit checked out in a clone, or null. */
  headOf?: (dir: string) => Promise<string | null>;
  alive?: (pid: number) => boolean;
  platform?: string;
}

/** Asks the git of PATH: not started in the project's folder, which Windows searches first. */
export function gitHead(agentDir: string, spawner: Spawner = defaultSpawner, env: Record<string, string | undefined> = process.env): (dir: string) => Promise<string | null> {
  return async (dir) => {
    const r = await spawner("git", ["-C", dir, "rev-parse", "HEAD"], { env: quietEnv(env), cwd: updatesReadCwd(agentDir), timeoutMs: 5000 });
    const head = r.stdout.trim();
    return r.code === 0 && isCommit(head) ? head : null;
  };
}

/** The row rule. Compares with the disk only, so an update, a removed package or a changed entry hides a row without a new check. */
async function statusOf(row: UpdateRow, sources: Set<string>, d: Required<Pick<ReaderDeps, "now" | "headOf">>): Promise<{ status: RowStatus; row: UpdateRow }> {
  const is = (status: RowStatus, installed = row.installed) => ({ status, row: { ...row, installed } });
  if (d.now - row.checkedAt > ROW_MAX_AGE_MS || !sources.has(row.source)) return is("outdated");
  const manifest = installedManifest(row.installedPath);
  if (manifest?.name !== row.name) return is("outdated");
  if (row.branch !== undefined) {
    if ((await d.headOf(row.installedPath)) !== row.localHead) return is("outdated");
    return is(row.headCommit === row.localHead ? "current" : "update", manifest.version);
  }
  const [installed, latest] = [parseSemver(manifest.version), parseSemver(row.latest)];
  if (!installed || (!latest && manifest.version !== row.installed)) return is("outdated");
  return is(latest && compareSemver(installed, latest) < 0 ? "update" : "current", manifest.version);
}

export interface InterruptedRun {
  name: string;
  /** The run folder `<update dir>/run`. */
  runDir: string;
  undoLine: string;
}

/** True while a running process holds the update lock. */
export function updateRunning(agentDir: string, alive: (pid: number) => boolean = pidAlive): boolean {
  try {
    const pid = tokenPid(fs.readFileSync(updateLock(agentDir), "utf8").trim());
    return pid !== null && alive(pid);
  } catch {
    return false;
  }
}

/** Update runs that stopped halfway: a phase file that names no end, and no running process holds the update lock. */
export function interruptedRuns(agentDir: string, d: Pick<ReaderDeps, "alive" | "platform"> = {}): InterruptedRun[] {
  if (updateRunning(agentDir, d.alive)) return [];
  let dirs: string[];
  try {
    dirs = fs.readdirSync(updatesDir(agentDir)).sort();
  } catch {
    return [];
  }
  return dirs.flatMap((dir) => {
    const slug = /^([a-z0-9-]+-[0-9a-f]{6})-[0-9TZ]+$/.exec(dir)?.[1];
    if (!slug) return [];
    const runDir = path.join(updatesDir(agentDir), dir, RUN_DIR);
    try {
      if (RUN_ENDED.includes(fs.readFileSync(path.join(runDir, RUN_PHASE_FILE), "utf8").trim())) return [];
    } catch {
      return []; // a run without a phase has changed nothing yet
    }
    const old = readJsonObject(path.join(runDir, RUN_OLD_FILE))?.name;
    const name = isPackageName(old) && updateSlug(old) === slug ? old : slug.slice(0, -7);
    return [{ name, runDir, undoLine: undoLine(runDir, slug, d.platform) }];
  });
}

export interface CurrentUpdates {
  /** The rows to show, with `installed` as it is now. */
  updates: UpdateRow[];
  interrupted: InterruptedRun[];
  /** An update script is running. While this is true or a run is interrupted, no other update may start. */
  running: boolean;
  /** The status of every stored row whose package is still in the setting. */
  status: Map<string, RowStatus>;
}

/** What to show now for the packages in `names` (`updatePackages`), from local files only. */
export async function currentUpdates(agentDir: string, names: readonly string[], d: ReaderDeps = {}, state: UpdateState | null = readUpdateState(agentDir)): Promise<CurrentUpdates> {
  const deps = { now: d.now ?? Date.now(), headOf: d.headOf ?? gitHead(agentDir) };
  const sources = userSources(agentDir);
  const rows = await Promise.all((state?.packages ?? []).filter((r) => names.includes(r.name)).map((r) => statusOf(r, sources, deps)));
  return {
    updates: rows.filter((r) => r.status === "update").map((r) => r.row),
    interrupted: interruptedRuns(agentDir, d),
    running: updateRunning(agentDir, d.alive),
    status: new Map(rows.map((r) => [r.row.name, r.status])),
  };
}

/** What the update of a row brings, in one phrase. */
export function offerText(row: UpdateRow): string {
  const installed = row.installed ? ` (installed ${row.installed})` : "";
  return row.branch === undefined ? `${row.name} ${row.latest}${installed}` : `${row.name}: new commits on ${row.branch}${installed}`;
}
export const interruptedText = (run: Pick<InterruptedRun, "name" | "undoLine">): string => `update of ${run.name} stopped halfway. Close Pi and run: ${run.undoLine}`;
