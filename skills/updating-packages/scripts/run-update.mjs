// The program inside every update script (skill updating-packages): dry run, update and undo of one Pi package. `update-package.mjs write` puts this file,
// the three modules it imports and the checked data of one update into the shell file the owner approves, so that file needs nothing of an installed
// pi-foreman: its copy in `run/` still undoes the update when the package it updated is pi-foreman itself. Only `node:` imports and modules without
// imports of their own may be added here. The checks before a change are exported, because `update-package.mjs` applies the same ones first.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { gitRefOf, isGitSource, npmSpecOf, quietEnv } from "../../../extensions/core-adapter/pkgfeed.ts";
import { highest, isOffer, parseSemver } from "../../../extensions/core-adapter/pkgversion.ts";
import { dropLock, takeWaitLock, withFileLock, writeTextAtomic } from "../../../extensions/core-adapter/statefile.ts";

const WINDOWS = process.platform === "win32";
/** Limit of a call that only asks a registry, a git server or npm's configuration. */
const ASK_MS = 120_000;
/** The after-update steps setup has shown, `{seen: [id]}`. Internal state, so no output line names it. */
const MARKS = "pi-foreman/state/after-update.json";
/** The files `foreman setup` may write, below the agent dir; the undo puts back what setup changed in them. */
const TRACKED = ["settings.json", "foreman.json", "extensions/subagent/config.json", "pi-foreman/managed.json", MARKS];

/** A refusal or failure with a text for the owner; anything else that is thrown is a fault of this program. */
export class Stop extends Error {}
export const stop = (text) => {
  throw new Stop(text);
};
/** One output line; control and invisible characters of package text become spaces. Written at once, so it stands before the output of the next program. */
export const say = (line) => void fs.writeSync(1, `${String(line).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")}\n`);

export const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
/** A file's JSON; undefined when the file does not exist. */
export function readJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return undefined;
    throw e;
  }
  try {
    return JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return stop(`${file} is not valid JSON`);
  }
}
/** Writes a file at once or not at all, through a link and with the mode it had; `undefined` removes it. */
function writeJson(file, doc) {
  if (doc === undefined) return fs.rmSync(file, { force: true });
  const old = fs.statSync(file, { throwIfNoEntry: false });
  const real = old ? fs.realpathSync(file) : file;
  writeTextAtomic(real, `${JSON.stringify(doc, null, 2)}\n`);
  if (old) fs.chmodSync(real, old.mode & 0o777);
}

// ---- where things are

const updatesHome = (d) => path.dirname(d.updateDir);
const runFile = (d, name) => path.join(d.updateDir, "run", name);
const settingsFile = (d) => path.join(d.agentDir, "settings.json");
const phaseOf = (d) => {
  try {
    return fs.readFileSync(runFile(d, "phase"), "utf8").trim();
  } catch {
    return "";
  }
};
const setPhase = (d, phase) => writeTextAtomic(runFile(d, "phase"), `${phase}\n`);

// ---- other programs: no question, no install hook, stdin closed, a folder without project settings

export function updateEnv(d, base = process.env) {
  const own = { npm_config_ignore_scripts: "true", PI_FOREMAN_PICKER: "off", PI_CODING_AGENT_DIR: d.agentDir };
  const dropped = new Set([...Object.keys(own), "PATH"].map((k) => k.toLowerCase()));
  const kept = Object.fromEntries(Object.entries(base).filter(([k]) => !dropped.has(k.toLowerCase())));
  const before = Object.entries(base).find(([k]) => k.toLowerCase() === "path")?.[1];
  return { ...quietEnv(kept), ...own, PATH: [...d.pathDirs, ...(before ? [before] : [])].join(path.delimiter) };
}

