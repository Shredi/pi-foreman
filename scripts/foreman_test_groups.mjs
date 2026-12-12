// Test group map (measuring only): the shared parts of the test runner (scripts/foreman_test_run.mjs) and the adapter (PR watch miss records, the cause tool).
// A repository may hold .agents/foreman-test-groups.json: groups {name, command, inputs} and optional selectAll patterns. The harness records which groups a smaller
// run would have picked for the changed paths of a branch; nothing is skipped. See docs/tools.md "Test group map (measuring only)".
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** The map's path below the repository top level. */
export const MAP_FILE = ".agents/foreman-test-groups.json";
export const MAP_MAX_BYTES = 256 * 1024;
export const MAX_GROUPS = 200;
const MAX_PATTERN = 500;
/** At most this many changed paths go into a record; the total count goes beside them. */
export const PATHS_KEPT = 100;
/** A recorded path is cut to this many characters (then a `…`). */
export const PATH_CUT = 300;
/** `maxBuffer` of every git call that lists paths. */
export const GIT_MAX_BUFFER = 16 * 1024 * 1024;
/** The shared time budget of the git calls of one record (ms). */
export const GIT_BUDGET_MS = 10_000;

/**
 * A git callback: runs `git <args>` and answers its stdout, or null on any failure.
 * @typedef {(args: string[]) => Promise<string | null>} Git
 */

/** A pattern as matched: `\` become `/`, leading `./`, empty and `.` segments and trailing slashes are dropped. */
export function normalizePattern(p) {
  return String(p)
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s !== "" && s !== ".")
    .join("/");
}

/** One path segment against one pattern segment (`*` any run of characters, `?` one character; everything else literal). Linear-ish: it backtracks to the last `*` only. */
function segMatch(pat, seg) {
  let p = 0;
  let s = 0;
  let star = -1;
  let mark = 0;
  while (s < seg.length) {
    if (p < pat.length && (pat[p] === "?" || (pat[p] !== "*" && pat[p] === seg[s]))) {
      p++;
      s++;
    } else if (p < pat.length && pat[p] === "*") {
      star = p++;
      mark = s;
    } else if (star >= 0) {
      p = star + 1;
      s = ++mark;
    } else return false;
  }
  while (p < pat.length && pat[p] === "*") p++;
  return p === pat.length;
}

/** A pattern split once: `{ lit, parts }` (`lit`: no `*` or `?`, then `parts` are the literal segments; else `parts` are the segments with runs of `**` merged) or null for an empty pattern. */
function compilePattern(pattern) {
  const pat = normalizePattern(pattern);
  if (pat === "") return null;
  const ps = pat.split("/");
  if (!/[*?]/.test(pat)) return { lit: true, parts: ps };
  const parts = [];
  for (const s of ps) if (!(s === "**" && parts[parts.length - 1] === "**")) parts.push(s);
  return { lit: false, parts };
}

/** The non-empty segments of a repository-relative path. */
const segsOf = (file) => String(file).split("/").filter((s) => s !== "");

/** `compilePattern` result against the segments of one path. */
function matchSegs(c, segs) {
  if (!c) return false;
  const { parts } = c;
  if (c.lit) return parts.length <= segs.length && parts.every((s, i) => s === segs[i]);
  // dp over pattern parts, one row per path segment: cur[i] = the first j path segments match the first i parts
  let cur = Array.from({ length: parts.length + 1 }, () => false);
  cur[0] = true;
  for (let i = 1; i <= parts.length; i++) cur[i] = cur[i - 1] && parts[i - 1] === "**";
  for (let j = 1; j <= segs.length; j++) {
    const next = Array.from({ length: parts.length + 1 }, () => false);
    for (let i = 1; i <= parts.length; i++) {
      next[i] = parts[i - 1] === "**" ? next[i - 1] || cur[i] : cur[i - 1] && segMatch(parts[i - 1], segs[j - 1]);
    }
    cur = next;
  }
  return cur[parts.length];
}

/**
 * Whether `pattern` matches the repository-relative `file` (`/` separators, case-sensitive). `*` matches within one segment, `?` one character of a segment, `**` as a whole segment
 * zero or more segments; a pattern without `*` and `?` matches the path itself and everything below it. No braces, negation or character classes.
 */
export function matchPattern(pattern, file) {
  return matchSegs(compilePattern(pattern), segsOf(file));
}

const NAME = /^[A-Za-z0-9._-]{1,64}$/;
/** The collapsed form of a command line: trimmed, runs of whitespace as one space. */
export const squash = (c) => String(c).trim().replace(/\s+/g, " ");

