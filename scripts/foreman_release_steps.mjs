// "After update" steps (D283): one JSON file per step under config/after-update/. `foreman setup` and the doctor print the steps this
// install has not seen; the release step stamps them with a version; release notes list them by version range.
//   node scripts/foreman_release_steps.mjs stamp <version>   fill the empty `release` of every step
//   node scripts/foreman_release_steps.mjs list <from>..<to> steps with from < release <= to
//   node scripts/foreman_release_steps.mjs check             validate every file (CI)
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const KINDS = ["setup", "config", "restart", "reload", "manual"];
const VERSION_RE = /^\d+\.\d+\.\d+(-rc\.\d+)?$/;
const VERSION_HINT = "x.y.z or x.y.z-rc.N";
export const stepsDir = () => path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "config", "after-update");
export const seenFile = (agentDir) => path.join(agentDir, "pi-foreman", "state", "after-update.json");

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Every step file as `{file, stem, step}` (step is the parsed JSON, or null with `error`), sorted by file name. */
function readAll(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => {
    const file = path.join(dir, f);
    const stem = f.slice(0, -5);
    try { return { file, stem, step: JSON.parse(fs.readFileSync(file, "utf8")) }; } catch (e) { return { file, stem, step: null, error: e.message }; }
  });
}

/** Problems of the step files, as strings; empty when all are valid. */
export function checkSteps(dir = stepsDir()) {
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
    }
    if (!KINDS.includes(step.kind)) problems.push(`${name}: unknown kind ${JSON.stringify(step.kind)} (use ${KINDS.join(", ")})`);
    if (typeof step.text !== "string" || step.text.trim() === "") problems.push(`${name}: text is missing`);
    if (step.settings !== undefined) {
      if (!Array.isArray(step.settings) || step.settings.some((s) => !isObj(s) || typeof s.key !== "string" || !("default" in s))) problems.push(`${name}: settings must be a list of {key, default}`);
    }
    if (step.release !== undefined && step.release !== "" && !(typeof step.release === "string" && VERSION_RE.test(step.release))) problems.push(`${name}: malformed release ${JSON.stringify(step.release)} (use ${VERSION_HINT} or leave it empty)`);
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

/** Printable lines, grouped by kind, settings with their defaults; empty for no steps. */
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

function main(argv) {
  const [cmd, arg] = argv;
  try {
    if (cmd === "check") {
      const problems = checkSteps();
      for (const p of problems) console.error(p);
      if (!problems.length) console.log(`after-update: ${loadSteps().length} step(s) valid`);
      return problems.length ? 1 : 0;
    }
    if (cmd === "stamp" && arg) {
      const problems = checkSteps();
      if (problems.length) { for (const p of problems) console.error(p); return 1; }
      const ids = stampSteps(arg);
      console.log(ids.length ? `stamped ${arg}: ${ids.join(", ")}` : `no unstamped steps`);
      return 0;
    }
    if (cmd === "list" && arg && arg.includes("..")) {
      const [from, to] = arg.split("..");
      const problems = checkSteps();
      if (problems.length) { for (const p of problems) console.error(p); return 1; }
      const byRelease = new Map();
      for (const s of stepsInRange(loadSteps(), from, to)) byRelease.set(s.release, [...(byRelease.get(s.release) ?? []), s]);
      for (const rel of [...byRelease.keys()].sort(cmp)) { console.log(`${rel}`); for (const l of stepLines(byRelease.get(rel)).slice(1)) console.log(l); }
      return 0;
    }
  } catch (e) { console.error(e.message); return 1; }
  console.error("usage: foreman_release_steps.mjs check | stamp <version> | list <from>..<to>");
  return 2;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