function start(d, words, { show = false, timeout } = {}) {
  const [file, ...args] = words;
  const r = spawnSync(file, args, { cwd: updatesHome(d), env: updateEnv(d), stdio: ["ignore", show ? "inherit" : "pipe", show ? "inherit" : "pipe"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout, windowsHide: true });
  return { ok: !r.error && r.status === 0, out: r.stdout ?? "", why: r.error ? (r.error.code ?? "not started") : r.signal ? `ended by ${r.signal}` : `exit ${r.status}` };
}
/** npm and foreman are shell or batch files on Windows: Git Bash, which runs this script there, starts them without a second quoting. */
const shellFile = (words) => (WINDOWS ? ["sh", "-c", 'exec "$0" "$@"', ...words] : words);
export const npm = (d, args, o) => start(d, shellFile([...d.npmCommand, ...args, "--prefix", path.join(d.agentDir, "npm")]), o);
export const git = (d, args, o) => start(d, ["git", ...args], o);
function pi(d, args) {
  const r = start(d, [process.execPath, d.piCli, ...args], { show: true });
  if (!r.ok) stop(`pi ${args.join(" ")} failed (${r.why})`);
}
function foremanSetup(d) {
  const r = start(d, shellFile([d.foremanBin, "setup", "--no-env"]), { show: true });
  if (!r.ok) stop(`foreman setup failed (${r.why})`);
}
function npmJson(d, args) {
  const r = npm(d, [...args, "--json"], { timeout: ASK_MS });
  if (!r.ok) stop(`npm ${args[0]} gave no answer (${r.why})`);
  try {
    return JSON.parse(r.out);
  } catch {
    return stop(`npm ${args[0]} gave no usable answer`);
  }
}

// ---- what is installed, and what the source offers now

const sourceOf = (entry) => (isMap(entry) ? entry.source : entry);
const entriesOf = (settings) => (Array.isArray(settings?.packages) ? settings.packages : []);

/** Name and version of a manifest; the version is "" when it is no semver string. */
export function manifestOf(dir) {
  const doc = readJson(path.join(dir, "package.json"));
  return { name: doc?.name, version: parseSemver(doc?.version) ? doc.version : "" };
}
export const headOf = (d, dir) => git(d, ["-C", dir, "rev-parse", "HEAD"]).out.trim();
/** The package's entry in the lock file of Pi's npm project. */
export function lockEntryOf(d) {
  const e = readJson(path.join(d.agentDir, "npm", "package-lock.json"))?.packages?.[`node_modules/${d.name}`];
  return { version: e?.version, integrity: typeof e?.integrity === "string" ? e.integrity : "" };
}
/** The commit of exactly this branch, or of this tag (the commit an annotated tag points to); "" when the server lists none. */
export function remoteCommit(d) {
  const ref = d.branch ? `refs/heads/${d.branch}` : `refs/tags/${d.tag}`;
  const r = git(d, ["ls-remote", "--", d.feed, ref, ...(d.branch ? [] : [`${ref}^{}`])], { timeout: ASK_MS });
  if (!r.ok) stop(`the git server gave no answer (${r.why})`);
  const refs = new Map(r.out.split("\n").slice(0, -1).map((l) => l.replace(/\r$/, "").split("\t")).filter((p) => p.length === 2).map(([commit, name]) => [name, commit]));
  return refs.get(`${ref}^{}`) ?? refs.get(ref) ?? "";
}
/** The version the source offers now by the package's own rule: the newest allowed one over an exact pin, else what Pi would install for the entry. */
export function offeredVersion(d) {
  const exact = d.pin === "npm-exact";
  const answer = npmJson(d, exact ? ["view", d.name, "versions"] : ["view", `${d.name}@${npmSpecOf(d.old.source)?.spec || "latest"}`, "version"]);
  const versions = Array.isArray(answer) ? answer : [answer];
  return highest(exact ? versions.filter((v) => isOffer(v, d.old.version)) : versions);
}
/** The checksum npm computes for the version's archive as the registry serves it now. */
const offeredIntegrity = (d) => Object.values(npmJson(d, ["pack", `${d.name}@${d.target.version}`, "--dry-run"]))[0]?.integrity;

const BY_HAND = "this install cannot be checked; update by hand";
/** npm must record what it installs, and must have recorded the installed version; without that nothing proves what an update installed. */
export function checkNpmRecord(d) {
  const root = path.join(d.agentDir, "npm", "node_modules");
  if (!fs.existsSync(d.installedPath) || path.relative(fs.realpathSync(root), fs.realpathSync(d.installedPath)) !== path.normalize(d.name)) stop(`${BY_HAND} (it is not in Pi's npm folder)`);
  const lock = npm(d, ["config", "get", "package-lock"], { timeout: ASK_MS });
  if (!lock.ok || lock.out.trim() !== "true") stop(`${BY_HAND} (npm writes no package-lock.json)`);
  const entry = lockEntryOf(d);
  if (entry.version !== manifestOf(d.installedPath).version || !entry.integrity) stop(`${BY_HAND} (npm's lock file does not describe the installed version)`);
}

/** The installed package is the one the brief and the check saw. */
export function checkInstalled(d) {
  const again = "run the check again: foreman update-check --packages --now";
  if (entriesOf(readJson(settingsFile(d))).filter((e) => sourceOf(e) === d.old.source).length !== 1) stop(`the packages entry ${d.old.source} changed; ${again}`);
  const now = manifestOf(d.installedPath);
  if (now.name !== d.name || now.version !== d.old.version) stop(`the installed version of ${d.name} changed; ${again}`);
  if (d.kind === "npm") return;
  if (git(d, ["-C", d.installedPath, "config", "--get", "remote.origin.url"]).out.trim() !== d.feed) stop(`the git address of ${d.name} changed; ${again}`);
  if (d.old.commit && headOf(d, d.installedPath) !== d.old.commit) stop(`the installed commit of ${d.name} changed; ${again}`);
}

/** The source still gives exactly the target the owner approved. */
export function checkTarget(d) {
  const moved = (what) => stop(`${what} since the update was prepared; prepare it again`);
  if (d.kind === "git") return remoteCommit(d) === d.target.commit || moved(`${d.branch ? `the branch ${d.branch}` : `the tag ${d.tag}`} moved`);
  if (offeredVersion(d) !== d.target.version) moved("the registry offers another version");
  if (offeredIntegrity(d) !== d.target.integrity) moved(`the content of version ${d.target.version} changed`);
}

/** The sessions of a list `[{id, pid}]` whose process still lives. Only "no such process" counts as gone. */
export const livingSessions = (sessions) => sessions.filter(({ pid }) => pidLives(pid));
function pidLives(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== "ESRCH";
  }
}
function checkSessionsGone(d) {
  if (!d.sessionsFile) return;
  const list = readJson(d.sessionsFile)?.sessions;
  if (!Array.isArray(list)) stop(`${d.sessionsFile} is missing: save the list of running sessions first`);
  const living = livingSessions(list);
  if (living.length) stop(`sessions still run: ${living.map((s) => `${s.id} (process ${s.pid})`).join(", ")}. Close them, then run this again.`);
}

