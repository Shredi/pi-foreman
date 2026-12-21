// Miss records of the test group measurement (scripts/foreman_test_groups.mjs, docs/tools.md "Test group map (measuring only)"): a failed CI check of a watched PR
// writes one `miss` row into <state>/test-history/misses.jsonl (the changed paths, what a smaller run would have picked, the local results on that commit, the checks of
// the head); the tool `foreman_test_miss` adds the cause as a `cause` row. Nothing here decides anything: it only records.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { GIT_BUDGET_MS, GIT_MAX_BUFFER, MAP_FILE, appendLine, cutPath, mergeBaseAt, parseMap, pathsRecord, readRows, repoKeyPath, selectGroups, splitZ, testStateDir } from "../../scripts/foreman_test_groups.mjs";
import type { PrKey } from "./prhost.ts";
import { conclusionOf, type MissLine, type Run, type WatchSnapshot } from "./prwatch.ts";

export const TEST_MISS_TOOL = "foreman_test_miss";
export const CAUSES = ["map-gap", "other-system-only", "unstable", "base-broken", "ci-fault", "unknown"] as const;
export type Cause = (typeof CAUSES)[number];

export const TEST_MISS_DESCRIPTION = "Record why a CI check failed on a pull request, for a miss record the PR watch wrote (the watch's message names its id: `miss record <id>`). Nothing is skipped by this: it only adds a cause to the harness's own record file. id: the miss id. cause: map-gap (the change needed a test group that a smaller run would not have picked), other-system-only (fails on one operating system or CI image only), unstable (a test that fails sometimes), base-broken (the base branch fails the same way), ci-fault (the CI service or setup failed, not a test), unknown. failingTest: optional, the failing test's name (up to 300 characters). group: optional, the test group the failure belongs to (a name from the miss record's group list). A later call for the same id replaces the earlier cause. The answer is one line.";

export const TEST_MISS_PARAMS = {
  type: "object",
  properties: {
    id: { type: "string", description: "The miss id from the watch's message (12 hex characters)." },
    cause: { type: "string", enum: [...CAUSES] },
    failingTest: { type: "string", description: "Optional: the failing test's name; up to 300 characters." },
    group: { type: "string", description: "Optional: the test group of the failure (one of the record's groups when it has a map)." },
  },
  required: ["id", "cause"],
  additionalProperties: false,
};

export const MISS_STEM = "misses";
export const MISS_MAX_BYTES = 2 * 1024 * 1024;
export const MISS_ARCHIVES = 2;
const MAX_CHECKS = 100;
const MAX_LOCAL = 20;
const HEAD = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The folder of history.jsonl, changes.jsonl and misses.jsonl: the runner's rule (`testStateDir`) plus `test-history`. */
export const historyDirOf = (env: NodeJS.ProcessEnv = process.env): string => path.join(testStateDir(env, os.homedir()), "test-history");

type Row = Record<string, unknown>;

/** `git <args>` in `cwd` with the budget's remaining time; null on any failure (`why` then says "timed out" when that was the cause). */
function gitRunner(cwd: string, deadline: number): { git: (args: string[]) => Promise<string | null>; why: () => string } {
  let why = "";
  const git = (args: string[]): Promise<string | null> =>
    new Promise((resolve) => {
      const left = deadline - Date.now();
      if (left <= 0) {
        why ||= "timed out";
        return resolve(null);
      }
      execFile("git", ["--no-optional-locks", "-c", "core.quotepath=off", ...args], { cwd, timeout: left, maxBuffer: GIT_MAX_BUFFER, windowsHide: true, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }, (err, stdout) => {
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean };
          if (e.killed || e.code === "ETIMEDOUT") why ||= "timed out";
          else if (typeof e.code === "string" && e.code !== "" && !/^\d+$/.test(e.code)) why ||= e.code;
          return resolve(null);
        }
        resolve(String(stdout));
      });
    });
  return { git, why: () => why };
}

export interface MissJob {
  key: PrKey;
  /** The watch's checkout (`""`: none). */
  cwd: string;
  snap: WatchSnapshot;
  /** The fresh failed runs of this poll: runs cancelled after start are included; never-started runs are left out. */
  runs: Run[];
}
export interface MissOptions {
  /** The folder of the record files (default: the runner's). */
  dir?: string;
  now?: () => number;
  /** The shared time budget of the git calls (default 10 s). */
  budgetMs?: number;
}

const idOf = (key: PrKey, head: string, run: string): string => createHash("sha1").update(`${key.host}/${key.repo}#${key.n}@${head}:${run}`).digest("hex").slice(0, 12);

interface Facts {
  changedPaths: string[] | null;
  changedTotal?: number;
  changedError?: string;
  mergeBase?: string | null;
  groups: string[];
  /** null: the selection ran out of its budget (`selectError`). */
  wouldSelect: string[] | null;
  selectAllBy: string[];
  selectAllReason?: string;
  selectError?: string;
  mapError?: string;
  local: Row[];
  map?: Parameters<typeof selectGroups>[0];
}

