// Pure parts of the watch sources (docs/herdr.md#watch-window): the `sidebar.watch.sources` config reader, the item parser,
// the include/exclude/repo filters and the merge of one run into the per-source state. No file, timer or process here;
// watch-cli.ts drives them. A source's output is untrusted display data: it never reaches a model.
import { get } from "./config.ts";
import { cleanLabel } from "./extstatus.ts";
import { globMatch, wildMatch } from "./glob.ts";
import { parseGlobs } from "./prwake.ts";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export const WATCH_VERSION = 1;
export const MAX_SOURCES = 10;
export const MAX_ITEMS = 50;
export const MAX_STDOUT = 64 * 1024;
export const MAX_STDERR = 4 * 1024;
export const DEFAULT_SECONDS = 300;
export const MIN_SECONDS = 60;
export const DEFAULT_TIMEOUT_S = 30;
export const MIN_TIMEOUT_S = 5;
export const MAX_TIMEOUT_S = 120;
export const RUN_BUDGET_MS = 120_000;
export const TITLE_MAX = 120;
export const ID_MAX = 200;
export const NOTE_MAX = 80;
export const NAME_RE = /^[a-z0-9._-]{1,40}$/;

export type WatchState = "fail" | "warn" | "run" | "info";
const STATES: readonly WatchState[] = ["fail", "warn", "run", "info"];

export interface WatchItem {
  id: string;
  title: string;
  state: WatchState;
  url?: string;
  /** Unix seconds of the run the state belongs to. */
  time?: number;
  repo?: string;
  name?: string;
  /** A short reason line the source gives (cut to NOTE_MAX); the window shows it under a new or changed item. */
  note?: string;
}

/** `jobs` (default): CI items, only `fail` counts for the bell. `issues`: the source lists issues, counted when new or updated after the source's baseline. */
export type WatchKind = "jobs" | "issues";

export interface WatchSource {
  name: string;
  command: string;
  kind: WatchKind;
  seconds: number;
  timeoutSeconds: number;
  include: string[];
  exclude: string[];
  /** Lowercased globs over `repo`; null keeps every item. */
  repos: string[] | null;
}

export interface WatchConfig {
  sources: WatchSource[];
  /** One line per skipped source or setting, for a manual run. */
  errors: string[];
}

const CONTROL = /[\p{Cc}\p{Cf}]/u;

/** A list of globs for one key: absent or empty gives []; a bad list gives an error text. */
function globsOf(v: unknown, what: string): string[] | string {
  if (v === undefined || (Array.isArray(v) && v.length === 0)) return [];
  return parseGlobs(v, what);
}

/** The `sidebar.watch.sources` settings: at most 10 sources, the first 10 by name; a bad source is skipped and named in `errors`. */
export function watchConfigOf(config: unknown): WatchConfig {
  const raw = get(config, "sidebar.watch.sources");
  const sources: WatchSource[] = [];
  const errors: string[] = [];
  if (raw === undefined || raw === null) return { sources, errors };
  if (!isObj(raw)) return { sources, errors: ["sidebar.watch.sources is not an object"] };
  for (const name of Object.keys(raw).sort()) {
    const v = raw[name];
    if (!NAME_RE.test(name)) {
      errors.push(`source ${JSON.stringify(name.slice(0, 40))} skipped: the name must match [a-z0-9._-]{1,40}`);
      continue;
    }
    if (!isObj(v) || typeof v.command !== "string" || !v.command.trim()) {
      errors.push(`source ${name} skipped: no command`);
      continue;
    }
    if (sources.length >= MAX_SOURCES) {
      errors.push(`source ${name} skipped: more than ${MAX_SOURCES} sources`);
      continue;
    }
    const include = globsOf(v.include, `${name}: include`);
    const exclude = globsOf(v.exclude, `${name}: exclude`);
    let repos: string[] | string | null = null;
    if (v.repos !== undefined && !(Array.isArray(v.repos) && v.repos.length === 0)) repos = parseGlobs(v.repos, `${name}: repos`);
    const bad = [include, exclude, repos].find((x): x is string => typeof x === "string");
    if (bad) {
      errors.push(`source ${name} skipped: ${bad}`);
      continue;
    }
    if (v.kind !== undefined && v.kind !== "jobs" && v.kind !== "issues") {
      errors.push(`source ${name} skipped: kind must be "jobs" or "issues"`);
      continue;
    }
    const secs = v.seconds;
    const to = v.timeoutSeconds;
    sources.push({
      name,
      command: v.command,
      kind: v.kind === "issues" ? "issues" : "jobs",
      seconds: isNum(secs) ? Math.max(MIN_SECONDS, Math.floor(secs)) : DEFAULT_SECONDS,
      timeoutSeconds: isNum(to) ? Math.min(MAX_TIMEOUT_S, Math.max(MIN_TIMEOUT_S, Math.floor(to))) : DEFAULT_TIMEOUT_S,
      include: include as string[],
      exclude: exclude as string[],
      repos: repos === null ? null : (repos as string[]).map((g) => g.toLowerCase()),
    });
  }
  return { sources, errors };
}

const timeOf = (v: unknown): number | undefined => {
  if (isNum(v) && v > 0) return Math.floor(v > 1e12 ? v / 1000 : v);
  if (typeof v === "string" && v.trim()) {
    const t = Date.parse(v);
    if (Number.isFinite(t) && t > 0) return Math.floor(t / 1000);
  }
  return undefined;
};