function recheck(d) {
  checkSessionsGone(d);
  checkInstalled(d);
  if (d.kind === "npm") checkNpmRecord(d);
  checkTarget(d);
}

// ---- the packages entry and the install

/** A git source with another ref. */
export function atRef(source, ref, sep = "@") {
  const url = source.trim();
  const old = gitRefOf(url);
  return `${old === null ? url : url.slice(0, -(old.length + 1))}${sep}${ref}`;
}
/** Pi's identity of a package entry: the npm name, or host and path of the repository. */
export function identityOf(source) {
  const text = String(source);
  const spec = npmSpecOf(text);
  if (spec) return `npm:${spec.name}`;
  if (!isGitSource(text)) return `local:${text}`;
  const ref = gitRefOf(text);
  const url = text.trim().slice(0, ref === null ? undefined : -(ref.length + 1)).replace(/^git:(?!\/\/)\s*/, "").replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^[^@/]*@/, "");
  return `git:${url.replace(/^([^/:]+)(?::\d+(?=\/))?[:/]\/*/, "$1/").replace(/\/+$/, "").replace(/\.git$/, "")}`;
}
const isOwn = (d, entry) => identityOf(sourceOf(entry)) === identityOf(d.old.source);
const withSource = (entry, source) => (isMap(entry) ? { ...entry, source } : source);