/** The facts shared by every miss row of one head: changed paths, the map at the head commit, would-select groups, local results. Fills `f` as it goes, so a timeout leaves the part that was read. */
async function gather(job: MissJob, dir: string, f: Facts, deadline: number): Promise<void> {
  const { snap, cwd } = job;
  if (!HEAD.test(snap.head)) {
    f.changedError = "bad head";
    return;
  }
  if (!cwd) {
    f.changedError = "no checkout";
    return;
  }
  const run = gitRunner(cwd, deadline);
  const git = run.git;
  const fail = (what: string): string => (run.why() ? `${what}: ${run.why()}` : what);
  if ((await git(["cat-file", "-e", `${snap.head}^{commit}`])) === null) {
    f.changedError = run.why() ? fail("git failed") : "head not in checkout";
    return;
  }
  const text = await git(["show", `${snap.head}:${MAP_FILE}`]);
  if (text !== null) {
    const m = parseMap(text);
    if ("error" in m) f.mapError = String(m.error).slice(0, 200);
    else {
      f.groups = m.map.groups.map((g: { name: string }) => g.name);
      f.map = m.map;
    }
  }
  const mb = await mergeBaseAt(git, snap.base || null, snap.head);
  if (!mb) f.changedError = fail("no merge base");
  else {
    f.mergeBase = mb.sha;
    const out = await git(["diff", "--name-only", "-z", "--no-renames", "--no-relative", mb.sha, snap.head]);
    if (out === null) f.changedError = fail("git diff failed");
    else {
      const paths = [...new Set(splitZ(out))].sort();
      const rec = pathsRecord(paths);
      f.changedPaths = rec.changedPaths;
      f.changedTotal = rec.changedTotal;
      const sel = selectGroups(f.map ?? null, paths, deadline);
      f.wouldSelect = sel.wouldSelect;
      f.selectAllBy = sel.selectAllBy;
      if (sel.selectAllReason) f.selectAllReason = sel.selectAllReason;
      if (sel.selectError) f.selectError = sel.selectError;
    }
  }
  // the local results on this very tree: the repository's key by the runner's rule (a linked worktree shares it)
  const common = ((await git(["rev-parse", "--git-common-dir"])) ?? "").trim();
  if (!common) return;
  const repo = repoKeyPath(path.resolve(cwd, common));
  const newest = new Map<string, Row>();
  for (const e of readRows(dir, "history")) {
    if (e.repo !== repo || e.head !== snap.head || e.dirty !== false || typeof e.commandHash !== "string" || e.reusedFrom !== undefined) continue;
    if (typeof e.treeStart !== "string" || e.treeStart === "" || e.treeStart !== e.tree) continue;
    const old = newest.get(e.commandHash);
    if (!old || Date.parse(String(e.ended)) >= Date.parse(String(old.ended))) newest.set(e.commandHash, e);
  }
  f.local = [...newest.values()]
    .sort((a, b) => Date.parse(String(b.ended)) - Date.parse(String(a.ended)))
    .slice(0, MAX_LOCAL)
    .map((e) => ({ command: e.command, ...(typeof e.group === "string" ? { group: e.group } : {}), exit: e.exit, ended: e.ended, id: e.id }));
}

const lineOf = (row: Row, run: string): MissLine => {
  const groups = Array.isArray(row.groups) ? (row.groups as string[]) : [];
  const failed = row.failed as { name?: string } | undefined;
  return {
    run,
    id: String(row.id),
    check: String(failed?.name ?? ""),
    head: String(row.head),
    wouldSelect: groups.length > 0 ? ((row.wouldSelect as string[] | undefined) ?? []) : null,
    ...(row.selectAllReason !== undefined ? { all: true as const } : {}),
    ...(row.changedPaths === null || row.selectError !== undefined ? { unknown: true as const } : {}),
    ...(typeof row.selectError === "string" ? { selectError: row.selectError } : {}),
  };
};

/**
 * Writes one `miss` row per run of `job.runs` that has none yet (a row with the same id is never written twice) and answers one line per run, the existing row's included.
 * The git calls share one budget (10 s); on a timeout or an error the row carries what was read plus `changedError`. Never throws.
 */
