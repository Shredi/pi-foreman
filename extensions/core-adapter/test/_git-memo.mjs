// Test-side memory for git answers, loaded by _hermetic-env.mjs right after _spawn-count.mjs. The first ask of a read-only question starts
// real git; the same question on an unchanged repository is answered from memory. When in doubt a call goes through unchanged: a missed
// saving is fine, a wrong answer is not. Hits neither start a child nor add to either tally in _spawn-count.mjs.
// Remembered: questions about the layout, refs, remotes and settings of a repository, and git's refusal outside one. Never: anything that
// reads the work tree or the index of a repository (`status`, `ls-files`, `diff`, ...), or writes. Async answers are stored only if
// the files and folders read during the lookup also keep their identity and nanosecond times until the callback.
// `gitMemoOff()` ends it for this process: for a test that must see every call or that edits git objects by hand.
// `globalThis[Symbol.for("pi-foreman.git-memo-hit")]`, when a test sets it, is called on each hit with the args, the options and the
// stored answer `{ call, error, value }` (`value` is the return value, for `execFile` the `[stdout, stderr]` of the callback).
import cp from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// Taken at load: a test may replace any of these later, and a mocked one must not decide what git is asked.
const { accessSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } = fs;
const later = setImmediate;
const real = { execFile: cp.execFile, execFileSync: cp.execFileSync, spawnSync: cp.spawnSync };

const HIT = Symbol.for("pi-foreman.git-memo-hit");
const OFF = Symbol.for("pi-foreman.git-memo-off");
const WIN = process.platform === "win32";

const OPTIONS = new Set(["cwd", "env", "encoding", "stdio", "maxBuffer", "windowsHide", "timeout", "killSignal"]);
/** The env names that can change an answer (upper case on Windows, where names have no case). */
const ENV = /^(GIT_.*|PATH|PATHEXT|HOME|XDG_CONFIG_HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|LANGUAGE|LANG|LC_.*)$/;
/** Set to anything, these move the repository, the index, the objects or the config to a place the memory does not read. */
const ENV_PASS = /^GIT_(DIR|WORK_TREE|COMMON_DIR|CEILING_DIRECTORIES|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG|CONFIG_SYSTEM|CONFIG_PARAMETERS|DISCOVERY_ACROSS_FILESYSTEM|NAMESPACE|TRACE.*)$/;
const LAYOUT = new Set(["--show-toplevel", "--git-common-dir", "--git-dir", "--absolute-git-dir", "--show-superproject-working-tree", "--is-inside-work-tree"]);
const OUTSIDE = new Set(["rev-parse", "symbolic-ref", "remote", "ls-files", "check-ignore", "merge-base", "status"]);

const answers = new Map();

/** From now on this process asks real git every time. */
export function gitMemoOff() {
  globalThis[OFF] = true;
}

const stat = (file) => statSync(file, { throwIfNoEntry: false });
const exists = (file) => lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const identity = (file) => file;
// Leading ../ is fine relative to a real parent (linked worktrees use ../..); elsewhere it could ascend from a symlink.
const hasInternalParent = (file) => file.split(/[\\/]/).filter((part) => part && part !== ".").join("/").replace(/^(?:\.\.(?:\/|$))+/, "").split("/").includes("..");

/** A stamp for an async miss, not part of the key. Stamp ancestors too: a missing file can appear and disappear while git runs. */
function stamp() {
  const files = new Map();
  const track = (file) => {
    const at = path.resolve(file);
    if (!files.has(at)) {
      const parent = path.dirname(at);
      if (parent !== at) track(parent);
      const s = lstatSync(at, { bigint: true, throwIfNoEntry: false });
      files.set(at, s ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : null);
      if (s?.isSymbolicLink()) {
        const target = readlinkSync(at);
        if (hasInternalParent(target)) throw new Error("a link with an uncertain target");
        track(path.resolve(realpathSync.native(parent), target));
      }
    }
    return file;
  };
  return { files, track };
}

/** The file's bytes as text, null when it is missing; any other error ends the question (see `question`). */
function read(file, encoding = "latin1") {
  const s = stat(file);
  if (!s) return null;
  if (!s.isFile()) throw new Error("not a plain file");
  return readFileSync(file, encoding);
}