/** Every string this run puts into the package's entry is noted before it is written, so an undo knows the entry as its own at any moment. */
function noteSource(d, source) {
  const file = runFile(d, "sources.json");
  const known = readJson(file) ?? [];
  if (!known.includes(source)) writeJson(file, [...known, source]);
}
function setSource(d, source) {
  noteSource(d, source);
  const settings = readJson(settingsFile(d));
  const packages = entriesOf(settings).map((e) => (isOwn(d, e) ? withSource(e, source) : e));
  if (!isDeepStrictEqual(packages, settings.packages)) writeJson(settingsFile(d), { ...settings, packages });
}
/** Has Pi install exactly this version or commit. The entry names it afterwards. */
function install(d, { version, commit }) {
  if (d.kind === "npm") {
    noteSource(d, `npm:${d.name}@${version}`);
    return pi(d, ["install", `npm:${d.name}@${version}`]);
  }
  const source = atRef(d.old.source, commit);
  setSource(d, source);
  pi(d, ["update", source]);
}
/** What differs between the installed package and `want`; "" when it is exactly that. No code of the package has run before this. */
function difference(d, want) {
  const now = manifestOf(d.installedPath);
  if (now.name !== d.name || now.version !== want.version) return `the installed package is ${now.name} ${now.version}, not ${d.name} ${want.version}`;
  if (d.kind === "git") return headOf(d, d.installedPath) === want.commit ? "" : `the installed commit is not ${want.commit}`;
  const lock = lockEntryOf(d);
  return lock.version === want.version && lock.integrity === want.integrity ? "" : `the content npm installed for ${want.version} is not the expected one`;
}

// ---- settings: every change is recorded as {file, key, old?, new?} or {file, package, old?, new?}; a missing old or new means "not there"

export const DROP = Symbol("not there");
const recorded = (change, side) => (Object.hasOwn(change, side) ? change[side] : DROP);
const change = (where, old, now) => ({ ...where, ...(old === DROP ? {} : { old }), ...(now === DROP ? {} : { new: now }) });
export function getKey(doc, key) {
  let at = doc;
  for (const part of key) {
    if (!isMap(at) || !Object.hasOwn(at, part)) return DROP;
    at = at[part];
  }
  return at;
}
/** `doc` with `key` set or dropped; the maps on the way are copied. */
function withKey(doc, [part, ...rest], value) {
  const out = { ...(isMap(doc) ? doc : {}) };
  if (rest.length) out[part] = withKey(out[part], rest, value);
  else if (value === DROP) delete out[part];
  else out[part] = value;
  return out;
}

/** True when `key` can be set without touching a value the user has: it is missing, and no part of its path holds something else than a map. */
export function isFree(doc, key) {
  let at = doc ?? {};
  for (const part of key) {
    if (!isMap(at)) return false;
    if (!Object.hasOwn(at, part)) return true;
    at = at[part];
  }
  return false;
}
/** The settings of this update applied to the user's config: the new document and the changes, each at the highest key that did not exist before. */
export function applySettings(doc, { set, remove }) {
  const changes = [];
  let now = doc ?? {};
  const step = (key, next) => {
    let depth = 1;
    while (depth < key.length && getKey(now, key.slice(0, depth)) !== DROP) depth++;
    const at = key.slice(0, depth);
    changes.push(change({ file: "foreman.json", key: at }, getKey(now, at), getKey(next, at)));
    now = next;
  };
  for (const { key, value } of set) if (isFree(now, key.split("."))) step(key.split("."), withKey(now, key.split("."), value));
  for (const key of remove) if (getKey(now, key.split(".")) !== DROP) step(key.split("."), withKey(now, key.split("."), DROP));
  return { doc: now, changes };
}

