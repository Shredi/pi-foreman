// Part reports of a builder launch (docs/ladder.md, "Part reports"). A launch of ONE builder may carry `parts: <1..20>`: the numbered parts of its task.
// The builder child reports each part as done or not-done through the child adapter's `work_report` tool, which writes `work.json` into the record folder
// the parent made for the launch (binding `workDir`, the same folder family as `review_verdict`'s; floors.ts protects the tree). The parent writes
// `parts.json` there at the launch and reads `work.json` once at the run end. No gate reads report text: a part is a number and a status.
import * as fs from "node:fs";
import * as path from "node:path";

export const WORK_TOOL = "work_report";
export const WORK_FILE = "work.json";
export const PARTS_FILE = "parts.json";
export const NO_TOOL_FILE = "no-tool.json";
/** The fixed setup line of a builder whose tool list lacks `work_report` (settings written before the tool existed); no model text enters it. */
export const NO_TOOL_LINE = `${WORK_TOOL} is not in this builder's tool list; run /foreman setup`;
export const MAX_PARTS = 20;
export const PART_STATUSES = ["done", "not-done"] as const;
export type PartStatus = (typeof PART_STATUSES)[number];
const NOTE_MAX = 200;
const REASON_MAX = 300;

export interface PartReport {
  n: number;
  status: PartStatus;
  note?: string;
}

export interface WorkRecord {
  v: 1;
  launchId: string;
  parts: PartReport[];
  reason?: string;
  at: string;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const oneLine = (s: string): boolean => !/[\r\n]/.test(s);

/** A launch `parts` value: an integer from 1 to MAX_PARTS, else null. */
export function partCountOf(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_PARTS ? v : null;
}

/** The check of a `work_report` call against the launch's part count; the error names the valid choices so the child corrects the call in the same turn. */
export function checkWorkCall(params: unknown, count: number): { error: string } | { call: { parts: PartReport[]; reason?: string } } {
  const range = `the parts of this launch are 1 to ${count}`;
  if (!isObj(params) || !Array.isArray(params.parts)) return { error: `${WORK_TOOL}: the call needs parts: a list of {n, status, note?}; ${range}.` };
  if (params.parts.length > MAX_PARTS) return { error: `${WORK_TOOL}: at most ${MAX_PARTS} parts per call.` };
  const parts: PartReport[] = [];
  const seen = new Set<number>();
  for (const raw of params.parts) {
    if (!isObj(raw)) return { error: `${WORK_TOOL}: each part is {n, status, note?}.` };
    const n = raw.n;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > count) return { error: `${WORK_TOOL}: a part number is an integer; ${range}.` };
    if (seen.has(n)) return { error: `${WORK_TOOL}: part ${n} is given twice; give each part once.` };
    seen.add(n);
    if (typeof raw.status !== "string" || !(PART_STATUSES as readonly string[]).includes(raw.status)) return { error: `${WORK_TOOL}: the status of part ${n} must be one of ${PART_STATUSES.join(", ")}.` };
    const p: PartReport = { n, status: raw.status as PartStatus };
    if (raw.note !== undefined) {
      if (typeof raw.note !== "string" || !oneLine(raw.note) || raw.note.length > NOTE_MAX) return { error: `${WORK_TOOL}: the note of part ${n} is one line, at most ${NOTE_MAX} characters.` };
      if (raw.note.trim()) p.note = raw.note.trim();
    }
    parts.push(p);
  }
  let reason: string | undefined;
  if (params.reason !== undefined) {
    if (typeof params.reason !== "string" || !oneLine(params.reason) || params.reason.length > REASON_MAX) return { error: `${WORK_TOOL}: reason is one line, at most ${REASON_MAX} characters.` };
    if (params.reason.trim()) reason = params.reason.trim();
  }
  return { call: { parts, ...(reason ? { reason } : {}) } };
}

