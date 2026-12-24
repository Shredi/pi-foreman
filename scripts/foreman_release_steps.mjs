// "After update" steps (D283): one JSON file per step under config/after-update/. `foreman setup` and the doctor print the steps this
// install has not seen; the release step stamps them with a version; release notes list them by version range.
//   node scripts/foreman_release_steps.mjs stamp <version>   fill the empty `release` of every step
//   node scripts/foreman_release_steps.mjs list <from>..<to> steps with from < release <= to
//   node scripts/foreman_release_steps.mjs check             validate every file (CI)
// `check` and `list` read another package's steps with `--dir <package root> --package <name>` (docs/overlays.md); `list` without a range then prints
// every step. Such a package is untrusted data: its files are only read, under the confinement rule of confinedStepsDir.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const KINDS = ["setup", "config", "restart", "reload", "manual"];
const VERSION_RE = /^\d+\.\d+\.\d+(-rc\.\d+)?$/;
const VERSION_HINT = "x.y.z or x.y.z-rc.N";
const OWN = "pi-foreman";
const MAX_BYTES = 256 * 1024;
export const stepsDir = () => path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "config", "after-update");
export const seenFile = (agentDir) => path.join(agentDir, "pi-foreman", "state", "after-update.json");

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** A package name as a file-safe, unique prefix: every character outside `[a-z0-9-]` becomes `-`, then `-` and 6 hex digits of the name's SHA-256. */
export const packageSlug = (name) => `${name.replace(/[^a-z0-9-]/g, "-")}-${createHash("sha256").update(name).digest("hex").slice(0, 6)}`;

function confinedFile(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) throw new Error(`${path.basename(file)}: missing`);
  if (!st.isFile()) throw new Error(`${path.basename(file)}: not a regular file (links are refused)`);
  if (st.size > MAX_BYTES) throw new Error(`${path.basename(file)}: larger than ${MAX_BYTES / 1024} KiB`);
}

/**
 * The path of the dir, or with `what` "file" of the file, `rel` below the real path `base` of an untrusted package copy. Throws unless `rel` is relative
 * without `..`, every dir on it is a real one (no symbolic link, no junction) below `base`, and the file passes confinedFile. `key` and `what` name the
 * declaration and its target in the error text.
 */
function confinedPath(base, rel, key, what) {
  // Both separators on every OS, so a package is judged the same everywhere; the win32 root covers `/x`, `C:\x`, `C:x` and `\\host\share`.
  const parts = typeof rel === "string" ? rel.split(/[\\/]/) : [];
  if (!parts.join("") || path.win32.parse(rel).root !== "" || parts.includes("..")) throw new Error(`${key} must be a relative path without "..", not ${JSON.stringify(rel)}`);
  let dir = base;
  for (const [i, part] of parts.entries()) {
    dir = path.join(dir, part);
    if (what === "file" && i === parts.length - 1) {
      confinedFile(dir);
      break;
    }
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st) throw new Error(`the declared ${what} is missing: ${rel}`);
    if (!st.isDirectory()) throw new Error(`the declared ${what} is not a real directory (links are refused): ${rel}`);
  }
  const below = path.relative(base, fs.realpathSync(dir));
  if (below === "" || below.split(path.sep)[0] === ".." || path.isAbsolute(below)) throw new Error(`the declared ${what} is not below the package: ${rel}`);
  return dir;
}

/** The parsed JSON file `rel` of the package copy at `root`, read under the same rule; undefined when `rel` is undefined. `key` names what declares it. */
export function confinedJson(root, rel, key) {
  if (rel === undefined) return undefined;
  const file = confinedPath(fs.realpathSync(root), rel, key, "file");
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { throw new Error(`${rel}: not valid JSON (${e.message})`); }
}

/**
 * The after-update dir that the package copy at `root` declares in `pi.foreman.afterUpdate`, or null when it declares none. The copy is untrusted: throws
 * unless the declared path is relative without `..`, every dir on it is a real one (no symbolic link, no junction) below the copy's real path, and the
 * manifest and each step file are regular files of at most 256 KiB. `root` itself is the caller's and may be reached through a link.
 */