/** The first executable git, following Node/libuv (on Windows: cwd before PATH; .com then .exe, not PATHEXT). */
function gitOn(dirs, track = identity) {
  for (const dir of dirs) {
    for (const ext of WIN ? [".com", ".exe"] : [""]) {
      const file = track(path.join(dir, `git${ext}`));
      if (!stat(file)?.isFile()) continue;
      if (!WIN) {
        try { accessSync(file, fs.constants.X_OK); } catch { return null; }
      }
      return file;
    }
  }
  return null;
}
const pathDirs = (env) => (env.get("PATH") ?? "").split(path.delimiter);

/** The part of the call's env that can change an answer, or null when the memory cannot judge it. */
function envPart(env) {
  const part = new Map();
  for (const key in env) {
    if (env[key] === undefined) continue;
    const name = WIN ? key.toUpperCase() : key;
    const value = env[key];
    // Node validates every env entry, even an entry git does not read.
    if (typeof value !== "string" || key.includes("\0") || key.includes("=") || value.includes("\0")) return null;
    if (!ENV.test(name)) continue;
    if (part.has(name) || ENV_PASS.test(name) || (name.startsWith("GIT_CONFIG_KEY_") && /^include/i.test(value))) return null;
    part.set(name, value);
  }
  return part;
}

const GIT = (() => {
  const env = new Map(Object.entries(process.env).map(([k, v]) => [WIN ? k.toUpperCase() : k, v]));
  return gitOn(pathDirs(env).filter((d) => path.isAbsolute(d)));
})();

/** The global options before the subcommand: the `-C` folders, the other args, the subcommand and its args. Null for `-c include...`. */
function parse(args) {
  const folders = [], kept = [];
  let i = 0;
  for (; ; i++) {
    if (args[i] === "-C") {
      if (folders.length || !args[i + 1]) return null;
      folders.push(args[++i]);
    } else if (args[i] === "-c") {
      if (/^include/i.test(args[i + 1])) return null;
      kept.push("-c", args[++i]);
    } else if (args[i] === "--no-optional-locks") kept.push(args[i]);
    else break;
  }
  return { folders, kept: [...kept, ...args.slice(i)], sub: args[i], rest: args.slice(i + 1) };
}

/** The start folder and (if given) one -C folder must each be enterable, without first normalizing away path components. */
function folderOf(cwd, [change], track) {
  const start = cwd instanceof URL ? fileURLToPath(cwd) : (cwd ?? process.cwd());
  if (!start || [start, ...(change === undefined ? [] : [change])].some((s) => typeof s !== "string" || s.split(/[\\/]/).includes(".."))) return null;
  const enter = (folder) => {
    const real = realpathSync.native(track(folder));
    if (!stat(track(real))?.isDirectory()) throw new Error("not a folder");
    accessSync(`${real}${path.sep}.`, fs.constants.X_OK);
    return real;
  };
  const startDir = enter(start);
  if (change === undefined) return { startDir, dir: startDir, spelled: path.resolve(start) };
  if (WIN && /^[a-z]:[^\\/]/i.test(change)) return null; // drive-relative on Windows
  const target = path.isAbsolute(change) ? change : `${startDir}${path.sep}${change}`;
  return { startDir, dir: enter(target), spelled: path.resolve(start, change) };
}

/** What git finds from the real path `dir` upwards: a repository, `{ mount }` for none, or null when only git can tell. */
function locate(dir, track) {
  const { dev } = statSync(track(dir));
  for (let at = dir; ; ) {
    const dotGit = lstatSync(track(path.join(at, ".git")), { throwIfNoEntry: false });
    if (dotGit) return repository(at, dotGit, track);
    if (exists(track(path.join(at, "HEAD")))) return null; // a bare repository, or inside a git dir
    const up = path.dirname(at);
    if (up === at) return { mount: "" };
    if (statSync(track(up)).dev !== dev) return { mount: at }; // git stops here and names the mount
    at = up;
  }
}

