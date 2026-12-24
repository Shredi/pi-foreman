// The session folder (D118): a foreman session started by hand in a primary checkout gets its own linked worktree at its first builder launch.
// Naming follows scripts/foreman_session.py `plan_worktree` (path `<close.worktreeDir>/<slug>`, branch `<sessions.worktree.branchPrefix>/<slug>`);
// the base rule differs on purpose (a repository without `origin` still launches builders: base HEAD). Nothing here throws.
import * as fs from "node:fs";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { gitDirs, topLevel } from "./gitask.ts";
import { mainCheckoutOf, resolveWorktreeRoot, rootCollision } from "./worktreeroot.ts";

const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
// characters that cannot be passed safely in a pane command (foreman_session.py PATH_BAD)
// eslint-disable-next-line no-control-regex
const PATH_BAD = /[\x00-\x1f\x7f\u2018-\u201e'"`$;|&<>(){}[\]*?!#%^,]/;
const MAX_LABEL = 40;
const SUFFIXES = [2, 3, 4, 5, 6, 7, 8, 9];
export const DEFAULT_BRANCH_PREFIX = "round";
export const FETCH_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_MS = 10_000;

export interface SessionFolder {
  path: string;
  branch: string;
}

export type FolderResult =
  | { ok: true; folder: SessionFolder; base: string; created: boolean; dirty: boolean; ahead: number; staleNote?: string }
  | { ok: false; reason: string };

interface Out {
  code: number;
  out: string;
  err: string;
}

function git(cwd: string, args: string[], timeout: number = GIT_TIMEOUT_MS): Promise<Out> {
  return new Promise((resolve) => {
    try {
      execFile("git", args, { cwd, encoding: "utf8", timeout, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
        const out = String(stdout ?? "");
        resolve({ code, out: args.includes("-z") ? out : out.trim(), err: String(stderr ?? "").trim() || (err ? err.message : "") });
      });
    } catch {
      resolve({ code: 1, out: "", err: "" });
    }
  });
}

/** The top of the git checkout holding `cwd` when it is a primary checkout (not a linked worktree); null otherwise, or when git does not answer. */
export async function primaryCheckout(cwd: string): Promise<string | null> {
  try {
    const answer = await topLevel(cwd, GIT_TIMEOUT_MS);
    const top = answer.ok ? answer.out.trim() : "";
    if (!top) return null;
    const dirs = await gitDirs(cwd, GIT_TIMEOUT_MS);
    if (!dirs.ok) return null;
    const [gitDir, common] = dirs.out.trim().split("\n");
    if (!gitDir || !common) return null;
    const real = (p: string): string => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
    // git prints the top with forward slashes (and the long name on Windows); the native real path is what the other adapter path compares use
    return real(gitDir) === real(common) ? real(top) : null;
  } catch {
    return null;
  }
}

/** The slug of the session folder: the session name lowercased, runs outside `[a-z0-9-]` as `-`, at most 40 characters; `s-<first 8 of the id>` when empty or reserved. */
export function folderSlug(name: string | undefined, id: string): string {
  const clean = (v: string): string => v.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, MAX_LABEL).replace(/-+$/, "");
  const slug = clean(name ?? "");
  if (slug && slug !== "worktrees") return slug;
  return `s-${clean(id).slice(0, 8) || "session"}`;
}

const route = " Point `close.worktreeDir` (user or overlay config) at a folder that can be written, pass an explicit `cwd` in the launch to run in the checkout you name, or open a session folder yourself with `foreman_session_open` (`worktree: true`).";
const refuse = (reason: string): FolderResult => ({ ok: false, reason: reason + route });

