// Test-side memory, loaded by _hermetic-env.mjs after _spawn-count.mjs. Only the listed argument, path, option and environment shapes
// are candidates. The first ask starts real git; a hit on the same state starts nothing and adds to neither tally. An unlisted shape
// is not a bug. Async answers are stored only if the files and folders read during the lookup keep their identity and nanosecond times.
// `gitMemoOff()` ends it for this process: for a test that must see every call or that edits git objects by hand.
// `globalThis[Symbol.for("pi-foreman.git-memo-hit")]`, when a test sets it, is called on each hit with the args, the options and the
// stored answer `{ call, error, value }` (`value` is the return value, for `execFile` the `[stdout, stderr]` of the callback).
import cp from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { promisify, types } from "node:util";
import { GIT_HOUSEKEEPING_OFF } from "./_git-housekeeping.mjs";

// Taken at load: a test may replace any of these later, and a mocked one must not decide what git is asked.
const { accessSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } = fs;
const later = setImmediate;
const real = { execFile: cp.execFile, execFileSync: cp.execFileSync, spawnSync: cp.spawnSync };

const HIT = Symbol.for("pi-foreman.git-memo-hit");
const OFF = Symbol.for("pi-foreman.git-memo-off");
const WIN = process.platform === "win32";

const OPTIONS = new Set(["cwd", "env", "encoding", "stdio", "maxBuffer", "windowsHide", "timeout", "killSignal"]);
const CONFIG_PAIRS = [...GIT_HOUSEKEEPING_OFF, ["core.fsmonitor", "false"], ["protocol.ext.allow", "never"]];
const GIT_ENV = new Map([
  ["GIT_CONFIG_GLOBAL", null], ["GIT_CONFIG_NOSYSTEM", "1"], ["GIT_CONFIG_COUNT", null],
  ["GIT_OPTIONAL_LOCKS", "0"], ["GIT_TERMINAL_PROMPT", "0"],
  ...CONFIG_PAIRS.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]]),
]);
const PATH_ENV = ["HOME", "XDG_CONFIG_HOME", "USERPROFILE", "GIT_CONFIG_GLOBAL"];
const LAYOUT = new Set(["--show-toplevel", "--git-common-dir", "--show-superproject-working-tree"]);
const GLOBAL_CONFIG = new Set(["core.quotepath=off", "user.name=t", "user.email=t@example.invalid", "commit.gpgsign=false"]);
const OUTSIDE_ONLY = new Set([
  ["worktree", "list", "--porcelain"],
  ["ls-files", "--error-unmatch", "--", ".workflow/permissions.json"],
  ["check-ignore", "-q", "--", ".workflow/permissions.json"],
].map((argv) => argv.join("\0")));

const answers = new Map();

/** From now on this process asks real git every time. */
export function gitMemoOff() {
  globalThis[OFF] = true;
}

const stat = (file) => statSync(file, { throwIfNoEntry: false });
const exists = (file) => lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const identity = (file) => file;
const record = (value) => value !== null && typeof value === "object" && !types.isProxy(value) && [null, Object.prototype].includes(Object.getPrototypeOf(value));
const data = (object, key) => Object.getOwnPropertyDescriptor(object, key) ?? {};

/** No component may disappear or change meaning when a caller-supplied path is joined. */
function absolute(file) {
  if (typeof file !== "string" || file.includes("\0")) return false;
  const root = WIN ? /^[a-z]:[\\/]/i.exec(file)?.[0] : file.startsWith("/") ? "/" : undefined;
  return root !== undefined && (file === root || file.slice(root.length).split(WIN ? /[\\/]/ : "/").every((part) => part && part !== "." && part !== ".." && (!WIN || !/[. ]$|:/.test(part))));
}

/** A dense array of plain data, not getters or a custom iterator/species. */
function strings(value, allowed) {
  if (!Array.isArray(value) || types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let i = 0; i < value.length; i++) {
    const item = data(value, i).value;
    if (typeof item !== "string" || !allowed(item)) return false;
  }
  return true;
}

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
      if (s?.isSymbolicLink()) track(realpathSync.native(at));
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