export function confinedStepsDir(root, name) {
  const base = fs.realpathSync(root);
  const manifest = path.join(base, "package.json");
  confinedFile(manifest);
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(manifest, "utf8")); } catch (e) { throw new Error(`package.json: not valid JSON (${e.message})`); }
  if (pkg?.name !== name) throw new Error(`package.json names ${JSON.stringify(pkg?.name)}, not ${JSON.stringify(name)}`);
  const rel = pkg.pi?.foreman?.afterUpdate;
  if (rel === undefined) return null;
  const dir = confinedPath(base, rel, "pi.foreman.afterUpdate", "after-update dir");
  for (const f of fs.readdirSync(dir)) if (f.endsWith(".json")) confinedFile(path.join(dir, f));
  return dir;
}

/** Every step file as `{file, stem, step}` (step is the parsed JSON, or null with `error`), sorted by file name. */
function readAll(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => {
    const file = path.join(dir, f);
    const stem = f.slice(0, -5);
    try { return { file, stem, step: JSON.parse(fs.readFileSync(file, "utf8")) }; } catch (e) { return { file, stem, step: null, error: e.message }; }
  });
}

/** Problems of the step files, as strings; empty when all are valid. A package other than pi-foreman needs a `release` and its slug as id prefix on every step. */
export function checkSteps(dir = stepsDir(), pkg = OWN) {
  const problems = [];
  const ids = new Set();
  for (const { file, stem, step, error } of readAll(dir)) {
    const name = path.basename(file);
    if (!step) { problems.push(`${name}: not valid JSON (${error})`); continue; }
    if (!isObj(step)) { problems.push(`${name}: must be a JSON object`); continue; }
    if (typeof step.id !== "string" || step.id === "") problems.push(`${name}: id is missing`);
    else if (step.id !== stem) problems.push(`${name}: id "${step.id}" differs from the file name "${stem}"`);
    if (typeof step.id === "string") {
      if (ids.has(step.id)) problems.push(`${name}: duplicate id "${step.id}"`);
      ids.add(step.id);
      if (pkg !== OWN && !step.id.startsWith(packageSlug(pkg))) problems.push(`${name}: id "${step.id}" must start with "${packageSlug(pkg)}"`);
    }
    if (!KINDS.includes(step.kind)) problems.push(`${name}: unknown kind ${JSON.stringify(step.kind)} (use ${KINDS.join(", ")})`);
    if (typeof step.text !== "string" || step.text.trim() === "") problems.push(`${name}: text is missing`);
    if (step.settings !== undefined) {
      if (!Array.isArray(step.settings) || step.settings.some((s) => !isObj(s) || typeof s.key !== "string" || !("default" in s))) problems.push(`${name}: settings must be a list of {key, default}`);
    }
    if (step.removed !== undefined && (!Array.isArray(step.removed) || step.removed.some((k) => typeof k !== "string" || k === ""))) problems.push(`${name}: removed must be a list of setting keys`);
    if (pkg !== OWN && !step.release) problems.push(`${name}: release is missing (${VERSION_HINT})`);
    if (step.release !== undefined && step.release !== "" && !(typeof step.release === "string" && VERSION_RE.test(step.release))) problems.push(`${name}: malformed release ${JSON.stringify(step.release)} (use ${VERSION_HINT}${pkg === OWN ? " or leave it empty" : ""})`);
  }
  return problems;
}

/** The valid steps (invalid files are skipped; `check` reports them). */
export function loadSteps(dir = stepsDir()) {
  return readAll(dir).filter((r) => isObj(r.step) && r.step.id === r.stem && KINDS.includes(r.step.kind) && typeof r.step.text === "string").map((r) => r.step);
}

/** The ids already shown, or null when there is no state file (or it is unreadable). */
export function readSeen(agentDir) {
  try {
    const j = JSON.parse(fs.readFileSync(seenFile(agentDir), "utf8"));
    return isObj(j) && Array.isArray(j.seen) ? j.seen.filter((x) => typeof x === "string") : null;
  } catch { return null; }
}

