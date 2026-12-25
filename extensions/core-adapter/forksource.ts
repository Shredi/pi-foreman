// What the source of a fork has that a pinned commit lacks: asks GitHub for the parent repository, the commits and the stable releases.
// The same rules are in scripts/foreman_update_check.py. No fetch, file or process access of its own: the caller hands in `get`.
import { isSandboxRefusal } from "./hookio.ts";
import { isRefName } from "./pkgfeed.ts";

export const GITHUB_API = "https://api.github.com";
export const SOURCE_CALL_MS = 10_000;
/** All source questions of one run share this: Pi stops the bundled check after 60 s and it prints only at the end. */
export const SOURCE_BUDGET_MS = 20_000;
const LISTED = 30;
const COMPARED = 5;

export const NOT_GITHUB = "not a GitHub address";
export const NO_COMMIT = "the pin names no commit";
export const NOT_FORK = "not a fork on GitHub";
const NO_ANSWER = "no answer";
const UNEXPECTED = "unexpected answer";
const REASONS = ["rate limited", NO_ANSWER, UNEXPECTED, NOT_FORK, NOT_GITHUB, NO_COMMIT];

export interface GitHubAnswer {
  status: number;
  /** The `x-ratelimit-remaining` header. */
  remaining: string | null;
  /** Null when the body is not UTF-8. */
  body: string | null;
}
/** `path` below the API base. Every thrown error but a sandbox refusal reads as "no answer". */
export type Get = (path: string, timeoutMs: number) => Promise<GitHubAnswer>;
export interface Budget {
  /** Milliseconds left for the source calls of this run. */
  left: number;
  now: () => number;
}
export const sourceBudget = (now: () => number = () => performance.now()): Budget => ({ left: SOURCE_BUDGET_MS, now });

export interface SourceRelease {
  version: string;
  published: string | null;
  url: string;
}
export interface SourceResult {
  fork: string | null;
  commit: string | null;
  repo: string | null;
  branch: string | null;
  newCommits: number | null;
  releases: SourceRelease[];
  releasesListed: number | null;
  stableListed: number | null;
  url: string | null;
  error: string | null;
  releasesError: string | null;
}