const bad = (reason) => ({ error: reason });
const patternError = (v, what) => {
  if (typeof v !== "string" || normalizePattern(v) === "") return `${what} must be non-empty strings`;
  if (v.length > MAX_PATTERN) return `${what} has a pattern over ${MAX_PATTERN} characters`;
  return undefined;
};

/** Parses the map text: `{ map: {groups: [{name, command, inputs}], selectAll} }` or `{ error: <reason> }`. Unknown keys are ignored. */
export function parseMap(text) {
  if (typeof text !== "string") return bad("not text");
  if (Buffer.byteLength(text) > MAP_MAX_BYTES) return bad("file larger than 256 KB");
  let o;
  try {
    o = JSON.parse(text);
  } catch {
    return bad("invalid JSON");
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return bad("not a JSON object");
  if (o.version !== 1) return bad("version must be 1");
  if (!Array.isArray(o.groups) || o.groups.length === 0) return bad("groups must be a non-empty array");
  if (o.groups.length > MAX_GROUPS) return bad(`more than ${MAX_GROUPS} groups`);
  const groups = [];
  const seen = new Set();
  for (const [i, g] of o.groups.entries()) {
    if (!g || typeof g !== "object" || Array.isArray(g)) return bad(`group ${i} is not an object`);
    if (typeof g.name !== "string" || !NAME.test(g.name)) return bad(`group ${i} has no valid name`);
    if (seen.has(g.name)) return bad(`group name ${g.name} is not unique`);
    seen.add(g.name);
    if (typeof g.command !== "string" || g.command.trim() === "") return bad(`group ${g.name} has no command`);
    if (!Array.isArray(g.inputs) || g.inputs.length === 0) return bad(`group ${g.name} inputs must be a non-empty array`);
    const err = g.inputs.map((v) => patternError(v, `group ${g.name} inputs`)).find(Boolean);
    if (err) return bad(err);
    groups.push({ name: g.name, command: g.command, inputs: g.inputs.map(String) });
  }
  let selectAll = [];
  if (o.selectAll !== undefined) {
    if (!Array.isArray(o.selectAll)) return bad("selectAll must be an array");
    const err = o.selectAll.map((v) => patternError(v, "selectAll")).find(Boolean);
    if (err) return bad(err);
    selectAll = o.selectAll.map(String);
  }
  return { map: { groups, selectAll } };
}

/** The compiled patterns of a map, made once per map object. */
const compiled = new WeakMap();
function compileMap(map) {
  let c = compiled.get(map);
  if (!c) {
    c = { selectAll: map.selectAll.map(compilePattern), groups: map.groups.map((g) => ({ name: g.name, inputs: g.inputs.map(compilePattern) })) };
    compiled.set(map, c);
  }
  return c;
}

/**
 * What a smaller run would pick for `paths` (record only): every group when a path matches a selectAll pattern, is the map file or is claimed by no group; else the groups
 * whose inputs match. `wouldSelect` is the sorted list of names ([] without a map or without paths); `selectAllBy` up to 5 paths that caused "all", `selectAllReason` that of the first.
 * The patterns are compiled once per map; once every group is picked the scan goes on over the remaining paths for the selectAll record only. `deadline` (absolute ms, optional) is checked before every path and group: past it the
 * answer is `{ wouldSelect: null, selectAllBy: [], selectError: "budget" }`.
 * @param {{ groups: { name: string; inputs: string[] }[]; selectAll: string[] } | null} map
 * @param {string[]} paths
 * @param {number} [deadline]
 * @returns {{ wouldSelect: string[] | null; selectAllBy: string[]; selectAllReason?: string; selectError?: "budget" }}
 */
export function selectGroups(map, paths, deadline) {
  /** @type {ReturnType<typeof selectGroups>} */
  const out = { wouldSelect: [], selectAllBy: [] };
  const budget = () => ({ wouldSelect: null, selectAllBy: [], selectError: /** @type {const} */ ("budget") });
  if (!map) return out;
  const c = compileMap(map);
  const over = () => deadline !== undefined && Date.now() > deadline;
  const picked = new Set();
  let all = false;
  for (const p of paths) {
    if (over()) return budget();
    const segs = segsOf(p);
    let reason;
    if (c.selectAll.some((pat) => matchSegs(pat, segs))) reason = "selectAll";
    else if (p === MAP_FILE) reason = "map";
    else {
      let hit = false;
      for (const g of c.groups) {
        if (over()) return budget();
        if (hit && picked.has(g.name)) continue;
        if (g.inputs.some((pat) => matchSegs(pat, segs))) {
          hit = true;
          picked.add(g.name);
        }
      }
      if (!hit) reason = "unclaimed";
    }
    if (reason) {
      all = true;
      if (out.selectAllBy.length === 0) out.selectAllReason = reason;
      if (out.selectAllBy.length < 5) out.selectAllBy.push(cutPath(p));
    }
  }
  out.wouldSelect = (all ? map.groups.map((g) => g.name) : [...picked]).sort();
  return out;
}

/** The name of the group whose command equals `command` (both squashed), or undefined. */
export function groupOfCommand(map, command) {
  if (!map) return undefined;
  const want = squash(command);
  return map.groups.find((g) => squash(g.command) === want)?.name;
}

/** A recorded path: cut to PATH_CUT characters plus `…`. */
export const cutPath = (p) => (p.length > PATH_CUT ? `${p.slice(0, PATH_CUT)}…` : p);

/** The non-empty NUL-separated parts of git `-z` output. */
export function splitZ(out) {
  return (Buffer.isBuffer(out) ? out.toString("utf8") : String(out ?? "")).split("\0").filter((s) => s !== "");
}

/** {changedPaths (first PATHS_KEPT, each cut), changedTotal} of a sorted path list. */
export function pathsRecord(paths) {
  return { changedPaths: paths.slice(0, PATHS_KEPT).map(cutPath), changedTotal: paths.length };
}

/** Reads the map of the checkout at `top`: {map}, {error} (malformed) or {} (missing). */
export function readMapFile(top) {
  const file = path.join(top, ...MAP_FILE.split("/"));
  let text;
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) return bad("map is a symlink");
    if (!st.isFile()) return {};
    if (st.size > MAP_MAX_BYTES) return bad("file larger than 256 KB");
    text = fs.readFileSync(file, "utf8");
  } catch {
    return {};
  }
  return parseMap(text);
}