/** Only the two config pairs injected by the preload and the extra two from the adapter are understood. */
function envPart(source) {
  if (source !== process.env && !record(source)) return null;
  const env = new Map();
  for (const key in source) {
    const prop = data(source, key), value = prop.value;
    if (!("value" in prop)) return null;
    if (value === undefined) continue;
    if (typeof value !== "string" || key.includes("\0") || key.includes("=") || value.includes("\0")) return null;
    const name = WIN ? key.toUpperCase() : key;
    if (name.startsWith("GIT_")) {
      const allowed = GIT_ENV.get(name);
      if (allowed !== null && allowed !== value) return null;
    } else if (!/^(PATH|HOME|XDG_CONFIG_HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|LANGUAGE|LANG|LC_.*|SUDO_UID)$/.test(name)) continue;
    if (env.has(name)) return null;
    env.set(name, value);
  }
  const count = env.get("GIT_CONFIG_COUNT") ?? "0";
  if (!["0", "2", "4"].includes(count) || CONFIG_PAIRS.some((_, i) =>
    [`GIT_CONFIG_KEY_${i}`, `GIT_CONFIG_VALUE_${i}`].some((key) => env.has(key) !== (i < Number(count))))) return null;
  if (PATH_ENV.some((key) => env.has(key) && !absolute(env.get(key))) || !pathDirs(env).every(absolute)) return null;
  const driveHome = `${env.get("HOMEDRIVE") ?? ""}${env.get("HOMEPATH") ?? ""}`;
  return (env.has("HOMEDRIVE") || env.has("HOMEPATH")) && !absolute(driveHome) ? null : env;
}

const GIT = gitOn((process.env.PATH ?? "").split(path.delimiter).filter(absolute));

/** The few accepted global flags; only one absolute -C may change the directory. */
function parse(args) {
  let change;
  const kept = [];
  let i = 0;
  for (; ; i++) {
    if (args[i] === "-C" && change === undefined && absolute(args[i + 1])) change = args[++i];
    else if (args[i] === "-c" && GLOBAL_CONFIG.has(args[i + 1])) kept.push("-c", args[++i]);
    else if (args[i] === "--no-optional-locks") kept.push(args[i]);
    else break;
  }
  const words = args.slice(i), query = classify(words);
  return query && { change, kept: [...kept, ...words], query };
}

function entered(folder, track) {
  const real = realpathSync.native(track(folder));
  if (!stat(track(real))?.isDirectory()) throw new Error("not a folder");
  accessSync(`${real}${path.sep}.`, fs.constants.X_OK);
  return real;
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
    const target = /^gitdir: ([^\r\n]+)[\r\n]*$/.exec(link ?? "")?.[1];
    if (!absolute(target)) return null;
    gitDir = realpathSync.native(track(target));
  } else if (!dotGit.isDirectory()) return null;
  const common = read(track(path.join(gitDir, "commondir")), "utf8");
  const target = common?.replace(/[\r\n]+$/, "");
  // Resolve the gitdir first, before ascending from it. ../.. is what Git writes for a linked worktree.
  const commonDir = target === undefined ? gitDir : target === "../.." ? path.dirname(path.dirname(gitDir)) :
    absolute(target) && target === target.trimEnd() ? realpathSync.native(track(target)) : null;
  if (!commonDir) return null;
  const complete = /^(ref: *refs\/|[0-9a-f]{40})/.test(read(track(path.join(gitDir, "HEAD"))) ?? "") && stat(track(path.join(commonDir, "objects")))?.isDirectory() && stat(track(path.join(commonDir, "refs")))?.isDirectory();
  return complete && !exists(track(path.join(commonDir, "reftable"))) ? { root, gitDir, commonDir, link, common } : null;
}