/** `get` over the caller's fetch. */
export function githubGet(request: typeof fetch): Get {
  return async (path, timeoutMs) => {
    const response = await request(GITHUB_API + path, { headers: { Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(Math.ceil(timeoutMs)) });
    const { status } = response;
    const remaining = response.headers.get("x-ratelimit-remaining");
    if (status !== 200) {
      await response.body?.cancel().catch(() => {});
      return { status, remaining, body: null };
    }
    const bytes = await response.arrayBuffer();
    try {
      return { status, remaining, body: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
    } catch {
      return { status, remaining, body: null };
    }
  };
}

const REPO = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
const isRepo = (v: unknown): v is string => typeof v === "string" && REPO.test(v);
const isRef = (v: unknown): v is string => isRefName(v) && !v.includes("..") && v.split("/").every((part) => part !== "" && part !== ".");
const isPinCommit = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{7,40}$/.test(v);
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const ADDRESS = /^(?:github:|git\+https:\/\/github\.com\/|git\+ssh:\/\/git@github\.com\/|https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/;

/** `owner/name` of a github.com address, or null. */
export function githubRepo(address: string): string | null {
  const repo = ADDRESS.exec(address)?.[1];
  return isRepo(repo) ? repo : null;
}

const compareRange = (commit: string, repo: string, ref: string): string => `${commit}...${repo.replace("/", ":")}:${encodeURIComponent(ref)}`;
const compareUrl = (fork: string, commit: string, repo: string, branch: string): string => `https://github.com/${fork}/compare/${compareRange(commit, repo, branch)}`;
const releaseUrl = (repo: string, tag: string): string => `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`;

type Asked = { data: unknown } | { reason: string };
async function ask(path: string, get: Get, budget: Budget): Promise<Asked> {
  if (budget.left <= 0) return { reason: NO_ANSWER };
  const started = budget.now();
  let answer: GitHubAnswer;
  try {
    answer = await get(path, Math.min(SOURCE_CALL_MS, budget.left));
  } catch (e) {
    if (isSandboxRefusal(e)) throw e;
    return { reason: NO_ANSWER };
  } finally {
    budget.left -= budget.now() - started;
  }
  if (answer.status === 429 || (answer.status === 403 && answer.remaining === "0")) return { reason: "rate limited" };
  if (answer.status !== 200) return { reason: `HTTP ${answer.status}` };
  try {
    return answer.body === null ? { reason: UNEXPECTED } : { data: JSON.parse(answer.body) as unknown };
  } catch {
    return { reason: UNEXPECTED };
  }
}

/** The commits of `repo`'s `ref` that the fork's `commit` lacks. */
async function aheadBy(fork: string, commit: string, repo: string, ref: string, get: Get, budget: Budget): Promise<number | { reason: string }> {
  // page 2 leaves the file patches out
  const r = await ask(`/repos/${fork}/compare/${compareRange(commit, repo, ref)}?per_page=1&page=2`, get, budget);
  if ("reason" in r) return r;
  const n = isObject(r.data) ? r.data.ahead_by : undefined;
  return isCount(n) ? n : { reason: UNEXPECTED };
}

type Releases = Pick<SourceResult, "releases" | "releasesListed" | "stableListed">;
async function missingReleases(fork: string, commit: string, repo: string, get: Get, budget: Budget): Promise<Releases | { reason: string }> {
  const r = await ask(`/repos/${repo}/releases?per_page=${LISTED}`, get, budget);
  if ("reason" in r) return r;
  const list = r.data;
  if (!Array.isArray(list) || !list.every((e) => isObject(e) && typeof e.draft === "boolean" && typeof e.prerelease === "boolean")) return { reason: UNEXPECTED };
  const listed = (list as Record<string, unknown>[]).slice(0, LISTED);
  const stable = listed.filter((e) => !e.draft && !e.prerelease);
  const newest = stable.slice(0, COMPARED);
  if (!newest.every((e) => isRef(e.tag_name))) return { reason: UNEXPECTED };
  const releases: SourceRelease[] = [];
  for (const e of newest) {
    const version = e.tag_name as string;
    const n = await aheadBy(fork, commit, repo, version, get, budget);
    if (typeof n !== "number") return n;
    if (n === 0) break;
    const published = typeof e.published_at === "string" ? /^[0-9]{4}-[0-9]{2}-[0-9]{2}/.exec(e.published_at)?.[0] ?? null : null;
    releases.push({ version, published, url: releaseUrl(repo, version) });
  }
  return { releases, releasesListed: listed.length, stableListed: stable.length };
}

export async function askSource(address: string, commit: string, get: Get, budget: Budget): Promise<SourceResult> {
  const fork = githubRepo(address);
  const result: SourceResult = {
    fork, commit: isPinCommit(commit) ? commit : null, repo: null, branch: null, newCommits: null,
    releases: [], releasesListed: null, stableListed: null, url: null, error: null, releasesError: null,
  };
  const failed = (error: string): SourceResult => ({ ...result, error });
  if (!fork) return failed(NOT_GITHUB);
  if (!result.commit) return failed(NO_COMMIT);
  const first = await ask(`/repos/${fork}`, get, budget);
  if ("reason" in first) return failed(first.reason);
  const doc = first.data;
  if (!isObject(doc) || typeof doc.fork !== "boolean") return failed(UNEXPECTED);
  if (!doc.fork) return failed(NOT_FORK);
  const parent = doc.parent;
  if (!isObject(parent) || !isRepo(parent.full_name) || !isRef(parent.default_branch)) return failed(UNEXPECTED);
  const repo = (result.repo = parent.full_name);
  const branch = (result.branch = parent.default_branch);
  const n = await aheadBy(fork, result.commit, repo, branch, get, budget);
  if (typeof n !== "number") return failed(n.reason);
  result.newCommits = n;
  result.url = compareUrl(fork, result.commit, repo, branch);
  const releases = await missingReleases(fork, result.commit, repo, get, budget);
  return "reason" in releases ? { ...result, releasesError: releases.reason } : { ...result, ...releases };
}

const plural = (n: number, word: string): string => `${n} new ${word}${n === 1 ? "" : "s"}`;
/** The commit fact; only for a result without `error`. */
export function commitsText(s: SourceResult): string {
  return s.newCommits ? `${plural(s.newCommits, "commit")} on ${s.branch}` : `no new commits on ${s.branch}`;
}
/** The release fact; only for a result without `error`. */
export function releasesText(s: SourceResult): string {
  if (s.releasesError) return `releases not checked (${s.releasesError})`;
  const n = s.releases.length;
  if (n) {
    const more = n === COMPARED && ((s.stableListed ?? 0) > COMPARED || s.releasesListed === LISTED);
    return `${more ? "at least " : ""}${plural(n, "release")}: ${s.releases.map((r) => `${r.version} (${r.published ?? "?"})`).join(", ")}`;
  }
  if (s.releasesListed === 0) return "the source has no GitHub releases";
  return s.stableListed === 0 ? `no stable GitHub release among the newest ${LISTED}` : "no new GitHub release";
}

/** A stored result with every field checked again, or null. */
export function readSource(v: unknown): SourceResult | null {
  if (!isObject(v)) return null;
  const { fork, commit, repo, branch, newCommits, releases, releasesListed, stableListed, url, error, releasesError } = v;
  const reason = (x: unknown): x is string | null => x === null || (typeof x === "string" && (REASONS.includes(x) || /^HTTP [0-9]{3}$/.test(x)));
  const listed = (x: unknown): x is number | null => x === null || (isCount(x) && x <= LISTED);
  if (!isRepo(fork) || !isPinCommit(commit) || !reason(error) || !reason(releasesError) || !listed(releasesListed) || !listed(stableListed)) return null;
  if (repo === null ? branch !== null || error === null : !isRepo(repo) || !isRef(branch)) return null;
  if (error === null ? !isCount(newCommits) : newCommits !== null) return null;
  if (url !== (newCommits === null ? null : compareUrl(fork, commit, repo as string, branch as string))) return null;
  if (error === null && releasesError === null && (releasesListed === null || stableListed === null)) return null;
  if (!Array.isArray(releases) || releases.length > COMPARED) return null;
  const read: SourceRelease[] = [];
  for (const r of releases) {
    if (!isObject(r) || !isRef(r.version) || repo === null || r.url !== releaseUrl(repo as string, r.version)) return null;
    if (r.published !== null && !(typeof r.published === "string" && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(r.published))) return null;
    read.push({ version: r.version, published: r.published, url: r.url as string });
  }
  return {
    fork, commit, repo: repo as string | null, branch: branch as string | null, newCommits: newCommits as number | null,
    releases: read, releasesListed, stableListed, url: url as string | null, error, releasesError,
  };
}