/** The repository at `root`; null for a half-built one, since git then looks further up. */
function repository(root, dotGit, track) {
  let gitDir = track(path.join(root, ".git")), link = null;
  if (dotGit.isFile()) {
    link = read(gitDir, "utf8");
    const target = /^gitdir: (.+?)[\r\n]*$/.exec(link ?? "");
    if (!target || hasInternalParent(target[1])) return null;
    gitDir = realpathSync.native(track(path.isAbsolute(target[1]) ? target[1] : `${root}${path.sep}${target[1]}`));
  } else if (!dotGit.isDirectory()) return null;
  const common = read(track(path.join(gitDir, "commondir")), "utf8");
  if (common !== null && hasInternalParent(common.trim())) return null;
  const commonDir = common === null ? gitDir : realpathSync.native(track(path.isAbsolute(common.trim()) ? common.trim() : `${gitDir}${path.sep}${common.trim()}`));
  const complete = /^(ref: *refs\/|[0-9a-f]{40})/.test(read(track(path.join(gitDir, "HEAD"))) ?? "") && stat(track(path.join(commonDir, "objects")))?.isDirectory() && stat(track(path.join(commonDir, "refs")))?.isDirectory();
  return complete && !["reftable", "objects/info/alternates"].some((name) => exists(track(path.join(commonDir, name)))) ? { root, gitDir, commonDir, link, common } : null;
}

/** The contents of the files that decide the answers, or null when the question can read another source or print a warning we cannot replay. */
function fingerprint({ gitDir, commonDir, link, common }, bases, checkWarnings, track) {
  const configs = [read(track(path.join(commonDir, "config"))), read(track(path.join(gitDir, "config.worktree")))];
  if (configs.some(includes)) return null;
  const parts = [gitDir, commonDir, link, common, ...configs];
  // If objectFormat was set explicitly, do not assume a 40-digit string is a full ID.
  const sha1 = !/objectformat/i.test(configs[0] ?? "");
  if (bases.some((name) => /-g[0-9a-f]+$/i.test(name) || (/^[0-9a-f]{4,63}$/i.test(name) && !(name.length === 40 && sha1)))) return null;
  // HEAD, MERGE_HEAD, ORIG_HEAD, FETCH_HEAD, CHERRY_PICK_HEAD and the like
  for (const name of readdirSync(track(gitDir))) if (/^[A-Z][A-Z_]*$/.test(name)) parts.push(name, readRef(track(path.join(gitDir, name))));
  const packed = read(track(path.join(commonDir, "packed-refs")));
  const grafts = read(track(path.join(commonDir, "info/grafts")));
  if (checkWarnings && (grafts !== null || bases.some((name) => ambiguous(name, gitDir, commonDir, packed)))) return null;
  parts.push(packed, grafts, read(track(path.join(commonDir, "shallow"))));
  for (const dir of new Set([commonDir, gitDir])) {
    for (const name of ["remotes", "branches"]) {
      const folder = track(path.join(dir, name));
      if (exists(folder) && readdirSync(folder).length > 0) return null;
    }
    for (const name of bases) parts.push(readRef(track(path.join(dir, name))));
    addRefs(path.join(dir, "refs"), parts, track);
  }
  return parts;
}

// With default stdio execFileSync prints stderr even on success, but only returns stdout. Let git print ambiguous-ref warnings itself.
function ambiguous(name, gitDir, commonDir, packed) {
  const base = name === "@" ? "HEAD" : name;
  const choices = [base, `refs/${base}`, `refs/tags/${base}`, `refs/heads/${base}`, `refs/remotes/${base}`, `refs/remotes/${base}/HEAD`];
  const packedNames = new Set((packed ?? "").split("\n").map((line) => /^[\da-f]+ (.+)$/.exec(line)?.[1]));
  return choices.filter((ref) => stat(path.join(gitDir, ref))?.isFile() || stat(path.join(commonDir, ref))?.isFile() || packedNames.has(ref)).length > 1;
}

function readRef(file) {
  const text = read(file);
  if (text?.startsWith("ref:")) {
    const target = text.slice(4).trim();
    if (!target.startsWith("refs/") || target.split("/").includes("..")) throw new Error("a symref target outside refs");
  }
  return text;
}