export function writeSeen(agentDir, ids) {
  const file = seenFile(agentDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ seen: [...new Set(ids)].sort() }, null, 2)}\n`);
}

/** Steps whose id is not in `seen`. */
export const unseenSteps = (steps, seen) => steps.filter((s) => !seen.includes(s.id));

/** Printable lines, grouped by kind, new settings with their defaults, then removed ones; empty for no steps. */
export function stepLines(steps) {
  if (!steps.length) return [];
  const out = [`After update: ${steps.length} step${steps.length === 1 ? "" : "s"} for this install`];
  for (const kind of KINDS) {
    const group = steps.filter((s) => s.kind === kind);
    if (!group.length) continue;
    out.push(`  ${kind}:`);
    for (const s of group) {
      out.push(`    - ${s.text} (${s.id})`);
      for (const st of s.settings ?? []) out.push(`        new setting ${st.key}, default ${JSON.stringify(st.default)}`);
      for (const key of s.removed ?? []) out.push(`        removed setting ${key}`);
    }
  }
  return out;
}

/** Doctor lines for an install: `INFO` lines, nothing recorded. Without a state file: a note, then every step. */
export function afterUpdateLines(agentDir, dir = stepsDir()) {
  const seen = readSeen(agentDir);
  const out = seen === null ? ["INFO after-update: no record yet, run foreman setup"] : [];
  for (const l of stepLines(unseenSteps(loadSteps(dir), seen ?? []))) out.push(`INFO ${l}`);
  return out;
}

// x.y.z-rc.N sorts before x.y.z and by N among rcs (Infinity marks the final release).
const parseVersion = (v) => { const [core, rc] = v.split("-rc."); return [...core.split(".").map(Number), rc === undefined ? Infinity : Number(rc)]; };
function cmp(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/** Steps with a release in (from, to]: the steps that apply when updating from `from` to `to`. */
export function stepsInRange(steps, from, to) {
  for (const v of [from, to]) if (!VERSION_RE.test(v)) throw new Error(`not a version (${VERSION_HINT}): ${v}`);
  return steps.filter((s) => typeof s.release === "string" && VERSION_RE.test(s.release) && cmp(s.release, from) > 0 && cmp(s.release, to) <= 0);
}

/** Fill the empty `release` of every step with `version`; returns the ids changed. */
export function stampSteps(version, dir = stepsDir()) {
  if (!VERSION_RE.test(version)) throw new Error(`not a version (${VERSION_HINT}): ${version}`);
  const changed = [];
  for (const { file, step } of readAll(dir)) {
    if (!isObj(step) || (step.release !== undefined && step.release !== "")) continue;
    fs.writeFileSync(file, `${JSON.stringify({ ...step, release: version }, null, 2)}\n`);
    changed.push(step.id);
  }
  return changed;
}

/** One output line: a run of control, format (bidi, zero-width) and line-separator characters becomes a space, so package text cannot forge a line or drive the terminal. */
const clean = (line) => String(line).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");
const say = (line) => console.log(clean(line));
const complain = (line) => console.error(clean(line));

function usage() {
  console.error("usage: foreman_release_steps.mjs check | stamp <version> | list <from>..<to>\n       foreman_release_steps.mjs check | list [<from>..<to>]  --dir <package root> --package <name>");
  return 2;
}

function main(argv) {
  let args;
  try { args = parseArgs({ args: argv, allowPositionals: true, options: { dir: { type: "string" }, package: { type: "string" } } }); } catch (e) { complain(e.message); return usage(); }
  const [cmd, arg] = args.positionals;
  const { dir: root, package: pkg } = args.values;
  if (Boolean(root) !== Boolean(pkg) || (root && cmd === "stamp")) return usage();
  const ranged = arg?.includes("..");
  if (!(cmd === "check" || (cmd === "stamp" && arg) || (cmd === "list" && (ranged || (root && !arg))))) return usage();
  try {
    const dir = root ? confinedStepsDir(root, pkg) : stepsDir();
    if (dir === null) { say(`after-update: ${pkg} declares no steps`); return 0; }
    const problems = checkSteps(dir, pkg);
    if (problems.length) { for (const p of problems) complain(p); return 1; }
    if (cmd === "check") {
      say(`after-update: ${loadSteps(dir).length} step(s) valid`);
    } else if (cmd === "stamp") {
      const ids = stampSteps(arg);
      say(ids.length ? `stamped ${arg}: ${ids.join(", ")}` : "no unstamped steps");
    } else {
      const steps = ranged ? stepsInRange(loadSteps(dir), ...arg.split("..")) : loadSteps(dir);
      const byRelease = Map.groupBy(steps, (s) => s.release || "");
      for (const rel of [...byRelease.keys()].sort((a, b) => (a && b ? cmp(a, b) : a ? -1 : 1))) {
        say(rel || "no release yet");
        for (const l of stepLines(byRelease.get(rel)).slice(1)) say(l);
      }
    }
    return 0;
  } catch (e) { complain(e.message); return 1; }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
