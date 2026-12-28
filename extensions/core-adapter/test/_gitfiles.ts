// Test-only reader: equality with gitask is pinned for the contract's repository states under the test preload.
// Time limits, failed starts, PATH shims and user/system Git config that shapes a repository are outside that
// promise; tests exercising them use "real".
import fs from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";
import type { GitAnswer } from "../gitask.ts";
import { GIT_HOUSEKEEPING_OFF } from "./_git-housekeeping.mjs";

const answered = new Set(["topLevel", "gitDirs", "commonDir", "superproject", "branch", "head", "commit", "tree",
  "mergeHead", "remoteHead", "originUrl", "remoteUrls", "remoteNames"]);
const sha1 = /^[0-9a-f]{40}$/i;
const ok = (out: string): GitAnswer => ({ ok: true, out });
const miss = (status = 1): GitAnswer => ({ ok: false, status });
const gitPath = (s: string) => s.split(path.sep).join("/");
const exists = (p: string) => fs.statSync(p, { throwIfNoEntry: false }) !== undefined;

function supportsGitEnv(): boolean {
  const config = new Map<string, string | undefined>();
  for (const raw of Object.keys(process.env)) {
    const key = process.platform === "win32" ? raw.toUpperCase() : raw;
    if (!key.startsWith("GIT_")) continue;
    // Author/committer identity and dates affect new objects, not queries of existing ones.
    if (key.startsWith("GIT_AUTHOR_") || key.startsWith("GIT_COMMITTER_")) continue;
    // The test runner keeps the launched child's no-prompt setting. These questions never authenticate.
    if (key === "GIT_TERMINAL_PROMPT" && process.env[raw] === "0") continue;
    if (!key.startsWith("GIT_CONFIG_")) return false;
    config.set(key, process.env[raw]);
  }
  if (!config.size) return true;
  const count = config.get("GIT_CONFIG_COUNT");
  const n = Number(count);
  if (!Number.isSafeInteger(n) || n < 0 || count !== String(n) || config.size !== 2 * n + 1) return false;
  for (let i = 0; i < n; i++) {
    const key = config.get(`GIT_CONFIG_KEY_${i}`);
    const value = config.get(`GIT_CONFIG_VALUE_${i}`);
    // The preload disables background housekeeping. Adapter startup also disables the
    // index's FS monitor and the ext transport; answered questions use neither.
    if (GIT_HOUSEKEEPING_OFF.some(([k, v]) => k === key && v === value)) continue;
    if ((key === "core.fsmonitor" && value === "false") || (key === "protocol.ext.allow" && value === "never")) continue;
    return false;
  }
  return true;
}

function readIfPresent(file: string): string | undefined {
  try { return fs.readFileSync(file, "utf8"); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
    return undefined;
  }
}

function line(text: string | undefined): string | undefined {
  if (!text?.endsWith("\n")) return undefined;
  const value = text.replace(/\r?\n$/, "");
  return value && !/[\r\n\0\uFFFD]/.test(value) ? value : undefined;
}