export async function recordMisses(job: MissJob, o: MissOptions = {}): Promise<MissLine[]> {
  try {
    const dir = o.dir ?? historyDirOf();
    const now = o.now ?? Date.now;
    const existing = new Map<string, Row>();
    for (const r of readRows(dir, MISS_STEM)) if (r.row === "miss" && typeof r.id === "string" && !existing.has(r.id)) existing.set(r.id, r);
    const out: MissLine[] = [];
    const todo: { run: Run; id: string }[] = [];
    for (const run of job.runs) {
      const id = idOf(job.key, job.snap.head, run.id || run.name);
      const row = existing.get(id);
      if (row) out.push(lineOf(row, run.id || run.name));
      else todo.push({ run, id });
    }
    if (todo.length === 0) return out;
    const f: Facts = { changedPaths: null, groups: [], wouldSelect: [], selectAllBy: [], local: [] };
    const budget = o.budgetMs ?? GIT_BUDGET_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), budget + 250);
    });
    const done = gather(job, dir, f, Date.now() + budget).then(() => "done" as const).catch(() => "error" as const);
    const how = await Promise.race([done, timeout]);
    clearTimeout(timer);
    if (how === "timeout") f.changedError ||= "timed out";
    else if (how === "error") f.changedError ||= "git failed";
    const checks = job.snap.runs.slice(0, MAX_CHECKS).map((r) => ({ name: r.name, conclusion: conclusionOf(r) }));
    for (const { run, id } of todo) {
      const failedGroup = f.groups.includes(run.name) ? run.name : undefined;
      const picked = f.wouldSelect ?? [];
      const candidate = picked.length > 0 && picked.every((g) => f.local.some((l) => l.group === g && l.exit === 0));
      const row: Row = {
        row: "miss",
        id,
        at: new Date(now()).toISOString(),
        host: job.key.host,
        repo: job.key.repo,
        pr: job.key.n,
        head: job.snap.head,
        base: job.snap.base,
        failed: { name: run.name, runId: run.id || run.name, conclusion: conclusionOf(run) },
        checks,
        changedPaths: f.changedPaths,
        ...(f.changedTotal !== undefined ? { changedTotal: f.changedTotal } : {}),
        ...(f.changedError !== undefined ? { changedError: f.changedError } : {}),
        ...(f.mergeBase !== undefined ? { mergeBase: f.mergeBase } : {}),
        groups: f.groups,
        wouldSelect: f.wouldSelect,
        selectAllBy: f.selectAllBy,
        ...(f.selectAllReason !== undefined ? { selectAllReason: f.selectAllReason } : {}),
        ...(f.selectError !== undefined ? { selectError: f.selectError } : {}),
        ...(f.mapError !== undefined ? { mapError: f.mapError } : {}),
        local: f.local,
        candidate,
        ...(failedGroup !== undefined ? { missedGroup: failedGroup } : {}),
      };
      // the same id may have been written by a concurrent writer since the read above: the check is repeated right before the append
      if (!readRows(dir, MISS_STEM).some((r) => r.row === "miss" && r.id === id)) appendLine(path.join(dir, `${MISS_STEM}.jsonl`), row, { maxBytes: MISS_MAX_BYTES, archives: MISS_ARCHIVES, stem: MISS_STEM });
      out.push(lineOf(row, run.id || run.name));
    }
    return out;
  } catch {
    return [];
  }
}

/** The `foreman_test_miss` call: validates, then appends a `cause` row. The answer is one line; `ok: false` is an error answer. */
export function recordCause(p: Record<string, unknown>, o: MissOptions = {}): { ok: boolean; text: string } {
  const dir = o.dir ?? historyDirOf();
  const id = typeof p.id === "string" ? p.id.trim() : "";
  if (!/^[0-9a-f]{12}$/.test(id)) return { ok: false, text: `${TEST_MISS_TOOL}: id must be the 12-character miss id from the watch's message` };
  if (typeof p.cause !== "string" || !(CAUSES as readonly string[]).includes(p.cause)) return { ok: false, text: `${TEST_MISS_TOOL}: cause must be one of ${CAUSES.join(", ")}` };
  let failingTest: string | undefined;
  if (p.failingTest !== undefined) {
    if (typeof p.failingTest !== "string") return { ok: false, text: `${TEST_MISS_TOOL}: failingTest must be a string` };
    if (p.failingTest.length > 300) return { ok: false, text: `${TEST_MISS_TOOL}: failingTest is over 300 characters` };
    failingTest = p.failingTest.trim() || undefined;
  }
  let group: string | undefined;
  if (p.group !== undefined) {
    if (typeof p.group !== "string") return { ok: false, text: `${TEST_MISS_TOOL}: group must be a string` };
    group = p.group.trim() || undefined;
  }
  const row = readRows(dir, MISS_STEM).find((r) => r.row === "miss" && r.id === id);
  if (!row) return { ok: false, text: `${TEST_MISS_TOOL}: no miss record ${id} (it is in neither the current file nor its archives)` };
  const groups = Array.isArray(row.groups) ? (row.groups as string[]) : [];
  if (group !== undefined && groups.length > 0 && !groups.includes(group)) return { ok: false, text: `${TEST_MISS_TOOL}: group ${cutPath(group).slice(0, 64)} is not a group of miss record ${id} (${groups.slice(0, 20).join(", ")})` };
  const now = o.now ?? Date.now;
  const wrote = appendLine(path.join(dir, `${MISS_STEM}.jsonl`), { row: "cause", id, at: new Date(now()).toISOString(), cause: p.cause, ...(failingTest ? { failingTest } : {}), ...(group ? { group } : {}) }, { maxBytes: MISS_MAX_BYTES, archives: MISS_ARCHIVES, stem: MISS_STEM });
  return wrote ? { ok: true, text: `recorded cause ${p.cause} for miss record ${id}` } : { ok: false, text: `${TEST_MISS_TOOL}: the record file could not be written` };
}
