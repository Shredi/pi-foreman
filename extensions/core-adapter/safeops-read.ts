// The read operations of the safe_ops.py port (step 09 of the ts move): status, log, diff_stat and branch_state, with the checks of their arguments. Every git call
// takes no optional lock, so none of them writes to the repository.
import { type D, isDict, type V } from "./configvalue.ts";
import { pyJsonDumps } from "./pyjson.ts";
import { ActionError, type GitContext, type GitResult, hasGitComponent, isInside, join, opsConfig, Precondition, realpath, relpath, resolveBase, workspaceRoot } from "./safeops-core.ts";
import { DECIMAL_DIGIT_CLASS, PY_SPACE_CLASS, pyIntOfDigits, pyIntParse, pyLen, pyRepr, pyStrip, PyUncaught } from "./pytext.ts";

const MAX_ENTRIES = 200;
export const MAX_BYTES = 16 * 1024;
// Python's `$` also matches before one newline at the end: the git check that follows decides about such a name.
export const RANGE_RE = /^[A-Za-z0-9._/@^~-]+(?:\.\.\.?[A-Za-z0-9._/@^~-]+)?\n?$/;
export const BRANCH_RE = /^(?!-)[A-Za-z0-9._/-]+\n?$/;
const AHEAD_BEHIND = new RegExp(`^# branch\\.ab \\+([${DECIMAL_DIGIT_CLASS}]+) -([${DECIMAL_DIGIT_CLASS}]+)`, "u");
const SPACES = new RegExp(`[${PY_SPACE_CLASS}]+`, "u");

const gitRead = (ctx: GitContext, args: readonly string[], root: string): Promise<GitResult> => ctx.git(["--no-pager", "--no-optional-locks", ...args], root);
const bad = (detail: string): Precondition => new Precondition("bad_request", detail);
const failed = (what: string, err: string): ActionError => new ActionError("git_failed", `git ${what}: ${pyStrip(err)}`);

/** `s.split(sep, max)`. */
function splitMax(s: string, sep: string, max: number): string[] {
  const parts = s.split(sep);
  return parts.length <= max + 1 ? parts : [...parts.slice(0, max), parts.slice(max).join(sep)];
}

/** `int(text)`. */
function int(text: string): bigint {
  const n = pyIntParse(text);
  if (n === null) throw new PyUncaught("ValueError", `invalid literal for int() with base 10: ${pyRepr(text)}`);
  return n;
}

export function readArgs(req: D, allowed: readonly string[]): D {
  const args = req.get("args") ?? new Map<string, V>();
  if (!isDict(args)) throw bad("args must be an object");
  for (const k of args.keys()) if (!allowed.includes(k)) throw bad(`unknown arg ${k}`);
  return args;
}

export function argN(args: D): bigint {
  const n = args.has("n") ? args.get("n") : 20n;
  if (typeof n !== "bigint" || n < 1n || n > 200n) throw bad("n must be an integer from 1 to 200");
  return n;
}

/** A checked revision or range (every part must be a commit), or null when absent. */
async function argRev(ctx: GitContext, args: D, key: string, root: string): Promise<string | null> {
  const v = args.get(key) ?? null;
  if (v === null) return null;
  if (typeof v !== "string" || v.length > 200 || !RANGE_RE.test(v)) throw bad(`${key} must be a revision or range of plain ref characters`);
  const parts = v.split(/\.\.\.?/);
  if (parts.some((x) => !x || x.startsWith("-"))) throw bad(`${key} has an empty or option-like part`);
  for (const part of parts) {
    if ((await gitRead(ctx, ["rev-parse", "--verify", "--quiet", `${part}^{commit}`], root)).code !== 0) {
      throw new Precondition("unknown_revision", `${part} does not resolve to a commit`);
    }
  }
  return v;
}

/** The path argument relative to the workspace root, `/`-separated, or null when absent. */
function argPath(ctx: GitContext, args: D, cwd: string, root: string): string | null {
  const v = args.get("path") ?? null;
  if (v === null) return null;
  if (typeof v !== "string" || !v || pyLen(v) > 1024 || v.includes("\0") || v.startsWith("-")) {
    throw bad("path must be a non-empty path of at most 1024 characters, not starting with -");
  }
  if (hasGitComponent(v)) throw new Precondition("inside_git_dir", "the path may not be inside .git");
  const full = realpath(ctx.io, join(cwd, v));
  if (!isInside(ctx.io, root, full, true)) throw new Precondition("outside_workspace", "path resolves outside the workspace root");
  const rel = relpath(ctx.io, full, root);
  return process.platform === "win32" ? rel.replaceAll("\\", "/") : rel;
}