function addRefs(dir, parts, track) {
  if (!exists(track(dir))) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const file = track(path.join(dir, e.name));
    if (e.isDirectory()) addRefs(file, parts, track);
    else if (e.isFile()) parts.push(file, readRef(file));
    else throw new Error("a ref that is no plain file");
  }
}

const includes = (config) => config !== null && /\[\s*include/i.test(config);

/** The contents of the global config files of the call's env, or null when they are not certain. */
function globalConfig(env, track) {
  const named = env.get("GIT_CONFIG_GLOBAL");
  if (named === "") return [];
  // Git for Windows takes the first that is set of HOME, HOMEDRIVE + HOMEPATH and USERPROFILE; reading both fallbacks covers either choice.
  const homes = env.get("HOME") ? [env.get("HOME")] : WIN ? [`${env.get("HOMEDRIVE") ?? ""}${env.get("HOMEPATH") ?? ""}`, env.get("USERPROFILE")].filter(Boolean) : [];
  const files = named !== undefined ? [named] : homes.flatMap((h) => [path.join(h, ".gitconfig"), path.join(env.get("XDG_CONFIG_HOME") || path.join(h, ".config"), "git", "config")]);
  if (files.length === 0 || !files.every((f) => path.isAbsolute(f))) return null;
  const texts = files.map((f) => read(track(f)));
  return texts.some(includes) ? null : texts;
}

/** Whether the answer depends on nothing but the fingerprint (and on objects, which never change). `dir`: the real folder of the call. */
function readsRefsOnly(sub, rest, dir, root, track) {
  const flags = rest.filter((a) => a.startsWith("-")), names = rest.filter((a) => !a.startsWith("-"));
  const only = (...allowed) => flags.every((f) => allowed.includes(f));
  // `:` reads the index or a tree, `@{1}` the reflog, `worktrees/x/HEAD` another worktree's files
  const revisions = names.length > 0 && names.every((n) => !n.includes(":") && !/(^|\/)(main-worktree|worktrees)\//.test(n) && !/@\{(?!(u|upstream|push)\})/.test(n));
  if (sub === "rev-parse") {
    if (rest.length > 0 && rest.every((a) => LAYOUT.has(a))) return !rest.includes("--show-superproject-working-tree") || !enclosed(root, track);
    // Without --verify an unknown name that is a file in the folder is printed instead of refused.
    return only("--verify", "--quiet", "-q", "--abbrev-ref", "--symbolic-full-name") && revisions && (rest[0] === "--verify" || !names.some((n) => exists(track(path.resolve(dir, n)))));
  }
  if (sub === "symbolic-ref") return only("--short", "-q", "--quiet") && revisions && names.length === 1;
  if (sub === "merge-base") return only("--is-ancestor", "--all", "-a", "--octopus", "--independent") && revisions; // --fork-point reads the reflog
  if (sub === "remote") return rest.length === 0 || (rest[0] === "get-url" && rest.length === 2 && names.length === 2);
  // --type=expiry-date depends on the clock
  if (sub === "config") return only("--get", "--get-regexp", "-z", "--null", "--local", "--bool", "--type=bool", "--type=int", "--type=bool-or-int", "--type=path") && (flags.includes("--get") || flags.includes("--get-regexp")) && names.length === 1;
  return false;
}

/** Whether a folder above `root` has a `.git`. */
function enclosed(root, track) {
  for (let at = root; at !== path.dirname(at); ) {
    at = path.dirname(at);
    if (exists(track(path.join(at, ".git")))) return true;
  }
  return false;
}

/** The call as a question the memory may answer, `{ key, ... }`, or null: then it goes to git unchanged. */
function question(call, file, args, options, track = identity) {
  try {
    if (globalThis[OFF] || file !== "git" || GIT === null || !Array.isArray(args) || ![...args].every((a) => typeof a === "string" && !a.includes("\0"))) return null;
    if (options !== undefined && (!options || ![null, Object.prototype].includes(Object.getPrototypeOf(options)))) return null;
    const o = { ...options }; // Node takes the enumerable own options
    for (const name of Object.keys(o)) if (o[name] !== undefined && !OPTIONS.has(name) && !(name === "shell" && o.shell === false)) return null;
    const { cwd, env: envOption, encoding, maxBuffer, windowsHide, timeout, killSignal } = o;
    const stdio = o.stdio ?? null;
    if (!(stdio === null || stdio === "pipe" || (Array.isArray(stdio) && [...stdio].every((s) => s === "pipe" || s === "ignore")))) return null;
    if (encoding != null && encoding !== "buffer" && (typeof encoding !== "string" || !Buffer.isEncoding(encoding))) return null;
    if (maxBuffer != null && (!Number.isFinite(maxBuffer) || maxBuffer < 0)) return null;
    if (windowsHide != null && typeof windowsHide !== "boolean") return null;
    if (timeout != null && (!Number.isSafeInteger(timeout) || timeout < 1000 || (call === "execFile" && timeout > 2 ** 31 - 1))) return null;
    if (killSignal != null && typeof killSignal !== "string" && !Number.isInteger(killSignal)) return null;
    if (envOption != null && typeof envOption !== "object") return null;
    const env = envPart(envOption ?? process.env);
    if (!env || !pathDirs(env).every((d) => path.isAbsolute(d))) return null;
    const parsed = parse(args);
    const folders = parsed && folderOf(cwd, parsed.folders, track);
    if (!folders) return null;
    const { startDir, dir, spelled } = folders;
    if (gitOn(WIN ? [startDir, ...pathDirs(env)] : pathDirs(env), track) !== GIT) return null;
    const settings = globalConfig(env, track);
    if (!settings) return null;
    const { sub, rest } = parsed;
    const where = locate(dir, track);
    if (!where) return null;
    const outputEncoding = call === "execFile" && !Object.hasOwn(o, "encoding") ? "default" : encoding ?? null;
    const bufferLimit = !Object.hasOwn(o, "maxBuffer") ? "default" : maxBuffer === undefined ? "unset" : maxBuffer;
    const shape = [call, outputEncoding, Array.isArray(stdio) ? [...stdio] : stdio, bufferLimit, windowsHide ?? null, timeout ?? null, killSignal ?? null, [...env].sort(([a], [b]) => (a < b ? -1 : 1)), settings];
    let parts, keepFailure = sub === "merge-base" ? 1 : null;
    if (where.root === undefined) {
      const asks = sub === "worktree" ? rest[0] === "list" : OUTSIDE.has(sub) && !(sub === "rev-parse" && rest.some((a) => ["--parseopt", "--sq-quote", "--resolve-git-dir"].includes(a)));
      if (!asks) return null;
      parts = ["outside", where.mount, parsed.kept]; // git's refusal does not name the folder
    } else {
      if (!readsRefsOnly(sub, rest, dir, where.root, track)) return null;
      const revisions = ["rev-parse", "symbolic-ref", "merge-base"].includes(sub) ? rest.filter((a) => !a.startsWith("-")) : [];
      const bases = revisions.map((name) => name.split(/[\^~]|@\{/)[0] || "HEAD");
      // Do not turn a name into a path outside the git dir, or try to guess rules for unusual spellings.
      if (bases.some((base) => !/^[\w./@-]+$/.test(base) || base.split("/").some((part) => !part || part === "." || part === ".."))) return null;
      const objectRead = revisions.some((name) => /[\^~]/.test(name)) || bases.some((name) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(name));
      // We cannot stamp the set of object files used by an asynchronous walk or peel.
      if (call === "execFile" && (sub === "merge-base" || objectRead)) return null;
      if (sub !== "merge-base" && objectRead) keepFailure = 0;
      const checkWarnings = call === "execFileSync" && stdio === null;
      if (checkWarnings && revisions.some((name) => name.includes("@{"))) return null;
      const print = fingerprint(where, bases, checkWarnings, track);
      if (!print) return null;
      parts = ["inside", spelled, dir, args, print];
    }
    return {
      key: createHash("sha256").update(JSON.stringify([shape, parts])).digest("base64"),
      asked: [call, file, args, options],
      command: [file, ...args].join(" "),
      keepFailure,
    };
  } catch {
    return null;
  }
}

/** A copy of an answer: fresh buffers and arrays (one buffer under two names stays one) and a fresh error, which names the command `to` of its own call. */
function copyOf({ error, value }, from, to) {
  const seen = new Map();
  const copy = (v) => {
    if (!Buffer.isBuffer(v) && !Array.isArray(v)) return v;
    if (!seen.has(v)) seen.set(v, Array.isArray(v) ? v.map(copy) : Buffer.from(v));
    return seen.get(v);
  };
  const fields = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, copy(v)]));
  let fresh = null;
  if (error) {
    const start = `Command failed: ${from}`;
    fresh = Object.assign(new Error(error.message.startsWith(start) ? `Command failed: ${to}${error.message.slice(start.length)}` : error.message), fields(error));
    if (fresh.cmd === from) fresh.cmd = to;
  }
  const isRecord = value !== null && typeof value === "object" && !Buffer.isBuffer(value) && !Array.isArray(value);
  return { error: fresh, value: isRecord ? fields(value) : copy(value) };
}