/** Contents that decide an allowed question: configs, HEAD, loose/packed refs and the named ref (including pseudorefs such as MERGE_HEAD). */
function fingerprint({ gitDir, commonDir, link, common }, query, checkWarnings, track) {
  const configs = [read(track(path.join(commonDir, "config"))), read(track(path.join(gitDir, "config.worktree")))];
  if (configs.some(externalConfig) || (query.id && query.revision.length === 40 && /objectformat/i.test(configs[0] ?? ""))) return null;
  const packed = read(track(path.join(commonDir, "packed-refs")));
  const parts = [gitDir, commonDir, link, common, ...configs, packed, readRef(track(path.join(gitDir, "HEAD")))];
  if (checkWarnings && query.revision && ambiguous(query.revision, gitDir, commonDir, packed)) return null;
  for (const dir of new Set([commonDir, gitDir])) {
    if (query.remote && ["remotes", "branches"].some((name) => {
      const folder = track(path.join(dir, name));
      return exists(folder) && readdirSync(folder).length > 0;
    })) return null;
    if (query.revision) parts.push(readRef(track(path.join(dir, query.revision))));
    addRefs(path.join(dir, "refs"), parts, track);
  }
  return parts;
}

// With default stdio execFileSync prints stderr even on success, but only returns stdout. Let git print ambiguous-ref warnings itself.
function ambiguous(name, gitDir, commonDir, packed) {
  const choices = [name, `refs/${name}`, `refs/tags/${name}`, `refs/heads/${name}`, `refs/remotes/${name}`, `refs/remotes/${name}/HEAD`];
  const packedNames = new Set((packed ?? "").split("\n").map((line) => /^[\da-f]+ (.+)$/.exec(line)?.[1]));
  return choices.filter((ref) => stat(path.join(gitDir, ref))?.isFile() || stat(path.join(commonDir, ref))?.isFile() || packedNames.has(ref)).length > 1;
}