/** The seen marks as a map `{id: true}`, so each mark is a key of its own; undefined for a file that is missing or that setup cannot read either. */
function readMarks(file) {
  try {
    return Object.fromEntries(JSON.parse(fs.readFileSync(file, "utf8")).seen.map((id) => [id, true]));
  } catch {
    return undefined;
  }
}
const readTracked = (dir, file) => (file === MARKS ? readMarks : readJson)(path.join(dir, file));
const writeTracked = (dir, file, doc) => writeJson(path.join(dir, file), file === MARKS && doc ? { seen: Object.keys(doc).sort() } : doc);
const snapshot = (dir) => Object.fromEntries(TRACKED.map((file) => [file, readTracked(dir, file)]).filter(([, doc]) => doc !== undefined));
/** What differs between two snapshots, by top-level key, and in `packages` by entry. The updated package's own entry is not setup's. */
function differences(d, before, after) {
  const out = [];
  for (const file of TRACKED) {
    const [a, b] = [before[file] ?? {}, after[file] ?? {}];
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (file === "settings.json" && key === "packages") continue;
      const [x, y] = [getKey(a, [key]), getKey(b, [key])];
      if (!isDeepStrictEqual(x, y)) out.push(change({ file, key: [key] }, x, y));
    }
  }
  const lists = [before, after].map((s) => new Map(entriesOf(s["settings.json"]).filter((e) => !isOwn(d, e)).map((e) => [identityOf(sourceOf(e)), e])));
  const get = (list, id) => (list.has(id) ? list.get(id) : DROP);
  for (const id of new Set(lists.flatMap((l) => [...l.keys()]))) {
    const [x, y] = lists.map((l) => get(l, id));
    if (!isDeepStrictEqual(x, y)) out.push(change({ file: "settings.json", package: id }, x, y));
  }
  return out;
}
/** `state` with each change taken back whose new value is still there; a value changed since stays. */
function takeBack(state, changes) {
  const files = { ...state };
  const [restored, kept] = [[], []];
  for (const c of changes.toReversed()) {
    const doc = files[c.file];
    const entries = entriesOf(doc);
    const at = c.package === undefined ? -1 : entries.findIndex((e) => identityOf(sourceOf(e)) === c.package);
    const now = c.package === undefined ? getKey(doc, c.key) : at < 0 ? DROP : entries[at];
    const old = recorded(c, "old");
    if (isDeepStrictEqual(now, old)) continue;
    if (!isDeepStrictEqual(now, recorded(c, "new"))) {
      kept.push(c);
      continue;
    }
    restored.push(c);
    if (c.package === undefined) files[c.file] = withKey(doc, c.key, old);
    else files[c.file] = { ...doc, packages: old === DROP ? entries.toSpliced(at, 1) : at < 0 ? [...entries, old] : entries.with(at, old) };
  }
  return { files, restored, kept };
}
const shown = (v) => (v === DROP ? "not set" : JSON.stringify(v));
const nameOf = (c) => `${c.file} ${c.package ?? c.key.join(".")}`;
/** The changes an output line may name. */
const listed = (changes) => changes.filter((c) => c.file !== MARKS);

// ---- dry run, update, undo

function plan(d) {
  const { old, target } = d;
  say(`Update ${d.name}: ${old.version || "no version"} -> ${target.version || "no version"}`);
  say(`Target: ${d.kind === "npm" ? `npm version ${target.version}, checksum ${target.integrity}` : `commit ${target.commit} (${d.branch ? `branch ${d.branch}` : `tag ${d.tag}`})`}`);
  say(`Installed now: ${d.kind === "npm" ? `checksum ${old.integrity}` : `commit ${old.commit}`}`);
  say(`Entry in packages: ${old.source}${target.source === old.source ? " (stays)" : ` -> ${target.source}`}`);
  say(`Install: pi ${d.kind === "npm" ? `install npm:${d.name}@${target.version}` : `update ${atRef(old.source, target.commit)}`}, without the install hooks of the package and its dependencies`);
  const user = readJson(path.join(d.agentDir, "foreman.json"));
  const { changes } = applySettings(user, d.settings);
  if (!changes.length) say("Settings: no change");
  for (const c of changes) say(`Setting ${c.key.join(".")}: ${shown(recorded(c, "old"))} -> ${shown(recorded(c, "new"))}`);
  if (d.setup) say("Then: foreman setup --no-env, which may change packages in settings.json, its managed settings, the intercom configuration and default add-ons");
  say(`Record and undo script: ${path.join(d.updateDir, "run")}`);
}

/** The package's row leaves the stored check result, and a check that still runs loses its claim on the file, so the notice ends now. */
function clearNotice(d) {
  const file = path.join(d.agentDir, "pi-foreman", "state", "updates-state.json");
  withFileLock(`${file}.lock`, () => {
    const state = readJson(file);
    if (isMap(state)) writeJson(file, { ...state, runId: randomBytes(8).toString("hex"), packages: entriesOf(state).filter((row) => row?.name !== d.name) });
  });
}