/** The remembered answer of a question, as a copy; undefined when git must be asked. */
function recall(q) {
  const known = q && answers.get(q.key);
  if (!known) return undefined;
  const [call, , args, options] = q.asked;
  globalThis[HIT]?.(args, options, { call, error: known.error, value: known.value });
  return copyOf(known, known.command, q.command);
}

/** Remembers an answer of real git, unless the repository, a setting or the call changed while git ran. */
function keep(q, status, error, value, before) {
  if (!q || (status !== 0 && q.keepFailure !== null && status !== q.keepFailure)) return;
  const after = before && stamp();
  if (question(...q.asked, after?.track)?.key !== q.key) return;
  if (before && (before.files.size !== after.files.size || [...before.files].some(([file, info]) => after.files.get(file) !== info))) return;
  answers.set(q.key, { ...copyOf({ error, value }, q.command, q.command), command: q.command });
}

cp.spawnSync = function (file, args, options) {
  const q = question("spawnSync", file, args, options);
  const known = recall(q);
  if (known) return known.value;
  const result = real.spawnSync.apply(this, arguments);
  if (!result.error && !result.signal && typeof result.status === "number") keep(q, result.status, null, result);
  return result;
};

cp.execFileSync = function (file, args, options) {
  const q = question("execFileSync", file, args, options);
  const known = recall(q);
  if (known?.error) {
    if (!options?.stdio && known.error.stderr?.length) process.stderr.write(known.error.stderr); // as the original does
    throw known.error;
  }
  if (known) return known.value;
  let value;
  try {
    value = real.execFileSync.apply(this, arguments);
  } catch (error) {
    if (typeof error?.status === "number" && !error.signal && error.code === undefined) keep(q, error.status, error, undefined);
    throw error;
  }
  keep(q, 0, null, value);
  return value;
};

cp.execFile = function (file, args, options, callback) {
  const [opts, done] = typeof options === "function" ? [undefined, options] : [options, callback];
  const q = typeof done === "function" ? question("execFile", file, args, opts) : null;
  if (!q) return real.execFile.apply(this, arguments);
  const known = recall(q);
  if (known) {
    later(() => done(known.error, ...known.value));
    return new cp.ChildProcess(); // never started
  }
  const before = stamp();
  const stamped = question(...q.asked, before.track);
  if (!stamped) return real.execFile.apply(this, arguments);
  return real.execFile.call(this, file, args, opts, function (error, ...value) {
    // A timeout, a signal, a full buffer or a failed start is no answer of git.
    if (!error || (typeof error.code === "number" && !error.killed && !error.signal)) keep(stamped, error ? error.code : 0, error, value, before);
    return Reflect.apply(done, this, arguments);
  });
};
// `util.promisify(execFile)` stays the original's own version, which starts git each time
Object.defineProperty(cp.execFile, promisify.custom, Object.getOwnPropertyDescriptor(real.execFile, promisify.custom));

syncBuiltinESMExports();