function writeAtomic(dir: string, name: string, body: string): void {
  const tmp = path.join(dir, `.${name}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    fs.writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, name));
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
    throw err;
  }
}

/** The parent's record of a launch's part count, written at the launch (throws the OS error). */
export function writePartsFile(dir: string, launchId: string, count: number): void {
  writeAtomic(dir, PARTS_FILE, JSON.stringify({ v: 1, launchId, parts: count }));
}

/** The child's report; a second call replaces the first. Returns whether a report was there before. */
export function writeWork(dir: string, launchId: string, call: { parts: PartReport[]; reason?: string }, now: Date = new Date()): { replaced: boolean } {
  const replaced = fs.existsSync(path.join(dir, WORK_FILE));
  const rec: WorkRecord = { v: 1, launchId, parts: call.parts, ...(call.reason ? { reason: call.reason } : {}), at: now.toISOString() };
  writeAtomic(dir, WORK_FILE, JSON.stringify(rec));
  return { replaced };
}

const consumedName = (runId: string): string => `work.${runId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "_"}.json`;

/** The part count `parts.json` holds for this launch; null when the file is missing, unreadable or not this launch's. */
export function readPartCount(dir: string, launchId: string): number | null {
  try {
    const j: unknown = JSON.parse(fs.readFileSync(path.join(dir, PARTS_FILE), "utf8"));
    return isObj(j) && j.v === 1 && j.launchId === launchId ? partCountOf(j.parts) : null;
  } catch {
    return null;
  }
}

function parseWork(raw: string, launchId: string, count: number): WorkRecord | null {
  try {
    const j: unknown = JSON.parse(raw);
    if (!isObj(j) || j.v !== 1 || j.launchId !== launchId || typeof j.at !== "string") return null;
    const c = checkWorkCall({ parts: j.parts, reason: j.reason }, count);
    return "error" in c ? null : { v: 1, launchId, parts: c.call.parts, ...(c.call.reason ? { reason: c.call.reason } : {}), at: j.at };
  } catch {
    return null;
  }
}

/** What a run end reads: the numbers not done, or why the check has no answer. */
export type PartCheck = { ok: true } | { open: string } | { setup: string };

/** The child's marker that its tool list lacks `work_report`: fixed content, the launch id only. */
export function writeNoToolMarker(dir: string, launchId: string): void {
  fs.writeFileSync(path.join(dir, NO_TOOL_FILE), JSON.stringify({ v: 1, launchId, reason: NO_TOOL_LINE }) + "\n");
}

function hasNoToolMarker(dir: string, launchId: string): boolean {
  try {
    const j: unknown = JSON.parse(fs.readFileSync(path.join(dir, NO_TOOL_FILE), "utf8"));
    return isObj(j) && j.v === 1 && j.launchId === launchId;
  } catch {
    return false;
  }
}

/**
 * The part check of one run end. `count` comes from the launch's route; the folder must hold `parts.json` for the launch with that count, else the check is
 * lost (never silently off). `work.json` becomes `work.<runId>.json` after the read, so a resumed run must report again; a repeated read of the same run takes
 * the renamed file. No report, or one that does not parse, is `no part report`; a part left out or not-done is named by its number.
 */
export function checkParts(dir: string, launchId: string, count: number, runId: string): PartCheck {
  if (readPartCount(dir, launchId) !== count) return { open: "part check lost" };
  if (hasNoToolMarker(dir, launchId)) return { setup: NO_TOOL_LINE };
  let raw: string | null = null;
  try {
    raw = fs.readFileSync(path.join(dir, WORK_FILE), "utf8");
    try {
      fs.renameSync(path.join(dir, WORK_FILE), path.join(dir, consumedName(runId)));
    } catch {
      // not renamable: the next read takes the live file again
    }
  } catch {
    try {
      raw = fs.readFileSync(path.join(dir, consumedName(runId)), "utf8");
    } catch {
      return { open: "no part report" };
    }
  }
  const rec = parseWork(raw, launchId, count);
  if (!rec) return { open: "no part report" };
  const done = new Set(rec.parts.filter((p) => p.status === "done").map((p) => p.n));
  const open: number[] = [];
  for (let n = 1; n <= count; n++) if (!done.has(n)) open.push(n);
  return open.length === 0 ? { ok: true } : { open: open.join(", ") };
}

/** The line the run-end notice carries for an open check. */
export const partsLine = (open: string): string => (open === NO_TOOL_LINE ? open : `parts not done: ${open}`);

/** The task line of a builder launch with `parts`: it tells the builder the launch asked for a part report. */
export const partsTaskLine = (count: number): string => `[pi-foreman parts] this brief has ${count} numbered parts: call the ${WORK_TOOL} tool (it is in your tool list) with every part number before you finish; never write the part report as text or a fenced JSON block, which does not count\n\n`;