/** The directory of the state (lock, history, records): FOREMAN_TEST_LOCK_DIR, else <agent dir>/pi-foreman/state, else the OS temp dir. */
export function testStateDir(env = process.env, homedir = os.homedir()) {
  if (env.FOREMAN_TEST_LOCK_DIR) return env.FOREMAN_TEST_LOCK_DIR;
  let agentDir = env.PI_CODING_AGENT_DIR || path.join(homedir, ".pi", "agent");
  if (agentDir === "~" || agentDir.startsWith("~/") || agentDir.startsWith("~\\")) agentDir = path.join(homedir, agentDir.slice(1));
  agentDir = path.resolve(agentDir);
  return fs.existsSync(agentDir) ? path.join(agentDir, "pi-foreman", "state") : os.tmpdir();
}

/** The real path of `p` as the file system reports it, lower-cased on Windows: the repository key of the test history (`repo`). Falls back to the resolved path. */
export function repoKeyPath(p) {
  let r;
  try {
    r = fs.realpathSync.native(p);
  } catch {
    r = path.resolve(p);
  }
  return process.platform === "win32" ? r.toLowerCase() : r;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Appends one JSON line to `file` (`<stem>.jsonl` in its folder). The whole line is built first and written with one write call on a descriptor opened for append, so lines of
 * concurrent writers do not mix. Over `maxBytes` the file is first renamed to `<stem>-<time>-<pid>[-n].jsonl` and archives beyond the newest `archives` are deleted. Never throws; returns whether it wrote.
 */
export function appendLine(file, obj, { maxBytes, archives, stem = path.basename(file, ".jsonl") }) {
  try {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {}
    if (size > maxBytes) {
      const base = `${stem}-${Date.now().toString(36)}-${process.pid}`;
      // One more than the highest counter already used for this base (bare name = 0), so a freed lower name is never reused.
      const own = new RegExp(`^${escapeRe(base)}(?:-(\\d+))?\\.jsonl$`);
      let top = -1;
      for (const n of fs.readdirSync(dir)) {
        const m = own.exec(n);
        if (m) top = Math.max(top, m[1] === undefined ? 0 : Number(m[1]));
      }
      const target = path.join(dir, top < 0 ? `${base}.jsonl` : `${base}-${top + 1}.jsonl`);
      try {
        fs.renameSync(file, target);
      } catch {}
      // Groups: the base-36 time, the pid, the rotation counter (absent for the first archive of a millisecond).
      const name = new RegExp(`^${escapeRe(stem)}-([a-z0-9]+)-\\d+(?:-(\\d+))?\\.jsonl$`);
      const old = fs
        .readdirSync(dir)
        .filter((n) => name.test(n))
        .map((n) => {
          const m = name.exec(n);
          return { n, time: parseInt(m[1], 36), counter: Number(m[2] ?? 0), t: fs.statSync(path.join(dir, n)).mtimeMs };
        })
        .sort((a, b) => b.time - a.time || b.counter - a.counter || b.t - a.t || (a.n < b.n ? 1 : -1));
      for (const a of old.slice(archives)) fs.rmSync(path.join(dir, a.n), { force: true });
    }
    const buf = Buffer.from(`${JSON.stringify(obj)}\n`);
    const fd = fs.openSync(file, "a");
    try {
      let off = 0;
      while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

/** The parsed rows of `<stem>.jsonl` and its archives in `dir` (newest file last); unreadable files and lines that do not parse are skipped. */
export function readRows(dir, stem) {
  const name = new RegExp(`^${escapeRe(stem)}(-[a-z0-9]+-\\d+(-\\d+)?)?\\.jsonl$`);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => name.test(n));
  } catch {}
  const timed = names.map((n) => {
    let t = 0;
    try {
      t = n === `${stem}.jsonl` ? Number.MAX_SAFE_INTEGER : fs.statSync(path.join(dir, n)).mtimeMs;
    } catch {}
    return { n, t };
  });
  timed.sort((a, b) => a.t - b.t || (a.n < b.n ? -1 : 1));
  const rows = [];
  for (const { n } of timed) {
    let text;
    try {
      text = fs.readFileSync(path.join(dir, n), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const e = JSON.parse(line);
        if (e && typeof e === "object") rows.push(e);
      } catch {}
    }
  }
  return rows;
}

/**
 * The merge-base of `tip` with the PR base branch: the configured `baseBranch` (safety.ops.baseBranch), else the remote's default branch (`refs/remotes/<remote>/HEAD`), the rule of
 * scripts/pr_ops.py `_resolve_base`. The merge-base is taken against the remote-tracking ref when it exists, else against the local branch. `git` runs in the checkout.
 * @param {Git} git
 * @param {string | null} baseBranch
 * @param {string} tip a commit or `HEAD`
 * @returns {Promise<{ sha: string; ref: string } | null>} the merge-base commit and the base ref it was taken against, or null when nothing resolves
 */
export async function mergeBaseAt(git, baseBranch, tip) {
  const branch = ((await git(["symbolic-ref", "--quiet", "--short", "HEAD"])) ?? "").trim();
  let remote = branch ? ((await git(["config", "--get", `branch.${branch}.remote`])) ?? "").trim() : "";
  if (!remote || remote === "." || remote.startsWith("-") || !/^[A-Za-z0-9._/-]+$/.test(remote)) remote = "origin";
  let base = null;
  const conf = typeof baseBranch === "string" ? baseBranch.trim() : "";
  if (conf) {
    base = conf;
    for (const pre of ["refs/heads/", `refs/remotes/${remote}/`, `${remote}/`]) {
      if (conf.startsWith(pre)) {
        base = conf.slice(pre.length);
        break;
      }
    }
  } else {
    const head = ((await git(["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`])) ?? "").trim();
    if (head) base = head.startsWith(`${remote}/`) ? head.slice(remote.length + 1) : head;
  }
  if (!base || base.startsWith("-")) return null;
  for (const [ref, name] of [
    [`refs/remotes/${remote}/${base}`, `${remote}/${base}`],
    [`refs/heads/${base}`, base],
  ]) {
    const mb = ((await git(["merge-base", tip, ref])) ?? "").trim().toLowerCase();
    if (/^[0-9a-f]{40,64}$/.test(mb)) return { sha: mb, ref: name };
  }
  return null;
}

const DIFF = ["diff", "--name-only", "-z", "--no-renames", "--no-relative"];

/**
 * The files the working copy differs in from the base branch: committed and working-tree changes of tracked files since the merge-base (`git diff <mb>`), plus untracked files git
 * does not ignore; without a merge-base only the working-tree part (against HEAD). `git` runs at the checkout's top level, so paths are relative to it.
 * @param {Git} git
 * @param {string | null} baseBranch
 * @returns {Promise<{ paths: string[]; dirty: boolean; mergeBase: string | null; base: string | null } | { error: string }>} sorted paths; `dirty`: the working tree differs from HEAD
 */
export async function changedFromBase(git, baseBranch) {
  const mb = await mergeBaseAt(git, baseBranch, "HEAD");
  const tracked = await git([...DIFF, mb ? mb.sha : "HEAD"]);
  if (tracked === null) return { error: "git diff failed" };
  const untracked = await git(["ls-files", "--others", "--exclude-standard", "-z"]);
  if (untracked === null) return { error: "git ls-files failed" };
  const loose = splitZ(untracked);
  let dirty = loose.length > 0;
  if (!dirty) {
    const wt = mb ? await git([...DIFF, "HEAD"]) : tracked;
    if (wt === null) return { error: "git diff failed" };
    dirty = splitZ(wt).length > 0;
  }
  const paths = [...new Set([...splitZ(tracked), ...loose])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { paths, dirty, mergeBase: mb ? mb.sha : null, base: mb ? mb.ref : null };
}
