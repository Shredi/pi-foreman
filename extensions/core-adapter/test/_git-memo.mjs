// For this repository's tests only: first ask real Git, then reuse only the exact argv below for
// symbolic-ref origin/HEAD, rev-parse --verify HEAD or MERGE_HEAD, remote, and rev-parse
// --show-toplevel, --show-superproject-working-tree or --git-common-dir. Changes to call options,
// environment, repository layout, HEAD/refs or config invalidate the answer. Anything else, including
// dependencies not readable as plain files/directories, goes to Git. Async misses also check file/dir stamps.
// gitMemoOff() disables reuse. The hit hook receives (args, options, { call, error, value }).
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
// Compare entire argument lists; the observed prefixes and flags are not interchangeable.
const QUESTIONS = new Map([
  ["symbolic-ref --short -q refs/remotes/origin/HEAD", "origin"],
  ["--no-optional-locks rev-parse --verify HEAD", "head"],
  ["rev-parse -q --verify HEAD", "head"],
  ["rev-parse -q --verify MERGE_HEAD", "merge"],
  ["remote", "remote"],
  ["rev-parse --show-toplevel", "top"],
  ["--no-optional-locks rev-parse --show-toplevel", "top"],
  ["-c core.quotepath=off rev-parse --show-toplevel", "top"],
  ["rev-parse --show-superproject-working-tree", "super"],
  ["--no-optional-locks rev-parse --git-common-dir", "common"],
  ["-c core.quotepath=off rev-parse --git-common-dir", "common"],
].map(([args, kind]) => [args.replaceAll(" ", "\0"), kind]));

const answers = new Map();

/** From now on this process asks real git every time. */
export function gitMemoOff() {
  globalThis[OFF] = true;
}

const stat = (file) => statSync(file, { throwIfNoEntry: false });
const lstat = (file) => lstatSync(file, { throwIfNoEntry: false });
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

// Missing is a known state; links, unexpected types and other errors end the lookup.
function plain(file, type) {
  const s = lstat(file);
  if (s && !s[type]()) throw new Error("not a plain file or directory");
  return s !== undefined;
}
const read = (file, encoding = "latin1") => plain(file, "isFile") ? readFileSync(file, encoding) : null;
function directory(file) {
  if (!plain(file, "isDirectory")) return false;
  accessSync(file, fs.constants.X_OK);
  return true;
}

/** Gitfiles and commondir may name a directory outside the discovered checkout. */
function plainTarget(file, track) {
  for (let at = file; ; at = path.dirname(at)) {
    if (!directory(track(at))) return null;
    if (at === path.dirname(at)) return realpathSync.native(file);
  }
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

function entered(folder, track) {
  const real = realpathSync.native(track(folder));
  if (!directory(track(real))) throw new Error("not a folder");
  return real;
}

/** What git finds from the real path `dir` upwards: a repository, `{ mount }` for none, or null when only git can tell. */
function locate(dir, track) {
  const { dev } = statSync(track(dir));
  for (let at = dir; ; ) {
    const dotGit = lstat(track(path.join(at, ".git")));
    if (dotGit) return repository(at, dotGit, track);
    if (lstat(track(path.join(at, "HEAD")))) return null; // a bare repository, or inside a git dir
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
    gitDir = plainTarget(target, track);
  } else if (!dotGit.isDirectory()) return null;
  if (!gitDir) return null;
  const common = read(track(path.join(gitDir, "commondir")), "utf8");
  const target = common?.replace(/[\r\n]+$/, "");
  const commonDir = target === undefined ? gitDir : target === "../.." ? path.dirname(path.dirname(gitDir)) :
    absolute(target) && target === target.trimEnd() ? plainTarget(target, track) : null;
  if (!commonDir) return null;
  const head = readRef(track(path.join(gitDir, "HEAD")));
  const complete = /^(ref: *refs\/|[0-9a-f]{40})/.test(head ?? "") &&
    directory(track(path.join(commonDir, "objects"))) && directory(track(path.join(commonDir, "refs")));
  if (!complete || lstat(track(path.join(commonDir, "reftable")))) return null;
  const owners = [statSync(track(root)).uid, dotGit.uid, statSync(track(gitDir)).uid];
  return { root, gitDir, commonDir, link, common, head, owners };
}

/** Contents, not file times: a ref or config can change without changing its size or timestamp. */
function fingerprint({ gitDir, commonDir, link, common, head, owners }, query, track) {
  const configs = [read(track(path.join(commonDir, "config"))), read(track(path.join(gitDir, "config.worktree")))];
  if (configs.some(externalConfig)) return null;
  const parts = [gitDir, commonDir, link, common, head, owners, ...configs];
  for (const dir of new Set([commonDir, gitDir])) {
    parts.push(read(track(path.join(dir, "packed-refs"))));
    if (query === "merge") parts.push(readRef(track(path.join(dir, "MERGE_HEAD"))));
    if (query === "remote" && ["remotes", "branches"].some((name) => {
      const folder = track(path.join(dir, name));
      return directory(folder) && readdirSync(folder).length > 0;
    })) return null;
    addRefs(path.join(dir, "refs"), parts, track);
  }
  return parts;
}

function readRef(file) {
  const text = read(file);
  // Git can follow a text symref outside the loose-refs tree too; those targets are not in the key.
  if (text?.startsWith("ref:")) {
    const target = text.slice(4).trim();
    if (!target.startsWith("refs/") || /[\\\0:]|(?:^|\/)\.\.?(?:\/|$)/.test(target)) throw new Error("a symref target outside plain refs");
  }
  return text;
}

function addRefs(dir, parts, track) {
  if (!directory(track(dir))) return;
  parts.push(dir);
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) addRefs(file, parts, track);
    else parts.push(file, readRef(track(file)));
  }
}