/** Cuts the list `key` to MAX_ENTRIES and the whole answer to MAX_BYTES of JSON, and adds `truncated` and `total`. */
export function cap(result: D, key: string): D {
  const items = result.get(key) as V[];
  const kept = items.slice(0, MAX_ENTRIES);
  result.set(key, kept).set("truncated", false).set("total", BigInt(items.length));
  while (kept.length > 0 && pyJsonDumps(result).length > MAX_BYTES) kept.pop();
  return result.set("truncated", kept.length < items.length);
}

const hasHead = async (ctx: GitContext, root: string): Promise<boolean> => (await gitRead(ctx, ["rev-parse", "--verify", "--quiet", "HEAD"], root)).code === 0;

/** Reads the records of `git status --porcelain=v2 --branch -z` into the answer. */
export function parseStatus(out: string): D {
  const res: D = new Map<string, V>([["action", "status"], ["branch", null], ["head", null], ["upstream", null], ["ahead", null], ["behind", null]]);
  const counts = { staged: 0n, unstaged: 0n, untracked: 0n, conflicted: 0n };
  const files: V[] = [];
  const recs = out.split("\0");
  const count = (xy: string): void => {
    if (pyLen(xy) < 2) throw new PyUncaught("IndexError", "string index out of range");
    if (xy[0] !== ".") counts.staged++;
    if (xy[1] !== ".") counts.unstaged++;
  };
  const after = (rec: string, head: string): string | null => (rec.startsWith(head) ? rec.slice(head.length) : null);
  for (let i = 0; i < recs.length; ) {
    const rec = recs[i++]!;
    let v: string | null;
    let f: string[];
    if ((v = after(rec, "# branch.oid ")) !== null) res.set("head", v === "(initial)" ? null : v);
    else if ((v = after(rec, "# branch.head ")) !== null) {
      if (v === "(detached)") res.set("detached", true);
      else res.set("branch", v);
    } else if ((v = after(rec, "# branch.upstream ")) !== null) res.set("upstream", v);
    else if (rec.startsWith("# branch.ab ")) {
      const m = AHEAD_BEHIND.exec(rec);
      if (m) res.set("ahead", pyIntOfDigits(m[1]!)).set("behind", pyIntOfDigits(m[2]!));
    } else if (rec[0] === "1" && (f = splitMax(rec, " ", 8)).length === 9) {
      count(f[1]!);
      files.push(new Map([["path", f[8]!], ["xy", f[1]!]]));
    } else if (rec[0] === "2" && (f = splitMax(rec, " ", 9)).length === 10) {
      count(f[1]!);
      files.push(new Map([["path", f[9]!], ["xy", f[1]!], ["orig", recs[i++] ?? ""]]));
    } else if (rec[0] === "u" && (f = splitMax(rec, " ", 10)).length === 11) {
      counts.conflicted++;
      files.push(new Map([["path", f[10]!], ["xy", f[1]!]]));
    } else if (rec[0] === "?") {
      counts.untracked++;
      files.push(new Map([["path", rec.slice(2)], ["xy", "??"]]));
    }
  }
  return res.set("counts", new Map(Object.entries(counts))).set("files", files);
}

