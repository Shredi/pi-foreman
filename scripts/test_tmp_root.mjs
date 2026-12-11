// Per-run temp root for test runs: every temp dir of a run lands in one `pf-run-*` dir that the run removes at its end,
// and a start sweep removes old `pf-*` leftovers of crashed runs. Node only, no deps; the preloads and the runner share it.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const RUN_PREFIX = "pf-run-";
const DAY_MS = 24 * 60 * 60 * 1000;
const SWEEP_CAP = 2000;
const SWEEP_BUDGET_MS = 5000;
/** Persistent cache of scripts/foreman_review_bench.py; never swept. */
const KEEP = new Set(["pf-rb-work"]);

/** The cache base `mkTestTmp` (extensions/core-adapter/test/_tmpbase.ts) falls back to. */
export function cacheBase() {
  return path.join(os.homedir(), ".cache", "pi-foreman-tests");
}

/** The base for run roots: os.tmpdir() (read before any override), or the cache base when it is under literal /tmp or on win32. */
export function realTmpBase() {
  const t = os.tmpdir();
  const underTmp = (() => {
    const r = path.resolve(t);
    return r === "/tmp" || r.startsWith("/tmp/");
  })();
  if (process.platform === "win32" || underTmp) return cacheBase();
  return t;
}

/** Creates `<base>/pf-run-XXXXXX`; returns { root, env } where env is the variables to merge into a child's env. */
export function createRunRoot(base = realTmpBase()) {
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, RUN_PREFIX));
  const env = { FOREMAN_TEST_TMP_ROOT: root, PI_FOREMAN_TEST_TMP: root };
  // On win32 the test helpers treat the system temp dir as special, so only the helper variables are set there.
  if (process.platform !== "win32") Object.assign(env, { TMPDIR: root, TMP: root, TEMP: root });
  return { root, env };
}

const OWNER_FILE = ".owner";

/** Writes `<root>/.owner` {pid, started} so a later sweep can tell a dead run's root from a live one. Never throws. */
export function writeOwner(root, pid = process.pid) {
  try {
    fs.writeFileSync(path.join(root, OWNER_FILE), JSON.stringify({ pid, started: Date.now() }));
  } catch {}
}

/** Whether the owner of a run root is gone: the owner file names a pid that does not exist (ESRCH; EPERM counts as alive). No owner file or a bad one: false. */
function ownerDead(root) {
  let pid;
  try {
    pid = JSON.parse(fs.readFileSync(path.join(root, OWNER_FILE), "utf8")).pid;
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return e?.code === "ESRCH";
  }
}

/** Caches that Node and tools create on purpose in TMPDIR; not a test leak. */
const TOOL_CACHES = new Set(["node-compile-cache", "jiti"]);
/** tsx keeps `tsx-<uid>`. */
const isToolCache = (n) => n === OWNER_FILE || TOOL_CACHES.has(n) || /^tsx-\d+$/.test(n);

/** Top-level entry names of a run root (for the end warning), tool caches left out; [] when it is gone. */
export function leftovers(root) {
  try {
    return fs.readdirSync(root).filter((n) => !isToolCache(n));
  } catch {
    return [];
  }
}

/**
 * Makes a tree removable: lstat walk (a symlink is never followed and never chmodded, nor is its target); a folder gets mode|0o700
 * before it is read; on win32 a file gets 0o666 (clears the read-only attribute) unless it has more than one hard link, because
 * the chmod would change the linked file outside the tree. Errors per entry are ignored. `io` is injectable for tests.
 */
export function makeRemovable(p, { io = fs, platform = process.platform } = {}) {
  let st;
  try {
    st = io.lstatSync(p);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    try {
      io.chmodSync(p, (st.mode & 0o7777) | 0o700);
    } catch {}
    let names = [];
    try {
      names = io.readdirSync(p);
    } catch {}
    for (const n of names) makeRemovable(path.join(p, n), { io, platform });
  } else if (platform === "win32" && st.nlink <= 1) {
    try {
      io.chmodSync(p, 0o666);
    } catch {}
  }
}

/** Removes a tree; on a failure makes it removable (makeRemovable) and retries once. Never throws; { removed, code? }. */
export function removeTree(p, { io = fs, platform = process.platform, maxRetries = platform === "win32" ? 20 : 4, retryDelay = 250 } = {}) {
  const attempt = (retries) => io.rmSync(p, { recursive: true, force: true, maxRetries: retries, retryDelay });
  // the first try does not wait on POSIX: a folder without write permission fails at once and is fixed by the walk below
  try {
    attempt(platform === "win32" ? maxRetries : 0);
    return { removed: true };
  } catch {}
  makeRemovable(p, { io, platform });
  try {
    attempt(maxRetries);
    return { removed: true };
  } catch (e) {
    return { removed: false, code: e?.code ?? "UNKNOWN" };
  }
}

/** Removes a run root with the chmod-retry of removeTree. Never throws; returns { removed, code? }. */
export function removeRunRoot(root) {
  return removeTree(root);
}

/**
 * Sets up a run root for this process unless FOREMAN_TEST_TMP_ROOT is already set (then returns undefined and removes nothing).
 * Sets the env on `env` (process.env by default) and registers removal on exit. For the preloads and direct runs; never sweeps
 * (a preload runs once per test file process on Node 26, the sweep belongs to the runner only).
 */
export function ownRunRoot({ env = process.env } = {}) {
  if (env.FOREMAN_TEST_TMP_ROOT) return undefined;
  const { root, env: add } = createRunRoot(realTmpBase());
  Object.assign(env, add);
  process.on("exit", () => removeRunRoot(root));
  return root;
}

/** The bases a start sweep covers. */
export function sweepBases() {
  return [...new Set([os.tmpdir(), cacheBase()])];
}

/**
 * Removes old `pf-*` entries at the top level of each base: lstat (symlinks are removed as links, never followed), mtime older
 * than maxAgeMs, owned by the current user where getuid exists. Stops after `cap` removals or the time budget; errors per entry are ignored.
 */
export function sweepStale({ bases = sweepBases(), now = Date.now(), maxAgeMs = DAY_MS, cap = SWEEP_CAP, budgetMs = SWEEP_BUDGET_MS } = {}) {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const t0 = Date.now();
  const result = { removed: 0, scanned: 0 };
  for (const base of bases) {
    let names;
    try {
      names = fs.readdirSync(base);
    } catch {
      continue;
    }
    for (const name of names) {
      if (result.removed >= cap || Date.now() - t0 > budgetMs) return result;
      if (!name.startsWith("pf-") || KEEP.has(name)) continue;
      result.scanned++;
      const p = path.join(base, name);
      try {
        const st = fs.lstatSync(p);
        if (uid !== undefined && st.uid !== uid) continue;
        const own = process.env.FOREMAN_TEST_TMP_ROOT && path.resolve(process.env.FOREMAN_TEST_TMP_ROOT) === path.resolve(p);
        if (now - st.mtimeMs <= maxAgeMs && (own || !name.startsWith(RUN_PREFIX) || !st.isDirectory() || !ownerDead(p))) continue;
        if (removeTree(p, { maxRetries: process.platform === "win32" ? 20 : 0 }).removed) result.removed++;
      } catch {}
    }
  }
  return result;
}