/** The base of the new branch: `[ref, staleNote]`, or an error text. */
async function baseOf(repo: string): Promise<{ base: string; staleNote?: string } | { error: string }> {
  const origin = await git(repo, ["remote", "get-url", "origin"]);
  if (origin.code !== 0) return { base: "HEAD" };
  const cur = await git(repo, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (cur.code !== 0 || !cur.out) return { base: "HEAD" };
  let def: string | null = null;
  let lsErr = "";
  const head = await git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (head.code === 0 && head.out.startsWith("refs/remotes/origin/")) def = head.out.slice("refs/remotes/origin/".length);
  else {
    const remote = await git(repo, ["ls-remote", "--symref", "origin", "HEAD"], FETCH_TIMEOUT_MS);
    if (remote.code !== 0) lsErr = remote.err;
    const m = remote.code === 0 ? /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(remote.out) : null;
    def = m ? m[1] : null;
  }
  if (cur.out !== def && def !== null) return { base: "HEAD" };
  if (def === null) return { error: `the default branch of origin cannot be found in ${repo}${lsErr ? `: ${lsErr}` : ""}` };
  const fetched = await git(repo, ["fetch", "origin"], FETCH_TIMEOUT_MS);
  const ref = `origin/${def}`;
  const have = (await git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).code === 0;
  if (fetched.code === 0 && have) return { base: ref };
  if (!have) return { error: fetched.code === 0 ? `git fetch origin succeeded in ${repo} but ${ref} does not exist locally` : `git fetch origin failed in ${repo} and ${ref} does not exist locally: ${fetched.err || `exit code ${fetched.code}`}` };
  return { base: ref, staleNote: `git fetch origin failed; the base ${ref} is the last fetched state and may be stale` };
}

/**
 * The session folder for a session in the primary checkout `cwd`: `recorded` when it is still there, else a new linked worktree. `worktreeDir` and
 * `branchPrefix` are the `close.worktreeDir` and `sessions.worktree.branchPrefix` settings as configured.
 */
export async function ensureSessionFolder(i: { cwd: string; sessionId: string; sessionName?: string; worktreeDir: unknown; branchPrefix: unknown; recorded: SessionFolder | null }): Promise<FolderResult> {
  try {
    const top = await git(i.cwd, ["rev-parse", "--show-toplevel"]);
    if (top.code !== 0 || !top.out) return refuse(`the session folder cannot be made: ${i.cwd} is not in a git checkout.`);
    const main = mainCheckoutOf(top.out);
    if (!main) return refuse(`the session folder cannot be made: the main checkout of ${top.out} is not found.`);
    if (i.recorded && fs.existsSync(path.join(i.recorded.path, ".git"))) return { ok: true, folder: i.recorded, base: "", created: false, dirty: false, ahead: 0 };
    const dirty = (await git(top.out, ["status", "--porcelain"])).out !== "";
    const prefix = i.branchPrefix === undefined || i.branchPrefix === null ? DEFAULT_BRANCH_PREFIX : i.branchPrefix;
    if (typeof prefix !== "string" || !LABEL_RE.test(prefix)) return refuse("sessions.worktree.branchPrefix must be 1-40 characters of A-Z a-z 0-9 . _ - and start with a letter or digit.");
    const root = resolveWorktreeRoot(main, i.worktreeDir);
    if (root.error) return refuse(`the session folder cannot be made: ${root.error.message}.`);
    const clash = rootCollision(main, root.spelled);
    if (clash) return refuse(`the session folder cannot be made: ${clash.message}.`);
    const slug = folderSlug(i.sessionName, i.sessionId);
    let picked: SessionFolder | null = null;
    for (const n of [1, ...SUFFIXES]) {
      const label = n === 1 ? slug : `${slug.slice(0, MAX_LABEL - String(n).length - 1).replace(/-+$/, "")}-${n}`;
      const p = path.join(root.spelled, label);
      const branch = `${prefix}/${label}`;
      if (!LABEL_RE.test(label) || PATH_BAD.test(p)) return refuse(`the session folder path has characters that cannot be passed safely: ${p}.`);
      if ((await git(main, ["check-ref-format", `refs/heads/${branch}`])).code !== 0) return refuse(`${branch} is not a valid branch name.`);
      if (fs.lstatSync(p, { throwIfNoEntry: false })) continue;
      if ((await git(main, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0) continue;
      picked = { path: p, branch };
      break;
    }
    if (!picked) return refuse(`every session folder name from ${slug} to ${slug}-9 is taken (path or branch) under ${root.spelled}.`);
    const base = await baseOf(main);
    if ("error" in base) return refuse(`the session folder cannot be made: ${base.error}.`);
    try {
      fs.mkdirSync(root.spelled, { recursive: true });
    } catch (err) {
      return refuse(`the session folder cannot be made: the worktree root ${root.spelled} cannot be created (${(err as Error).message}).`);
    }
    const add = await git(main, ["worktree", "add", "--no-track", picked.path, "-b", picked.branch, base.base], FETCH_TIMEOUT_MS);
    if (add.code !== 0) return refuse(`git worktree add ${picked.path} failed (branch ${picked.branch}, base ${base.base}): ${add.err || `exit code ${add.code}`}.`);
    // local commits of the primary checkout that the base (origin/<default>) lacks
    const aheadOut = base.base === "HEAD" ? null : await git(main, ["rev-list", "--count", `${base.base}..HEAD`]);
    const ahead = aheadOut && aheadOut.code === 0 ? Number(aheadOut.out) || 0 : 0;
    return { ok: true, folder: picked, base: base.base, created: true, dirty, ahead, ...(base.staleNote ? { staleNote: base.staleNote } : {}) };
  } catch (err) {
    return refuse(`the session folder cannot be made: ${(err as Error).message}.`);
  }
}

async function probe(cwd: string, ...args: string[]): Promise<string> {
  const r = await git(cwd, ["--no-optional-locks", ...args]);
  if (r.code !== 0) throw new Error(r.err || `git ${args[0]} exited ${r.code}`);
  return r.out;
}

/** The recorded folder must still be the same registered linked worktree, not just a checkout of the same branch name. */
async function folderMismatch(main: string, folder: SessionFolder): Promise<string | undefined> {
  const dir = folder.path;
  if (!fs.lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false })?.isFile()) return ".git is not a linked worktree file";
  const real = fs.realpathSync.native;
  const recorded = real(dir);
  if (real(await probe(dir, "rev-parse", "--show-toplevel")) !== recorded) return "top-level path differs";
  const common = async (cwd: string) => real(path.resolve(cwd, await probe(cwd, "rev-parse", "--git-common-dir")));
  if (await common(dir) !== await common(main)) return "git common directories differ";
  const branch = await probe(dir, "rev-parse", "--symbolic-full-name", "HEAD");
  if (branch !== `refs/heads/${folder.branch}`) return `current branch is ${branch.replace(/^refs\/heads\//, "")}, expected ${folder.branch}`;
  const list = await probe(main, "-c", "core.quotePath=false", "worktree", "list", "--porcelain");
  const registered = list.split(/\r?\n\r?\n/).some((entry) => {
    const [top, ...fields] = entry.split(/\r?\n/);
    if (!top.startsWith("worktree ") || !fields.includes(`branch refs/heads/${folder.branch}`)) return false;
    try { return real(top.slice("worktree ".length)) === recorded; } catch { return false; }
  });
  if (!registered) return "path and branch are not registered together";
}

export type FolderChildState = "none" | "active" | "unknown";

/** Best-effort refresh of a reused folder; failures are launch notes, not launch refusals. */
export async function refreshSessionFolder({ main, folder, childState }: { main: string; folder: SessionFolder; childState: () => Promise<FolderChildState> }): Promise<string | undefined> {
  const notes: string[] = [];
  const note = (text?: string) => [...notes, ...(text ? [text] : [])].join("; ") || undefined;
  const notRecorded = (why: string) => `the folder is not the recorded session folder (${why})`;
  let behind: number | undefined;
  let own: number | undefined;
  const dir = folder.path;
  try {
    const mismatch = await folderMismatch(main, folder);
    if (mismatch) return note(`not updated: ${notRecorded(mismatch)}`);
    const base = await baseOf(main);
    if ("error" in base) return note(`not checked against the base: ${base.error}`);
    if (base.staleNote) notes.push(`fetch failed; compared with the last fetched ${base.base}`);
    const sha = await probe(main, "rev-parse", "--verify", base.base === "HEAD" ? "HEAD" : `refs/remotes/${base.base}^{commit}`);
    const label = base.base === "HEAD"
      ? `the primary checkout's ${await probe(main, "rev-parse", "--abbrev-ref", "HEAD")} at ${await probe(main, "rev-parse", "--short", sha)}`
      : base.base;
    behind = Number(await probe(dir, "rev-list", "--count", `HEAD..${sha}`));
    own = Number(await probe(dir, "rev-list", "--count", `${sha}..HEAD`));
    const dirty = async () => (await probe(dir, "status", "--porcelain", "--untracked-files=normal")) !== "";
    const changed = await dirty();
    if (behind === 0) return note();
    const warn = (why: string) => note(`the session folder is ${behind} commits behind ${label}; not updated: ${why}`);
    const changes = "uncommitted or untracked changes";
    if (changed || own > 0) return warn([...(changed ? [changes] : []), ...(own > 0 ? [`${own} own commits`] : [])].join(", "));
    // Only added paths can be untracked in a clean checkout. -z preserves literal names; a blocking ignored parent is left to merge's own check.
    const incoming = await probe(dir, "diff", "--no-ext-diff", "--name-only", "--diff-filter=A", "--no-renames", "-z", "HEAD", sha, "--");
    for (const p of incoming.split("\0").filter(Boolean)) {
      try {
        const st = fs.lstatSync(path.join(dir, p), { throwIfNoEntry: false });
        if (st && !st.isDirectory()) return warn(`it would overwrite untracked file ${p}`);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOTDIR") throw e;
      }
    }
    const whyChild = (state: FolderChildState) => state === "none" ? null : state === "active" ? "a child run is active" : "child state unknown";
    const why = whyChild(await childState());
    if (why) return warn(why);
    const still = whyChild(await childState());
    if (still) return warn(still);
    // The child-state RPC may wait while the worktree changes. Recheck after it returns.
    const recheck = await folderMismatch(main, folder);
    if (recheck) return warn(notRecorded(recheck));
    if (await dirty()) return warn(changes);
    // Branch merge options can select a different operation entirely (e.g. --squash or --quit).
    const merge = await git(dir, ["-c", `branch.${folder.branch}.mergeOptions=`, "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", sha]);
    if (merge.code !== 0) return warn(merge.err || `git merge exited ${merge.code}`);
    const head = await git(dir, ["--no-optional-locks", "rev-parse", "--verify", "HEAD"]);
    if (head.code !== 0) return warn(`could not verify HEAD after git merge: ${head.err || `git rev-parse exited ${head.code}`}`);
    if (head.out !== sha) return warn(`git merge left HEAD at ${head.out}, not the target ${sha}`);
    return note(`brought up to ${label} (${behind} commits)`);
  } catch (e) {
    const counts = [behind === undefined ? null : `${behind} commits behind`, own === undefined ? null : `${own} own commits`].filter(Boolean).join(", ");
    return note(`not checked against the base: ${(e as Error).message}${counts ? ` (${counts})` : ""}`);
  }
}

/** The one line of the launch result for a launch that runs in the session folder. */
export function folderLine(r: Extract<FolderResult, { ok: true }>): string {
  const head = r.created
    ? `pi-foreman: this session now has its own folder ${r.folder.path} (branch ${r.folder.branch}, from ${r.base}); launches without a cwd run there`
    : `pi-foreman: this launch runs in the session folder ${r.folder.path} (branch ${r.folder.branch})`;
  return `${head}. Use it as the directory of your own git commands and pass it as cwd to pr_create (the PR tools are not redirected).${r.created && r.dirty ? " The primary checkout has uncommitted changes; they are not in the session folder." : ""}${r.created && r.ahead > 0 ? ` The primary checkout has ${r.ahead} local commit${r.ahead === 1 ? "" : "s"} not on ${r.base}; ${r.ahead === 1 ? "it is" : "they are"} not in the session folder.` : ""}${r.staleNote ? ` Note: ${r.staleNote}.` : ""}`;
}