/** Takes the lock of all updates for `fn`; a lock whose process is gone is taken over. */
function withUpdateLock(d, fn) {
  const file = path.join(updatesHome(d), ".lock");
  const token = takeWaitLock(file, Date.now(), { pid: process.pid, alive: pidLives, staleMs: Infinity });
  if (!token) stop("another update runs; nothing was changed");
  try {
    return fn();
  } finally {
    dropLock(file, token);
  }
}

function update(d, script) {
  for (const name of ["changes.json", "undo-plan.json", "sources.json", "setup-before"]) fs.rmSync(runFile(d, name), { recursive: true, force: true });
  writeTextAtomic(runFile(d, `update-${d.slug}.sh`), script);
  writeJson(runFile(d, "old.json"), d.old);
  setPhase(d, "started");
  try {
    say(`Installing ${d.name} ${d.target.version || d.target.commit}`);
    install(d, d.target);
    setSource(d, d.target.source);
    setPhase(d, "installed");
    const wrong = difference(d, d.target);
    if (wrong) stop(wrong);
    setPhase(d, "verified");
    say("Verified: the installed package is the approved one");

    const config = path.join(d.agentDir, "foreman.json");
    const { doc, changes } = applySettings(readJson(config), d.settings);
    writeJson(runFile(d, "changes.json"), changes);
    setPhase(d, "settings");
    if (changes.length) writeJson(config, doc);
    for (const c of changes) say(`Setting ${c.key.join(".")}: ${shown(recorded(c, "old"))} -> ${shown(recorded(c, "new"))}`);

    if (d.setup) {
      const before = snapshot(d.agentDir);
      for (const file of Object.keys(before)) {
        const copy = path.join(runFile(d, "setup-before"), file);
        fs.mkdirSync(path.dirname(copy), { recursive: true });
        fs.copyFileSync(path.join(d.agentDir, file), copy);
      }
      // always there, because a record without it comes from an older script
      if (!before[MARKS]) writeTracked(runFile(d, "setup-before"), MARKS, {});
      setPhase(d, "setup");
      foremanSetup(d);
      const bySetup = differences(d, before, snapshot(d.agentDir));
      writeJson(runFile(d, "changes.json"), [...changes, ...bySetup]);
      for (const c of listed(bySetup)) say(`Setup changed ${nameOf(c)}: ${shown(recorded(c, "old"))} -> ${shown(recorded(c, "new"))}`);
    }
    setPhase(d, "done");
  } catch (e) {
    say(`The update failed: ${e instanceof Stop ? e.message : e.stack}`);
    say("Putting the old version back");
    undo(d, false);
    stop("the update failed; the old version and settings are back");
  }
  try {
    clearNotice(d);
  } catch {
    say("The update notice could not be cleared; it ends with the next check");
  }
  say(`Updated ${d.name} to ${d.target.version || d.target.commit}`);
}

/** The old version can still be installed: asked before anything changes. */
function checkOldAvailable(d) {
  if (d.kind === "git") return git(d, ["-C", d.installedPath, "cat-file", "-e", `${d.old.commit}^{commit}`]).ok || stop(`the clone no longer holds the old commit ${d.old.commit}; nothing was changed`);
  const r = npm(d, ["view", `${d.name}@${d.old.version}`, "version", "--json"], { timeout: ASK_MS });
  if (!r.ok || r.out.trim() !== JSON.stringify(d.old.version)) stop(`the registry does not answer for ${d.name} ${d.old.version}; nothing was changed`);
}

