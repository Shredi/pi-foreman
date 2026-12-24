// Trivial tier, builder path (frugal-roles D6, ledger items 9 and 21).
//
// The tier is the foreman's judgement (triage.ts): the harness no longer measures the size of the change. One code check stays: at
// finish, a trivial session with work (a builder ran, or the foreman edited a project file) has its work diff scanned (diffscan.ts,
// base = HEAD at the first builder launch) and a schema, migration or wire-format file in it raises the tier to standard, so a
// reviewer is required again (trace `triage_escalated`). Without a git work tree the diff cannot be read (`unmeasured`): that raises
// the tier too when a builder ran (the foreman's own edits alone are not checked then).
//
// The path: the ledger stays (`Tier: trivial`, the foreman marks items), explorer and
// reviewer are skipped, one builder on its bottom rung makes the change (a `strong`
// launch without a ladder trigger escalates). It is on while `ceremony.required.trivial` names
// `builder` (the default); `required.trivial: []` restores the earlier trivial (no builder, any
// non-explorer launch escalates). In `bounded` mode the foreman may make the change itself, so the builder step is not required there.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Step } from "./bound.ts";
import { diffWithFacts, git, isTestPath, MAX_DIFF } from "./diffscan.ts";
import { topLevel } from "./gitask.ts";
import { worktreeTree } from "./commentonly.ts";
import { scratchParts } from "./editmode.ts";
import { workflowDirs } from "./triage.ts";
import { checkoutKey, unchangedSince, type DirtyBase } from "./dirtybase.ts";

export type TrivialReason = "schema" | "unmeasured";

export interface TrivialFacts {
  /** Changed non-test files outside `.workflow/` (repo-relative, forward slashes). */
  source: string[];
}

/** The builder path is on while `ceremony.required.trivial` names `builder`. */
export function trivialBuilderPath(required: unknown): boolean {
  const v = required && typeof required === "object" ? (required as Record<string, unknown>).trivial : undefined;
  return Array.isArray(v) && v.includes("builder");
}

/**
 * The steps a finish at `tier` waits for. At trivial they apply only once a ledger is bound (a
 * change task; a question stays ledger-free) and the builder step is dropped in `bounded` mode,
 * where the foreman may make the change itself.
 */
export function effectiveRequired(steps: Step[], tier: string, opts: { bounded: boolean; ledger: boolean }): Step[] {
  if (tier !== "trivial") return steps;
  if (!opts.ledger) return [];
  return opts.bounded ? steps.filter((s) => s !== "builder") : steps;
}

const SCHEMA = /(^|\/)(migrations?|schemas?)\/|\.(proto|graphql|gql|sql|avsc|xsd|prisma)$|(^|[./_-])schema\.[a-z]+$/i;

/** A schema, migration or wire-format file by name. */
export function isSchemaPath(file: string): boolean {
  return SCHEMA.test(file.replace(/\\/g, "/"));
}

const isWorkflow = (f: string): boolean => /^(.*\/)?\.workflow\//.test(f);

/** The files of a unified diff, `.workflow/` (or what `skip` names) excluded. */
export function diffFiles(diff: string, skip: (f: string) => boolean = isWorkflow): string[] {
  const files: string[] = [];
  for (const raw of diff.split("\n")) {
    if (!raw.startsWith("diff --git ")) continue;
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
    if (m && !skip(m[2]) && !files.includes(m[2])) files.push(m[2]);
  }
  return files;
}

/** The changed non-test files of the work diff plus the untracked paths. */
export function trivialFacts(diff: string, untracked: readonly string[], skip: (f: string) => boolean = isWorkflow): TrivialFacts {
  const extra = untracked.filter((u) => !skip(u));
  return { source: [...new Set([...diffFiles(diff, skip), ...extra])].filter((f) => !isTestPath(f)) };
}

/** Why the work is not trivial (the schema check), or null when it is. */
export function trivialVerdict(f: TrivialFacts): { reason: TrivialReason; detail: string } | null {
  const schema = f.source.find(isSchemaPath);
  return schema ? { reason: "schema", detail: `schema file changed: ${schema}` } : null;
}

const MAX_UNTRACKED = 200;

/** `.workflow/` and the foreman's scratch dir (workspace-relative; read as relative to the repo root) are not work. */
export function skipper(scratchDir: string): (f: string) => boolean {
  const prefix = scratchDir.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  return (f) => isWorkflow(f) || (prefix !== "" && (f === prefix || f.startsWith(`${prefix}/`)));
}

async function trimmedTopLevel(cwd: string): Promise<string | null> {
  const answer = await topLevel(cwd, 8000, MAX_DIFF);
  return answer.ok ? answer.out.trim() : null;
}

/**
 * The schema check over every directory the session worked in (`dirs`: directory and base; none = `cwd`
 * at HEAD). Null when nothing calls for a raise; a git failure is `unmeasured` (the caller decides whether that raises).
 * `dirtyBase` (dirtybase.ts): a path of a checkout it has an entry for counts only when its content differs from the one recorded
 * at the session's first work there; a checkout without a usable entry (and `null`, a session saved before the baseline) is counted
 * whole, and a returned verdict says so. `undefined` = no baseline concept (no note).
 */