// These settings can read other files or follow paths not in the key.
const externalConfig = (text) => /\[\s*(?:include|safe\b)|(?:^|[\n\]])\s*worktree(?=\s|=|$)/i.test(text ?? "");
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

/** Whether a folder above `root` has a `.git`. */
function enclosed(root, track) {
  for (let at = root; at !== path.dirname(at); ) {
    at = path.dirname(at);
    if (lstat(track(path.join(at, ".git"))) || lstat(track(path.join(at, "HEAD")))) return true;
  }
  return false;
}

/** The call as a question the memory may answer, `{ key, ... }`, or null: then it goes to git unchanged. */
function question(call, file, args, options, track = identity) {
  try {
    if (globalThis[OFF] || file !== "git" || GIT === null || !strings(args, (a) => !a.includes("\0"))) return null;
    const query = QUESTIONS.get(args.join("\0"));
    if (!query || (options !== undefined && !record(options))) return null;
    for (const name of Object.keys(options ?? {})) if (!OPTIONS.has(name) || !("value" in data(options, name))) return null;
    const o = { ...options };
    const { cwd = process.cwd(), env: source = process.env, encoding, stdio, maxBuffer, windowsHide, timeout, killSignal } = o;
    // With default stdio execFileSync can print warnings on success that it does not return.
    if (!absolute(cwd) || (call === "execFileSync" && stdio === undefined)) return null;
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
    const where = locate(start, track);
    if (!where) return null;
    const settings = settingsOf(env, track);
    if (!settings) return null;
    const shape = [call, args, Object.hasOwn(o, "encoding"), encoding, stdio, Object.hasOwn(o, "maxBuffer"), maxBuffer, windowsHide, timeout, killSignal, [...env].sort(([a], [b]) => (a < b ? -1 : 1)), settings];
    let parts = ["outside", where.mount]; // the refusal does not name the folder, except for the mount
    if (where.root !== undefined) {
      if (query === "super" && enclosed(where.root, track)) return null;
      const print = fingerprint(where, query, track);
      if (!print) return null;
      parts = ["inside", cwd, start, print];
    }
    return { key: createHash("sha256").update(JSON.stringify([shape, parts])).digest("base64"), asked: [call, file, args, options] };
  } catch {
    return null;
  }
}

/** A copy of an answer: fresh buffers and arrays (one buffer under two names stays one) and a fresh error. */
function copyOf({ error, value }) {
  const seen = new Map();
  const copy = (v) => {
    if (!Buffer.isBuffer(v) && !Array.isArray(v)) return v;
    if (!seen.has(v)) seen.set(v, Array.isArray(v) ? v.map(copy) : Buffer.from(v));
    return seen.get(v);
  };
  const fields = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, copy(v)]));
  const fresh = error ? Object.assign(new Error(error.message), fields(error)) : null;
  const isRecord = value !== null && typeof value === "object" && !Buffer.isBuffer(value) && !Array.isArray(value);
  return { error: fresh, value: isRecord ? fields(value) : copy(value) };
}

/** The remembered answer of a question, as a copy; undefined when git must be asked. */
function recall(q) {
  const known = q && answers.get(q.key);
  if (!known) return undefined;
  const [call, , args, options] = q.asked;
  globalThis[HIT]?.(args, options, { call, error: known.error, value: known.value });
  return copyOf(known);
}

/** Remembers an answer of real git, unless the repository, a setting or the call changed while git ran. */
function keep(q, error, value, before) {
  if (!q) return;
  const after = before && stamp();
  if (question(...q.asked, after?.track)?.key !== q.key) return;
  if (before && (before.files.size !== after.files.size || [...before.files].some(([file, info]) => after.files.get(file) !== info))) return;
  answers.set(q.key, copyOf({ error, value }));
}

cp.spawnSync = function (file, args, options) {
  const q = question("spawnSync", file, args, options);
  const known = recall(q);
  if (known) return known.value;
  const result = real.spawnSync.apply(this, arguments);
  if (!result.error && !result.signal && typeof result.status === "number") keep(q, null, result);
  return result;
};

cp.execFileSync = function (file, args, options) {
  const q = question("execFileSync", file, args, options);
  const known = recall(q);
  if (known?.error) throw known.error;
  if (known) return known.value;
  let value;
  try {
    value = real.execFileSync.apply(this, arguments);
  } catch (error) {
    if (typeof error?.status === "number" && !error.signal && error.code === undefined) keep(q, error, undefined);
    throw error;
  }
  keep(q, null, value);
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
    if (!error || (typeof error.code === "number" && !error.killed && !error.signal)) keep(stamped, error, value, before);
    return Reflect.apply(done, this, arguments);
  });
};
// `util.promisify(execFile)` stays the original's own version, which starts git each time
Object.defineProperty(cp.execFile, promisify.custom, Object.getOwnPropertyDescriptor(real.execFile, promisify.custom));

syncBuiltinESMExports();