/** Puts the old version, its entry and the settings back. The caller holds the lock. */
function undo(d, dry) {
  const phase = phaseOf(d);
  if (!phase || phase === "undone") return say(phase ? "This update is already undone" : "This update has changed nothing yet");
  const own = entriesOf(readJson(settingsFile(d))).filter((e) => isOwn(d, e)).map(sourceOf);
  if (own.length !== 1 || ![d.old.source, ...(readJson(runFile(d, "sources.json")) ?? [])].includes(own[0])) stop("the install entry changed since the update; undo by hand. Nothing was changed.");
  checkOldAvailable(d);

  const prior = phase === "undoing" ? readJson(runFile(d, "undo-plan.json")) : undefined;
  const fromPhase = prior?.fromPhase ?? phase;
  // the old setup of an undo that stopped may have written over anything: only that undo's own picture shows what stood there
  const present = snapshot(d.agentDir);
  // the record of an older script holds no marks: those of now stay
  const beforeUndo = prior?.setupStarted ? { [MARKS]: present[MARKS], ...prior.beforeUndo } : present;
  const unrecorded = fromPhase === "setup" ? differences(d, { [MARKS]: beforeUndo[MARKS], ...snapshot(runFile(d, "setup-before")) }, beforeUndo) : [];
  const { files, restored, kept } = takeBack(beforeUndo, [...(readJson(runFile(d, "changes.json")) ?? []), ...unrecorded]);
  files["settings.json"] = { ...files["settings.json"], packages: entriesOf(files["settings.json"]).map((e) => (isOwn(d, e) ? withSource(e, d.old.source) : e)) };
  const rerunSetup = d.setup && ["setup", "done"].includes(fromPhase);

  say(`Undo the update of ${d.name}: back to ${d.old.version || d.old.commit}, entry ${d.old.source}`);
  for (const c of listed(restored)) say(`Back: ${nameOf(c)}: ${shown(recorded(c, "new"))} -> ${shown(recorded(c, "old"))}`);
  for (const c of listed(kept)) say(`Kept, changed since the update: ${nameOf(c)}`);
  if (listed(unrecorded).length) say("Setup was interrupted, so a change made by hand after it is listed under Back too: set it again if you need it");
  if (rerunSetup) say("Then: foreman setup --no-env of the old version");
  if (dry) return;

  const record = { fromPhase, beforeUndo, restored, kept, setupStarted: prior?.setupStarted === true };
  writeJson(runFile(d, "undo-plan.json"), record);
  setPhase(d, "undoing");
  try {
    install(d, d.old);
  } catch (e) {
    setSource(d, own[0]);
    throw e;
  }
  setSource(d, d.old.source);
  const wrong = difference(d, d.old);
  if (wrong) stop(`the old version is not back: ${wrong}`);
  if (rerunSetup) {
    writeJson(runFile(d, "undo-plan.json"), { ...record, setupStarted: true });
    foremanSetup(d);
  }
  for (const file of TRACKED) {
    // a file that did not exist before, and holds nothing now that every change is taken back
    const doc = files[file] && !Object.keys(files[file]).length && restored.some((c) => c.file === file && !Object.hasOwn(c, "old")) ? undefined : files[file];
    if (!isDeepStrictEqual(readTracked(d.agentDir, file), doc)) writeTracked(d.agentDir, file, doc);
  }
  setPhase(d, "undone");
  say(`Undone: ${d.name} is back at ${d.old.version || d.old.commit}`);
}

/** Runs the script `script` with the argument the owner or foreman_script gave. Exit 0: done. 1: stopped, nothing changed or all undone. 2: usage. 3: stopped halfway, undo by hand. */
export function main(d, script, args) {
  const dry = args.includes("--dry-run") || process.env.DRY_RUN === "1";
  const words = args.filter((a) => a !== "--dry-run");
  if (words.length > 1 || (words[0] !== undefined && words[0] !== "undo")) {
    say("usage: sh update-<package>.sh [--dry-run | undo]");
    return 2;
  }
  try {
    if (dry && words[0] === "undo") undo(d, true);
    else if (words[0] === "undo") withUpdateLock(d, () => undo(d, false));
    else {
      const phase = phaseOf(d);
      if (phase && phase !== "undone") stop(`this update already ran (phase ${phase}); undo it first`);
      if (dry) {
        recheck(d);
        plan(d);
        say("Dry run: nothing was changed");
      } else {
        const bytes = fs.readFileSync(script, "utf8");
        withUpdateLock(d, () => {
          recheck(d);
          update(d, bytes);
        });
      }
    }
    return 0;
  } catch (e) {
    say(`Stopped: ${e instanceof Stop ? e.message : e.stack}`);
    const phase = phaseOf(d);
    if (!phase || phase === "undone" || phase === "done") return 1;
    say(`Phase ${phase}: the update stopped halfway. Close Pi and run: sh '${runFile(d, `update-${d.slug}.sh`).replaceAll("\\", "/").replaceAll("'", "'\\''")}' undo`);
    return 3;
  }
}