function validRef(name: string): boolean {
  return !name.includes("..") && !name.includes("@{") && !/[\x00-\x20\x7f~^:?*[\\\uFFFD]/.test(name) &&
    !name.endsWith(".") && name.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"));
}
const worktreeRef = (ref: string) => /^refs\/(?:worktree|bisect|rewritten)\//.test(ref);

// Only the simple, single-line config syntax written by the fixtures. Unknown syntax goes to Git.
function configOf(file: string): { remote: boolean } | null {
  let section = "";
  let remote = false;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const text = raw.trim();
    if (!text || text.startsWith("#") || text.startsWith(";")) continue;
    const header = /^\[([a-z0-9-]+)(?:\.[a-z0-9.-]+|\s+"(?:[^"\\\0]|\\["\\])*")?\]\s*(?:[#;].*)?$/i.exec(text);
    if (header) {
      section = header[1].toLowerCase();
      if (section === "include" || section === "includeif" || section === "extensions") return null;
      if (section === "remote") remote = true;
      continue;
    }
    const entry = /^([a-z][a-z0-9-]*)\s*(?:=\s*((?:[^"\\#;\0]|\\["\\ntb]|"(?:[^"\\\0]|\\["\\ntb])*")*))?\s*(?:[#;].*)?$/i.exec(text);
    if (!entry || !section) return null;
    const key = entry[1].toLowerCase();
    if (section === "core" && (key === "worktree" || (key === "bare" && entry[2]?.trim().toLowerCase() !== "false"))) return null;
  }
  return { remote };
}

type Repo = { top: string; dir: string; common: string };
function looksLikeGitDir(dir: string): boolean {
  return fs.lstatSync(path.join(dir, "HEAD"), { throwIfNoEntry: false }) !== undefined &&
    (exists(path.join(dir, "objects")) || exists(path.join(dir, "commondir")));
}

function findRepo(cwd: string): Repo | null {
  if (!fs.statSync(cwd).isDirectory()) return null;
  for (let top = cwd; ; top = path.dirname(top)) {
    // Do not continue into a surrounding checkout from inside a Git directory.
    if (path.basename(top) === ".git" || looksLikeGitDir(top)) return null;
    const dotGit = path.join(top, ".git");
    const stat = fs.lstatSync(dotGit, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      return exists(path.join(dotGit, "commondir")) ? null : { top, dir: dotGit, common: dotGit };
    }
    if (stat?.isFile()) {
      const pointer = line(fs.readFileSync(dotGit, "utf8"));
      if (!pointer?.startsWith("gitdir: ") || pointer.length === 8) return null;
      const dir = fs.realpathSync.native(path.resolve(top, pointer.slice(8)));
      const target = line(readIfPresent(path.join(dir, "commondir")));
      if (!target) return null; // Not a linked worktree (e.g. a submodule).
      const common = fs.realpathSync.native(path.resolve(dir, target));
      const backlink = line(readIfPresent(path.join(dir, "gitdir")));
      if (!backlink || fs.realpathSync.native(path.resolve(dir, backlink)) !== dotGit || dir === common) return null;
      return { top, dir, common };
    }
    if (stat || path.dirname(top) === top) return null;
  }
}

function enclosingGitDir(top: string): boolean {
  for (let dir = top; dir !== path.dirname(dir); ) {
    dir = path.dirname(dir);
    // Git runs ls-files from the parent, which can read even a bare repo's index.
    if (exists(path.join(dir, ".git")) || looksLikeGitDir(dir)) return true;
  }
  return false;
}

function readRefFile(file: string): string | undefined {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return undefined;
    // Git treats a refs/... link target as a symref, even if the filesystem link is dangling.
    // Count the link as present but do not parse it as a loose ref line.
    return stat.isSymbolicLink() ? "" : fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw e;
  }
}

function looseRef(repo: Repo, name: string): string | undefined {
  return readRefFile(path.join(name.startsWith("refs/") && !worktreeRef(name) ? repo.common : repo.dir, name));
}

// The spellings Git's DWIM lookup can consider, for a supported name with no revision syntax.
function matchingRefs(repo: Repo, name: string): { name: string; text: string }[] {
  const matches = [];
  for (const ref of [name, `refs/${name}`, `refs/tags/${name}`, `refs/heads/${name}`, `refs/remotes/${name}`, `refs/remotes/${name}/HEAD`]) {
    const text = looseRef(repo, ref);
    if (text !== undefined) matches.push({ name: ref, text });
  }
  return matches;
}

function commitTree(common: string, sha: string): string | null {
  // With a replacement, the loose object named by the question is not the one Git reads.
  const replacement = `refs/replace/${sha}`;
  if (exists(path.join(common, replacement)) || readIfPresent(path.join(common, "packed-refs"))?.split("\n").some((l) => l.trimEnd().endsWith(` ${replacement}`))) return null;
  const inflated = inflateSync(fs.readFileSync(path.join(common, "objects", sha.slice(0, 2), sha.slice(2))));
  const nul = inflated.indexOf(0);
  if (nul < 0 || inflated.subarray(0, nul).toString() !== `commit ${inflated.length - nul - 1}`) return null;
  return /^tree ([0-9a-f]{40})\n/.exec(inflated.subarray(nul + 1, nul + 47).toString())?.[1] ?? null;
}

export function answerFromFiles(question: string, cwd: string, arg?: string): GitAnswer | null {
  if (!answered.has(question) || !supportsGitEnv()) return null;
  try {
    const current = fs.realpathSync.native(cwd);
    const repo = findRepo(current);
    if (!repo || !fs.statSync(path.join(repo.common, "objects")).isDirectory() || !fs.statSync(path.join(repo.common, "refs")).isDirectory()) return null;
    const config = configOf(path.join(repo.common, "config"));
    if (!config) return null;
    const headFile = path.join(repo.dir, "HEAD");
    const initial = readRefFile(headFile);
    const head = line(initial);
    if (!head) return null;
    const attached = head.startsWith("ref: refs/heads/");
    const ref = attached ? head.slice(5) : undefined;
    if (ref && !validRef(ref)) return null;
    const oid = ref ? line(looseRef(repo, ref)) : head;
    if (!oid || !sha1.test(oid)) return null; // Unborn, packed or otherwise unsupported HEAD.
    const answer = readAnswer(question, arg, current, repo, config.remote, ref, oid.toLowerCase());
    return answer !== null && readRefFile(headFile) === initial ? answer : null;
  } catch {
    // Unreadable, missing and malformed files all go to Git itself.
    return null;
  }
}

function readAnswer(question: string, arg: string | undefined, cwd: string, repo: Repo, remote: boolean, headRef: string | undefined, oid: string): GitAnswer | null {
  const packed = () => exists(path.join(repo.common, "packed-refs"));
  switch (question) {
    case "topLevel": return ok(`${gitPath(repo.top)}\n`);
    case "gitDirs": return ok(`${gitPath(repo.dir)}\n${gitPath(repo.common)}\n`);
    case "commonDir": return ok(`${gitPath(repo.dir === repo.common ? path.relative(cwd, repo.common) : repo.common)}\n`);
    case "superproject": return enclosingGitDir(repo.top) ? null : ok("");
    case "branch": {
      if (!headRef) return miss();
      const name = headRef.slice("refs/heads/".length);
      const matches = matchingRefs(repo, name);
      return !packed() && matches.length === 1 && matches[0].name === headRef ? ok(`${name}\n`) : null;
    }
    case "head": return ok(`${oid}\n`);
    case "mergeHead": return !packed() && matchingRefs(repo, "MERGE_HEAD").length === 0 ? miss() : null;
    case "remoteHead": return !packed() && looseRef(repo, "refs/remotes/origin/HEAD") === undefined ? miss() : null;
    case "originUrl":
    case "remoteUrls":
    case "remoteNames": {
      if (remote || ["remotes", "branches"].some((name) => {
        const dir = path.join(repo.common, name);
        return exists(dir) && fs.readdirSync(dir).length > 0;
      })) return null;
      return question === "originUrl" ? miss(2) : ok("");
    }
    case "tree": {
      if (!arg || !sha1.test(arg)) return null;
      const tree = commitTree(repo.common, arg.toLowerCase());
      return tree ? ok(`${tree}\n`) : null;
    }
    case "commit": {
      if (!arg) return null;
      let sha: string | undefined;
      if (arg === "HEAD") sha = oid;
      else if (sha1.test(arg)) sha = arg;
      else {
        if (arg === "@" || arg.startsWith("-") || !validRef(arg) || worktreeRef(arg) || packed()) return null;
        const matches = matchingRefs(repo, arg);
        if (matches.length === 0) return arg.startsWith("refs/") ? miss() : null;
        if (matches.length !== 1 || (arg.startsWith("refs/") ? matches[0].name !== arg : matches[0].name !== `refs/heads/${arg}`)) return null;
        sha = line(matches[0].text);
      }
      if (!sha || !sha1.test(sha)) return null;
      sha = sha.toLowerCase();
      return commitTree(repo.common, sha) ? ok(`${sha}\n`) : null;
    }
    default: return null;
  }
}