export async function checkTrivial(dirs: readonly [string, string | null][], cwd: string, scratchDir = "", dirtyBase?: DirtyBase | null, platform: string = process.platform): Promise<{ reason: TrivialReason; detail: string } | null> {
  const targets: [string, string | null][] = dirs.length > 0 ? [...dirs] : [[cwd, null]];
  const merged: TrivialFacts = { source: [] };
  const unbased: string[] = [];
  for (const [dir, base] of targets) {
    const top = await trimmedTopLevel(dir);
    if (!top) return { reason: "unmeasured", detail: `no git work tree at ${path.basename(dir) || dir}` };
    const entry = dirtyBase ? dirtyBase[checkoutKey(top, platform)] : undefined;
    const unchanged = entry?.paths ? await unchangedSince(top, entry.paths) : new Set<string>();
    if (dirtyBase !== undefined && !entry?.paths) unbased.push(path.basename(top) || top);
    const r = await diffWithFacts(top, base, unchanged.size > 0 ? (f) => unchanged.has(f) : undefined);
    const others = await git(top, ["ls-files", "--others", "--exclude-standard", "-z"]);
    if (r.diff === null || others === null) return { reason: "unmeasured", detail: "git diff failed" };
    const skip = skipper(scratchDir);
    const counts = (f: string): boolean => skip(f) || unchanged.has(f);
    const untracked = others.split("\0").filter((p) => p !== "" && !counts(p)).slice(0, MAX_UNTRACKED);
    for (const f of trivialFacts(r.diff, untracked, counts).source) if (!merged.source.includes(f)) merged.source.push(f);
  }
  const v = trivialVerdict(merged);
  return v && unbased.length > 0 ? { reason: v.reason, detail: `${v.detail} (no session baseline for ${unbased.join(", ")}: changes made before the session were counted)` } : v;
}

/**
 * `git status --porcelain -z` (NUL-separated, paths unquoted; callers test emptiness or use `statusPaths`) of the whole checkout of `cwd` (`:/`), without the `.workflow/` folders from `cwd` up to the toplevel and the scratch dir
 * (structured pathspecs, anchored at the toplevel, literal). Null when git fails or `cwd` is no work tree (fail closed).
 */
export async function cleanTreeStatus(cwd: string, scratchDir: string, platform: string = process.platform): Promise<string | null> {
  const topRaw = await trimmedTopLevel(cwd);
  if (!topRaw) return null;
  let top: string;
  let realCwd: string;
  try {
    top = fs.realpathSync.native(topRaw);
    realCwd = fs.realpathSync.native(cwd);
  } catch {
    return null;
  }
  const excludes = workflowDirs(realCwd, top, platform).map((d) => path.relative(top, d).split(path.sep).join("/"));
  const parts = scratchParts(scratchDir);
  if (parts && parts[0] !== ".workflow") excludes.push(parts.join("/"));
  return git(cwd, ["status", "--porcelain", "-z", "--untracked-files=normal", "--", ":/", ...excludes.map((e) => `:(top,exclude,literal)${e}`)]);
}

/** The paths of `git status --porcelain -z` output (unquoted, so a non-ASCII name matches); a rename's origin is skipped. */
export function statusPaths(z: string): Set<string> {
  const out = new Set<string>();
  const f = z.split("\0");
  for (let i = 0; i < f.length; i++) {
    if (f[i].length < 4) continue;
    out.add(f[i].slice(3));
    if (f[i][0] === "R" || f[i][0] === "C") i++;
  }
  return out;
}

/**
 * A fingerprint of the checkout of `cwd` for the no-change rule: the work-tree content without `.workflow/` (a submodule by its recorded commit), the status text
 * (shows a dirty submodule and the staged/unstaged split) and, for each submodule the status names, the content of its own work tree. Equal fingerprints at session
 * start and now mean nothing changed in between, however dirty the checkout was. Null when git fails or `cwd` is no work tree.
 */
export async function checkoutBaseline(cwd: string, scratchDir: string, platform: string = process.platform): Promise<string | null> {
  const status = await cleanTreeStatus(cwd, scratchDir, platform);
  if (status === "") return null; // nothing to compare: the empty-status rule covers a clean start, a later change by anyone's hand is then refused
  const tree = status === null ? null : await worktreeTree(cwd, true);
  const top = tree === null ? null : await trimmedTopLevel(cwd);
  const staged = top ? await git(top, ["ls-files", "--stage", "-z"]) : null;
  if (!top || staged === null || status === null) return null;
  const dirtyPaths = statusPaths(status);
  const subs = staged.split("\0").filter((l) => l.startsWith("160000 ")).map((l) => l.slice(l.indexOf("\t") + 1)).filter((p) => p !== "" && dirtyPaths.has(p));
  const inner: string[] = [];
  for (const p of subs) inner.push(`${p}=${(await worktreeTree(path.join(top, p))) ?? "?"}`);
  return createHash("sha1").update([tree, status, ...inner].join("\n")).digest("hex");
}

/** The text added to the finish refusal after an escalation. */
export function escalationNote(v: { reason: TrivialReason; detail: string }): string {
  return ` Not trivial after all (${v.reason}: ${v.detail}): the tier is now standard, so a reviewer must pass before you finish; launch one with the ledger items.`;
}