const httpsOf = (v: unknown): string | undefined => {
  if (typeof v !== "string" || v.length > 2048 || CONTROL.test(v)) return undefined;
  try {
    return new URL(v).protocol === "https:" ? v : undefined;
  } catch {
    return undefined;
  }
};

/** The items a source printed, or null when the whole output is rejected (not JSON, not an array, a non-object entry). Entries without a usable id or title are skipped. */
export function parseWatchOutput(stdout: string): WatchItem[] | null {
  let v: unknown;
  try {
    v = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  if (!Array.isArray(v)) return null;
  for (const e of v) if (!isObj(e)) return null;
  const out: WatchItem[] = [];
  const seen = new Set<string>();
  for (const e of v as Json[]) {
    if (out.length >= MAX_ITEMS) break;
    if (typeof e.id !== "string" || e.id.length < 1 || e.id.length > ID_MAX || CONTROL.test(e.id) || typeof e.title !== "string") continue;
    const title = cleanLabel(e.title, TITLE_MAX);
    if (!title || seen.has(e.id)) continue;
    seen.add(e.id);
    const item: WatchItem = { id: e.id, title, state: STATES.includes(e.state as WatchState) ? (e.state as WatchState) : "info" };
    const url = httpsOf(e.url);
    if (url) item.url = url;
    const time = timeOf(e.time);
    if (time !== undefined) item.time = time;
    if (typeof e.repo === "string" && e.repo.trim() && e.repo.length <= 200 && !CONTROL.test(e.repo)) item.repo = e.repo.trim();
    if (typeof e.name === "string") {
      const name = cleanLabel(e.name, TITLE_MAX);
      if (name) item.name = name;
    }
    if (typeof e.note === "string") {
      const note = cleanLabel(e.note, NOTE_MAX);
      if (note) item.note = note;
    }
    out.push(item);
  }
  return out;
}

/** Include (empty keeps all), exclude (wins) over `name`, else `title`; `repos` over the lowercased repo (an item without repo is kept). */
export function keepItem(src: Pick<WatchSource, "include" | "exclude" | "repos">, item: WatchItem): boolean {
  const text = item.name ?? item.title;
  if (src.exclude.some((g) => wildMatch(g, text, true))) return false;
  if (src.include.length > 0 && !src.include.some((g) => wildMatch(g, text, true))) return false;
  if (src.repos !== null && item.repo !== undefined) {
    const repo = item.repo.toLowerCase();
    if (!src.repos.some((g) => globMatch(g, repo))) return false;
  }
  return true;
}

export const filterItems = (src: Pick<WatchSource, "include" | "exclude" | "repos">, items: WatchItem[]): WatchItem[] => items.filter((i) => keepItem(src, i));

/** The per-source state in watch.json. `fails` counts consecutive failed runs; `ok` is false (items empty) from the second one. */
export interface SourceState {
  lastRun: number;
  ok: boolean;
  error?: string;
  fails?: number;
  /** Written only for an `issues` source (a `jobs` source has none): the section the window shows it in, also when it has no items or no answer. */
  kind?: "issues";
  items: WatchItem[];
}
export interface WatchDoc {
  v: 1;
  at: number;
  sources: Record<string, SourceState>;
}

export type RunOutcome = { items: WatchItem[] } | { error: string };

/** The state after one run: success replaces the items; the first failure keeps the last good items, the second shows the error line. */
export function nextSourceState(prev: SourceState | undefined, outcome: RunOutcome, now: number): SourceState {
  if ("items" in outcome) return { lastRun: now, ok: true, items: outcome.items };
  const fails = (prev?.fails ?? (prev && !prev.ok ? 1 : 0)) + 1;
  if (fails < 2 && prev && prev.ok) return { lastRun: now, ok: true, fails, items: prev.items };
  return { lastRun: now, ok: false, error: outcome.error, fails, items: [] };
}

/** A watch.json read back: a wrong shape gives an empty doc; bad sources are dropped. */
export function readWatchDoc(j: unknown): WatchDoc {
  const empty: WatchDoc = { v: 1, at: 0, sources: {} };
  if (!isObj(j) || j.v !== WATCH_VERSION || !isObj(j.sources)) return empty;
  const sources: Record<string, SourceState> = {};
  for (const [name, s] of Object.entries(j.sources)) {
    if (!NAME_RE.test(name) || !isObj(s) || !isNum(s.lastRun) || typeof s.ok !== "boolean" || !Array.isArray(s.items)) continue;
    const items: WatchItem[] = [];
    for (const i of s.items.slice(0, MAX_ITEMS)) {
      if (!isObj(i) || typeof i.id !== "string" || typeof i.title !== "string") continue;
      items.push(i as unknown as WatchItem);
    }
    sources[name] = {
      lastRun: s.lastRun,
      ok: s.ok,
      ...(typeof s.error === "string" ? { error: s.error.slice(0, 80) } : {}),
      ...(isNum(s.fails) ? { fails: s.fails } : {}),
      ...(s.kind === "issues" ? { kind: "issues" as const } : {}),
      items,
    };
  }
  return { v: 1, at: isNum(j.at) ? j.at : 0, sources };
}