function readRef(file) {
  const text = read(file);
  if (text?.startsWith("ref:")) {
    const target = text.slice(4).trim();
    if (!target.startsWith("refs/") || !plainName(target)) throw new Error("a symref target outside plain refs");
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

// Includes read other settings; an explicit core.worktree follows a path whose target can change without rewriting the config.
const externalConfig = (text) => /\[\s*include|(?:^|[\n\]])[ \t]*worktree(?=\s|=|$)/i.test(text ?? "");
let systemFiles;
/** Ask the installed git where its system config lives, once per test process. Older Git or an uncertain answer means no reuse. */
function systemConfig() {
  if (systemFiles === undefined) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
    const r = real.spawnSync(GIT, ["var", "GIT_CONFIG_SYSTEM"], { env, encoding: "utf8", windowsHide: true, timeout: 1000 });
    const files = r.stdout?.replace(/\r?\n$/, "").split(/\r?\n/);
    systemFiles = r.status === 0 && files?.every(absolute) ? files : null;
  }
  return systemFiles;
}

/** Global and system config contents, unless they refer to untracked paths. */
function settingsOf(env, track) {
  const system = env.get("GIT_CONFIG_NOSYSTEM") === "1" ? [] : systemConfig();
  if (!system) return null;
  const named = env.get("GIT_CONFIG_GLOBAL"), home = env.get("HOME");
  const homes = home ? [home] : WIN ? [`${env.get("HOMEDRIVE") ?? ""}${env.get("HOMEPATH") ?? ""}`, env.get("USERPROFILE")].filter(Boolean) : [];
  if (!named && !homes.length) return null;
  const files = named ? [named] : homes.flatMap((h) => [path.join(h, ".gitconfig"), path.join(env.get("XDG_CONFIG_HOME") ?? path.join(h, ".config"), "git", "config")]);
  const texts = [...system, ...files].map((f) => read(track(f)));
  return texts.some(externalConfig) ? null : texts;
}

function plainName(name) {
  return /^[A-Za-z0-9_]/.test(name) && !/[^A-Za-z0-9_./-]|\.\.|-g[0-9a-f]+$/i.test(name) &&
    !/^(?:main-worktree|worktrees)\//.test(name) && name.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".") && !/\.lock$/i.test(part));
}

/** Whole shapes, not a list of flags to mix and match. Mark only known refusals as eligible outside a repo. */
function classify(args) {
  const [sub, flag, arg] = args;
  if (args.length === 2 && sub === "rev-parse" && LAYOUT.has(flag)) return { outside: true, superproject: flag === "--show-superproject-working-tree" };
  if (args.length === 1 && sub === "remote") return { outside: true, remote: true };
  if (args.length === 3 && sub === "remote" && flag === "get-url" && plainName(arg)) return { remote: true };
  if (args.length === 3 && sub === "config" && flag === "--get" && /^[A-Za-z][A-Za-z0-9-]*\.[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(arg) && !/\s/.test(arg)) return {};
  if (OUTSIDE_ONLY.has(args.join("\0"))) return { outside: true, outsideOnly: true };
  const prefix = args.slice(0, -1).join("\0"), revision = args.at(-1);
  const verify = prefix === "rev-parse\0--verify" || prefix === "rev-parse\0-q\0--verify";
  const revParse = verify || ["rev-parse", "rev-parse\0--abbrev-ref", "rev-parse\0--symbolic-full-name"].includes(prefix);
  const symbolic = ["symbolic-ref\0--short\0-q", "symbolic-ref\0--quiet\0--short"].includes(prefix);
  if (!(revParse || symbolic) || !plainName(revision)) return null;
  const id = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(revision);
  if (!id && /^[0-9a-f]{4,63}$/i.test(revision)) return null;
  return { revision, id, checkFile: revParse && !verify, outside: true };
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
    if (globalThis[OFF] || file !== "git" || GIT === null || !strings(args, (a) => !a.includes("\0"))) return null;
    const parsed = parse(args);
    if (!parsed || (options !== undefined && !record(options))) return null;
    for (const name of Object.keys(options ?? {})) if (!OPTIONS.has(name) || !("value" in data(options, name))) return null;
    const o = { ...options };
    const { cwd = process.cwd(), env: source = process.env, encoding, stdio, maxBuffer, windowsHide, timeout, killSignal } = o;
    if (!absolute(cwd)) return null;
    if (stdio !== undefined && stdio !== "pipe" && !(Array.isArray(stdio) && stdio.length === 3 && strings(stdio, (s) => s === "pipe" || s === "ignore"))) return null;
    if (encoding !== undefined && encoding !== "utf8" && encoding !== "buffer") return null;
    if (maxBuffer !== undefined && (!Number.isFinite(maxBuffer) || maxBuffer < 0)) return null;
    if (windowsHide !== undefined && typeof windowsHide !== "boolean") return null;
    if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1000 || timeout > 2 ** 31 - 1)) return null;
    if (killSignal !== undefined && killSignal !== "SIGTERM" && killSignal !== "SIGKILL") return null;
    const env = envPart(source);
    if (!env) return null;
    const start = entered(cwd, track);
    if (gitOn(WIN ? [start, ...pathDirs(env)] : pathDirs(env), track) !== GIT) return null;
    const { change, kept, query } = parsed;
    const dir = change === undefined ? start : entered(change, track), where = locate(dir, track);
    if (!where || (where.root === undefined ? !query.outside : query.outsideOnly)) return null;
    const settings = settingsOf(env, track);
    if (!settings) return null;
    const shape = [call, Object.hasOwn(o, "encoding"), encoding, stdio, Object.hasOwn(o, "maxBuffer"), maxBuffer, windowsHide, timeout, killSignal, [...env].sort(([a], [b]) => (a < b ? -1 : 1)), settings];
    let parts = ["outside", where.mount, kept]; // a known refusal does not name the folder (other than the mount)
    if (where.root !== undefined) {
      if ((query.superproject && enclosed(where.root, track)) || (query.checkFile && exists(track(path.join(dir, query.revision))))) return null;
      const print = fingerprint(where, query, call === "execFileSync" && stdio === undefined, track);
      if (!print) return null;
      parts = ["inside", change ?? cwd, dir, args, print];
    }
    return { key: createHash("sha256").update(JSON.stringify([shape, parts])).digest("base64"), asked: [call, file, args, options], command: [file, ...args].join(" "), id: query.id };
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
  if (!q || (q.id && status !== 0)) return;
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
