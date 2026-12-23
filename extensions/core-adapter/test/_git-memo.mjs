// Test-side memory for git answers, loaded by _hermetic-env.mjs right after _spawn-count.mjs. The first ask of a read-only question starts
// real git; the same question on an unchanged repository is answered from memory. When in doubt a call goes through unchanged: a missed
// saving is fine, a wrong answer is not. On a miss the counted functions run, so the spawn count holds real starts only.
// Remembered: questions about the layout, refs, remotes and settings of a repository, and git's refusal outside one. Never: anything that
// reads the work tree or the index of a repository (`status`, `ls-files`, `diff`, ...) and anything that writes.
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
const { lstatSync, readdirSync, readFileSync, realpathSync, statSync } = fs;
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

const exists = (file) => lstatSync(file, { throwIfNoEntry: false }) !== undefined;

/** The file's bytes as text, null when it is missing; any other error ends the question (see `question`). */
function read(file, encoding = "latin1") {
  try {
    return readFileSync(file, encoding);
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
    throw e;
  }
}

/** The first `git` file on a PATH. */
function gitOn(dirs, pathext) {
  const exts = WIN ? ["", ...(pathext ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = path.join(dir, `git${ext}`);
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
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
    if (!ENV.test(name)) continue;
    const value = String(env[key]);
    if (part.has(name) || ENV_PASS.test(name) || (name.startsWith("GIT_CONFIG_KEY_") && /^include/i.test(value))) return null;
    part.set(name, value);
  }
  return part;
}

const GIT = (() => {
  const env = new Map(Object.entries(process.env).map(([k, v]) => [WIN ? k.toUpperCase() : k, v]));
  return gitOn(pathDirs(env).filter((d) => path.isAbsolute(d)), env.get("PATHEXT"));
})();

/** The global options before the subcommand: the `-C` folders, the other args, the subcommand and its args. Null for `-c include...`. */
function parse(args) {
  const folders = [], kept = [];
  let i = 0;
  for (; ; i++) {
    if (args[i] === "-C") folders.push(args[++i]);
    else if (args[i] === "-c") {
      if (/^include/i.test(args[i + 1])) return null;
      kept.push("-c", args[++i]);
    } else if (args[i] === "--no-optional-locks") kept.push(args[i]);
    else break;
  }
  return { folders, kept: [...kept, ...args.slice(i)], sub: args[i], rest: args.slice(i + 1) };
}

/** The folder git works in, as the caller spells it; null when a spelling is unusual (`link/..` is another folder for the system than for `path`). */
function folderOf(cwd, folders) {
  const steps = [cwd instanceof URL ? fileURLToPath(cwd) : (cwd ?? process.cwd()), ...folders];
  if (steps[0] === "" || steps.some((s) => typeof s !== "string" || s.split(/[\\/]/).includes(".."))) return null;
  return path.resolve(...steps);
}

/** What git finds from the real path `dir` upwards: a repository, `{ mount }` for none, or null when only git can tell. */
function locate(dir) {
  const { dev } = statSync(dir);
  for (let at = dir; ; ) {
    const dotGit = lstatSync(path.join(at, ".git"), { throwIfNoEntry: false });
    if (dotGit) return repository(at, dotGit);
    if (exists(path.join(at, "HEAD"))) return null; // a bare repository, or inside a git dir
    const up = path.dirname(at);
    if (up === at) return { mount: "" };
    if (statSync(up).dev !== dev) return { mount: at }; // git stops here and names the mount
    at = up;
  }
}

/** The repository at `root`; null for a half-built one, since git then looks further up. */
function repository(root, dotGit) {
  let gitDir = path.join(root, ".git"), link = null;
  if (dotGit.isFile()) {
    link = read(gitDir, "utf8");
    const target = /^gitdir: (.+?)[\r\n]*$/.exec(link ?? "");
    if (!target) return null;
    gitDir = path.resolve(root, target[1]);
  } else if (!dotGit.isDirectory()) return null;
  const common = read(path.join(gitDir, "commondir"), "utf8");
  const commonDir = common === null ? gitDir : path.resolve(gitDir, common.trim());
  const complete = /^(ref: *refs\/|[0-9a-f]{40})/.test(read(path.join(gitDir, "HEAD")) ?? "") && exists(path.join(commonDir, "objects")) && exists(path.join(commonDir, "refs"));
  return complete && !exists(path.join(commonDir, "reftable")) ? { root, gitDir, commonDir, link } : null;
}

/** The contents of every file that decides the answers, or null when a config includes another file. Contents, never times or sizes: two values of a ref have the same size. */
function fingerprint({ gitDir, commonDir, link }) {
  const configs = [read(path.join(commonDir, "config")), read(path.join(gitDir, "config.worktree"))];
  if (configs.some(includes)) return null;
  const parts = [gitDir, commonDir, link, ...configs];
  // HEAD, MERGE_HEAD, ORIG_HEAD, FETCH_HEAD, CHERRY_PICK_HEAD and the like
  for (const name of readdirSync(gitDir)) if (/^[A-Z][A-Z_]*$/.test(name)) parts.push(name, read(path.join(gitDir, name)));
  for (const name of ["packed-refs", "shallow", "info/grafts"]) parts.push(read(path.join(commonDir, name)));
  for (const dir of new Set([commonDir, gitDir])) addRefs(path.join(dir, "refs"), parts);
  return parts;
}

function addRefs(dir, parts) {
  if (!exists(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) addRefs(file, parts);
    else if (e.isFile()) parts.push(file, read(file));
    else throw new Error("a ref that is no plain file");
  }
}

const includes = (config) => config !== null && /\[\s*include/i.test(config);

/** The contents of the global config files of the call's env, or null when they are not certain. */
function globalConfig(env) {
  const named = env.get("GIT_CONFIG_GLOBAL");
  if (named === "") return [];
  // Git for Windows takes the first that is set of HOME, HOMEDRIVE + HOMEPATH and USERPROFILE; reading both fallbacks covers either choice.
  const homes = env.get("HOME") ? [env.get("HOME")] : WIN ? [`${env.get("HOMEDRIVE") ?? ""}${env.get("HOMEPATH") ?? ""}`, env.get("USERPROFILE")].filter(Boolean) : [];
  const files = named !== undefined ? [named] : homes.flatMap((h) => [path.join(h, ".gitconfig"), path.join(env.get("XDG_CONFIG_HOME") || path.join(h, ".config"), "git", "config")]);
  if (files.length === 0 || !files.every((f) => path.isAbsolute(f))) return null;
  const texts = files.map((f) => read(f));
  return texts.some(includes) ? null : texts;
}

/** Whether the answer depends on nothing but the fingerprint (and on objects, which never change). `dir`: the real folder of the call. */
function readsRefsOnly(sub, rest, dir, root) {
  const flags = rest.filter((a) => a.startsWith("-")), names = rest.filter((a) => !a.startsWith("-"));
  const only = (...allowed) => flags.every((f) => allowed.includes(f));
  // `:` reads the index or a tree, `@{1}` the reflog, `worktrees/x/HEAD` another worktree's files
  const revisions = names.length > 0 && names.every((n) => !n.includes(":") && !/(^|\/)(main-worktree|worktrees)\//.test(n) && !/@\{(?!(u|upstream|push)\})/.test(n));
  if (sub === "rev-parse") {
    if (rest.length > 0 && rest.every((a) => LAYOUT.has(a))) return !rest.includes("--show-superproject-working-tree") || !enclosed(root);
    // without --verify an unknown name that is a file in the folder is printed instead of refused
    return only("--verify", "--quiet", "-q", "--abbrev-ref", "--symbolic-full-name") && revisions && (flags.includes("--verify") || !names.some((n) => exists(path.resolve(dir, n))));
  }
  if (sub === "symbolic-ref") return only("--short", "-q", "--quiet") && revisions && names.length === 1;
  if (sub === "merge-base") return only("--is-ancestor", "--all", "-a", "--octopus", "--independent") && revisions; // --fork-point reads the reflog
  if (sub === "remote") return rest.length === 0 || (rest[0] === "get-url" && rest.length === 2 && names.length === 2);
  // --type=expiry-date depends on the clock
  if (sub === "config") return only("--get", "--get-regexp", "-z", "--null", "--local", "--bool", "--type=bool", "--type=int", "--type=bool-or-int", "--type=path") && (flags.includes("--get") || flags.includes("--get-regexp")) && names.length === 1;
  return false;
}

/** Whether a folder above `root` has a `.git`. */
function enclosed(root) {
  for (let at = root; at !== path.dirname(at); ) {
    at = path.dirname(at);
    if (exists(path.join(at, ".git"))) return true;
  }
  return false;
}

/** The call as a question the memory may answer, `{ key, ... }`, or null: then it goes to git unchanged. */
function question(call, file, args, options) {
  try {
    if (globalThis[OFF] || file !== "git" || GIT === null || !Array.isArray(args) || !args.every((a) => typeof a === "string")) return null;
    const o = options ?? {};
    for (const name in o) if (o[name] !== undefined && !OPTIONS.has(name) && !(name === "shell" && o.shell === false)) return null;
    const stdio = o.stdio ?? null;
    if (!(stdio === null || stdio === "pipe" || (Array.isArray(stdio) && stdio.every((s) => s === "pipe" || s === "ignore")))) return null;
    const env = envPart(o.env ?? process.env);
    if (!env || !pathDirs(env).every((d) => path.isAbsolute(d)) || gitOn(pathDirs(env), env.get("PATHEXT")) !== GIT) return null;
    const parsed = parse(args);
    const spelled = parsed && folderOf(o.cwd, parsed.folders);
    const settings = globalConfig(env);
    if (!spelled || !settings) return null;
    const dir = realpathSync.native(spelled);
    if (!statSync(dir).isDirectory()) return null;
    const { sub, rest } = parsed;
    const where = locate(dir);
    if (!where) return null;
    const shape = [call, o.encoding ?? null, stdio, o.maxBuffer ?? null, o.windowsHide ?? null, [...env].sort(([a], [b]) => (a < b ? -1 : 1)), settings];
    let parts;
    if (where.root === undefined) {
      const asks = sub === "worktree" ? rest[0] === "list" : OUTSIDE.has(sub) && !(sub === "rev-parse" && rest.some((a) => ["--parseopt", "--sq-quote", "--resolve-git-dir"].includes(a)));
      if (!asks) return null;
      parts = ["outside", where.mount, parsed.kept]; // git's refusal does not name the folder
    } else {
      const print = readsRefsOnly(sub, rest, dir, where.root) ? fingerprint(where) : null;
      if (!print) return null;
      parts = ["inside", spelled, dir, args, print];
    }
    return {
      key: createHash("sha256").update(JSON.stringify([shape, parts])).digest("base64"),
      asked: [call, file, args, options],
      command: [file, ...args].join(" "),
      // an object can appear without a ref change
      keepFailure: where.root === undefined || !rest.some((a) => /[0-9a-f]{7,}/i.test(a)),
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
function keep(q, failed, error, value) {
  if (!q || (failed && !q.keepFailure) || question(...q.asked)?.key !== q.key) return;
  answers.set(q.key, { ...copyOf({ error, value }, q.command, q.command), command: q.command });
}

cp.spawnSync = function (file, args, options) {
  const q = question("spawnSync", file, args, options);
  const known = recall(q);
  if (known) return known.value;
  const result = real.spawnSync.apply(this, arguments);
  if (!result.error && !result.signal && typeof result.status === "number") keep(q, result.status !== 0, null, result);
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
    if (typeof error?.status === "number" && !error.signal && error.code === undefined) keep(q, true, error, undefined);
    throw error;
  }
  keep(q, false, null, value);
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
  return real.execFile.call(this, file, args, opts, function (error, ...value) {
    // a timeout, a signal, a full buffer or a failed start is no answer of git
    if (!error || (typeof error.code === "number" && !error.killed && !error.signal)) keep(q, Boolean(error), error, value);
    return Reflect.apply(done, this, arguments);
  });
};
// `util.promisify(execFile)` stays the original's own version, which starts git each time
Object.defineProperty(cp.execFile, promisify.custom, Object.getOwnPropertyDescriptor(real.execFile, promisify.custom));

syncBuiltinESMExports();