export async function opStatus(ctx: GitContext, req: D): Promise<D> {
  readArgs(req, []);
  const root = await workspaceRoot(ctx, req.get("cwd"));
  const { code, out, err } = await gitRead(ctx, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal"], root);
  if (code !== 0) throw failed("status", err);
  return cap(parseStatus(out), "files");
}

export async function opLog(ctx: GitContext, req: D): Promise<D> {
  const args = readArgs(req, ["n", "rev", "path"]);
  const root = await workspaceRoot(ctx, req.get("cwd"));
  const n = argN(args);
  const path = argPath(ctx, args, req.get("cwd") as string, root);
  const rev = await argRev(ctx, args, "rev", root);
  const commits: V[] = [];
  const res: D = new Map<string, V>([["action", "log"], ["commits", commits]]);
  if (rev === null && !(await hasHead(ctx, root))) return cap(res, "commits");
  const { code, out, err } = await gitRead(ctx, [
    "log", "-z", "--no-color", "--no-ext-diff", "--no-textconv", "--format=%H%x1f%h%x1f%aI%x1f%an%x1f%s", "-n", String(n), "--end-of-options", rev ?? "HEAD", "--",
    ...(path ? [path] : []),
  ], root);
  if (code !== 0) throw failed("log", err);
  for (const rec of out.split("\0")) {
    const f = rec.replace(/^\n+/, "").replace(/\n+$/, "").split("\x1f");
    if (f.length === 5) commits.push(new Map(["sha", "short", "date", "author", "subject"].map((k, i) => [k, f[i]!])));
  }
  return cap(res, "commits");
}

export async function opDiffStat(ctx: GitContext, req: D): Promise<D> {
  const args = readArgs(req, ["range", "path"]);
  const root = await workspaceRoot(ctx, req.get("cwd"));
  const path = argPath(ctx, args, req.get("cwd") as string, root);
  const range = await argRev(ctx, args, "range", root);
  if (range === null && !(await hasHead(ctx, root))) throw new Precondition("no_commits", "the repository has no commits");
  const { code, out, err } = await gitRead(ctx, [
    "diff", "--numstat", "-z", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--end-of-options", range ?? "HEAD", "--", ...(path ? [path] : []),
  ], root);
  if (code !== 0) throw failed("diff", err);
  const files: V[] = [];
  const total = { added: 0n, deleted: 0n };
  for (const rec of out.split("\0")) {
    const f = splitMax(rec.replace(/^\n+/, ""), "\t", 2);
    if (f.length !== 3) continue;
    const binary = f[0] === "-" && f[1] === "-";
    const [added, deleted] = binary ? [0n, 0n] : [int(f[0]!), int(f[1]!)];
    total.added += added;
    total.deleted += deleted;
    files.push(new Map<string, V>([["path", f[2]!], ["added", added], ["deleted", deleted], ["binary", binary]]));
  }
  const totals = new Map<string, V>([["files", BigInt(files.length)], ["added", total.added], ["deleted", total.deleted]]);
  return cap(new Map<string, V>([["action", "diff_stat"], ["files", files], ["totals", totals]]), "files");
}

/** Commits only in `left` and only in `right`. */
async function counts(ctx: GitContext, root: string, left: string, right: string): Promise<[bigint, bigint]> {
  const { code, out } = await gitRead(ctx, ["rev-list", "--left-right", "--count", `${left}...${right}`], root);
  return parseCounts(code, out);
}

/** The two numbers of `git rev-list --left-right --count`. */
export function parseCounts(code: number, out: string): [bigint, bigint] {
  const f = out.split(SPACES).filter(Boolean);
  if (code !== 0 || f.length !== 2) throw new ActionError("git_failed", "git rev-list failed");
  return [int(f[0]!), int(f[1]!)];
}

export async function opBranchState(ctx: GitContext, req: D): Promise<D> {
  const args = readArgs(req, ["branch"]);
  const root = await workspaceRoot(ctx, req.get("cwd"));
  const given = args.get("branch") ?? null;
  let branch: string | null;
  let ref = "HEAD";
  if (given !== null) {
    if (typeof given !== "string" || given.length > 200 || !BRANCH_RE.test(given) || (await gitRead(ctx, ["check-ref-format", "--branch", given], root)).code !== 0) {
      throw bad("branch must be a plain branch name");
    }
    if ((await gitRead(ctx, ["rev-parse", "--verify", "--quiet", `refs/heads/${given}^{commit}`], root)).code !== 0) {
      throw new Precondition("unknown_branch", `${given} is not a local branch`);
    }
    branch = given;
    ref = `refs/heads/${given}`;
  } else {
    const { code, out } = await gitRead(ctx, ["symbolic-ref", "--quiet", "--short", "HEAD"], root);
    branch = (code === 0 && pyStrip(out)) || null;
  }
  const at = await gitRead(ctx, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], root);
  if (at.code !== 0) throw new Precondition("no_commits", "the branch has no commits");
  const head = pyStrip(at.out);
  const res: D = new Map<string, V>([["action", "branch_state"], ["branch", branch], ["head", head]]);
  for (const k of ["upstream", "ahead", "behind", "base", "mergedIntoBase", "baseAhead", "baseBehind"]) res.set(k, null);
  if (branch) {
    const { code, out } = await gitRead(ctx, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branch}@{upstream}`], root);
    const upstream = pyStrip(out);
    if (code === 0 && upstream) {
      const [ahead, behind] = await counts(ctx, root, head, upstream);
      res.set("upstream", upstream).set("ahead", ahead).set("behind", behind);
    }
  }
  let base: [ref: string, sha: string];
  try {
    base = await resolveBase(ctx, root, opsConfig(req.get("config")).baseBranch);
  } catch (e) {
    if (e instanceof Precondition) return res;
    throw e;
  }
  res.set("base", base[0]).set("mergedIntoBase", (await gitRead(ctx, ["merge-base", "--is-ancestor", head, base[1]], root)).code === 0);
  const [ahead, behind] = await counts(ctx, root, head, base[1]);
  return res.set("baseAhead", ahead).set("baseBehind", behind);
}
