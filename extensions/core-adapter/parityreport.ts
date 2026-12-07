// Counts from the shadow run's outcome files (step N4 of the ts move): the machine-neutral `report` (counts only: no ids, paths, argv or
// contents) and the gate of `foreman parity status --gate`. Temporary migration tooling (removed with the worker, step 31).
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { listIndexFiles, listRecords, shadowDir, dayText } from "./paritycorpus.ts";
import { PACKAGE_ROOT, portHash, portOf, pkgVersion } from "./parity-ports.ts";
import type { OutcomeLine } from "./parityreplay.ts";

export type OsName = "macos" | "windows" | "linux" | "other";
export const osName = (platform: string): OsName => (platform === "darwin" ? "macos" : platform === "win32" ? "windows" : platform.startsWith("linux") ? "linux" : "other");

/** Every line of a module's outcome file, the latest per (`id`, `portHash`) only. */
export function readOutcomes(parityDir: string, module: string): OutcomeLine[] {
  let text = "";
  try {
    text = fs.readFileSync(path.join(shadowDir(parityDir), `${module}.jsonl`), "utf8");
  } catch {
    return [];
  }
  const latest = new Map<string, OutcomeLine>();
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      const j = JSON.parse(l) as OutcomeLine;
      if (j.v !== 1 || typeof j.id !== "string" || typeof j.outcome !== "string") continue;
      const k = `${j.id}|${j.portHash}`;
      const old = latest.get(k);
      if (!old || old.at <= j.at) latest.set(k, j);
    } catch {
      // a damaged line is skipped
    }
  }
  return [...latest.values()];
}

/** Modules with a corpus, an outcome file or a registered port. */
export function knownModules(parityDir: string, ports: string[]): string[] {
  const s = new Set<string>(ports);
  for (const f of listIndexFiles(parityDir)) s.add(f.module);
  try {
    for (const n of fs.readdirSync(shadowDir(parityDir))) if (n.endsWith(".jsonl") && n !== "skips.jsonl") s.add(n.slice(0, -6));
  } catch {
    // no shadow dir yet
  }
  return [...s].sort();
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------------------------------------------

export interface ReportRow {
  module: string;
  os: string;
  portHash: string;
  firstDay: string;
  op: string;
  outcome: string;
  faithful: boolean;
  /** Distinct records. */
  count: number;
}

export interface Report {
  v: 1;
  pkgVersion: string;
  driven: boolean;
  rows: ReportRow[];
  /** Skipped counts per module and reason (records, latest outcome). */
  skipped: { module: string; reason: string; count: number }[];
  /** Days with records, per module, OS and port hash. */
  dates: { module: string; os: string; portHash: string; days: string[] }[];
}

export function buildReport(parityDir: string, modules: string[], driven = false): Report {
  const rows = new Map<string, ReportRow>();
  const skipped = new Map<string, { module: string; reason: string; count: number }>();
  const dates = new Map<string, { module: string; os: string; portHash: string; days: Set<string> }>();
  for (const module of modules) {
    const lines = readOutcomes(parityDir, module);
    // firstDay: the first recordDay of a distinct idNoHash over every port version.
    const first = new Map<string, string>();
    for (const l of lines) {
      const f = first.get(l.idNoHash);
      if (f === undefined || l.recordDay < f) first.set(l.idNoHash, l.recordDay);
    }
    // latest outcome per (idNoHash, portHash)
    const latest = new Map<string, OutcomeLine>();
    for (const l of lines) {
      const k = `${l.idNoHash}|${l.portHash}`;
      const old = latest.get(k);
      if (!old || old.at <= l.at) latest.set(k, l);
    }
    for (const l of latest.values()) {
      const os = osName(l.os);
      const fd = first.get(l.idNoHash) ?? l.recordDay;
      const op = l.op === "other" || portOf(module)?.ops.includes(l.op) ? l.op : "other";
      const k = [module, os, l.portHash, fd, op, l.outcome, l.faithful].join("|");
      const r = rows.get(k) ?? { module, os, portHash: l.portHash, firstDay: fd, op, outcome: l.outcome, faithful: l.faithful, count: 0 };
      r.count++;
      rows.set(k, r);
      if (l.outcome === "skipped") {
        const sk = `${module}|${l.reason ?? "?"}`;
        const e = skipped.get(sk) ?? { module, reason: l.reason ?? "?", count: 0 };
        e.count++;
        skipped.set(sk, e);
      }
    }
    for (const l of lines) {
      const k = `${module}|${osName(l.os)}|${l.portHash}`;
      const e = dates.get(k) ?? { module, os: osName(l.os), portHash: l.portHash, days: new Set<string>() };
      e.days.add(l.recordDay);
      dates.set(k, e);
    }
  }
  return {
    v: 1,
    pkgVersion: pkgVersion(),
    driven,
    rows: [...rows.values()].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    skipped: [...skipped.values()].sort((a, b) => (a.module + a.reason).localeCompare(b.module + b.reason)),
    dates: [...dates.values()].map((d) => ({ module: d.module, os: d.os, portHash: d.portHash, days: [...d.days].sort() })),
  };
}

/** A report file read back; undefined when it is not one. */
export function readReport(file: string): Report | undefined {
  try {
    const r = JSON.parse(fs.readFileSync(file, "utf8")) as Report;
    return r && r.v === 1 && Array.isArray(r.rows) && Array.isArray(r.dates) ? r : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------------------------------------------------------------

export interface GateRow {
  name: string;
  met: boolean;
  na?: boolean;
  text: string;
}

export interface GateInput {
  module: string;
  parityDir: string;
  since: string;
  local: Report;
  withReports: Report[];
  coverageFile?: string;
  fuzzFile?: string;
  /** The package HEAD, or null when the package is no checkout. */
  head: string | null;
  /** Every record of the module in the corpus is network (Ruling 4/5). */
  allNetwork?: boolean;
}

const MIN_200 = new Set(["ledger", "ledger_guard_write", "ledger_guard_spawn", "ledger_guard_stop", "ledger_bind", "shell_write_guard", "foreman_config"]);

function readJsonFile(f: string | undefined): Record<string, unknown> | undefined {
  if (!f) return undefined;
  try {
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    return typeof j === "object" && j !== null ? (j as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function packageHead(root: string = PACKAGE_ROOT): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
    return /^[0-9a-f]{40,64}$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

export function evaluateGate(g: GateInput): GateRow[] {
  const rows: GateRow[] = [];
  const entry = portOf(g.module);
  const current = portHash(g.module);
  const na = g.allNetwork === true || entry?.unrecorded === true;
  const reports = [g.local, ...g.withReports];
  const mine = (r: ReportRow): boolean => r.module === g.module && r.portHash === current && r.firstDay >= g.since;
  const naRow = (name: string): GateRow => ({ name, met: true, na: true, text: `${name}: n/a (Ruling 4/5)` });

  // window
  if (na) rows.push(naRow("window"));
  else {
    const parts: string[] = [];
    let ok = true;
    for (const os of ["macos", "windows"]) {
      const days = new Set<string>();
      for (const r of reports) {
        if (r.driven) continue;
        for (const d of r.dates) if (d.module === g.module && d.os === os && d.portHash === current) for (const day of d.days) if (day >= g.since) days.add(day);
      }
      const sorted = [...days].sort();
      const span = sorted.length ? Math.round((Date.parse(`${sorted[sorted.length - 1]}T00:00:00Z`) - Date.parse(`${sorted[0]}T00:00:00Z`)) / 86_400_000) + 1 : 0;
      const met = span >= 7 && sorted.length >= 5;
      ok &&= met;
      parts.push(`${os} ${sorted.length} days over ${span}${met ? "" : " (need 5 days over 7)"}`);
    }
    rows.push({ name: "window", met: ok, text: `window (since ${g.since}): ${parts.join(", ")}` });
  }

  // port version
  if (na) rows.push(naRow("port-version"));
  else {
    const have = new Set<string>();
    for (const l of readOutcomesFor(g)) if (l.portHash === current) have.add(l.id);
    const need = listRecords(g.parityDir, g.module).filter((r) => dayText(r.day) >= g.since && !have.has(r.id)).length;
    const met = current !== "none" && need === 0;
    rows.push({ name: "port-version", met, text: `port version ${current === "none" ? "none (no port registered)" : current.slice(0, 12)}: ${need} stored records still need replay` });
  }

  const faithful = (r: ReportRow): boolean => r.faithful;
  // compared calls
  if (na) rows.push(naRow("compared-calls"));
  else {
    const only = g.module === "foreman_config" ? "merged" : undefined;
    const need = Math.max(MIN_200.has(g.module) ? 200 : 50, entry?.minRecords ?? 0);
    let n = 0;
    for (const rep of reports) for (const r of rep.rows) if (mine(r) && faithful(r) && (only === undefined || r.op === only)) n += r.count;
    rows.push({ name: "compared-calls", met: n >= need, text: `compared calls${only ? ` (op ${only})` : ""}: ${n} of ${need}` });
  }

  // breadth
  if (na) rows.push(naRow("breadth"));
  else {
    const ops = entry?.ops ?? [];
    const lacking: string[] = [];
    for (const op of ops) {
      let n = 0;
      for (const rep of reports) for (const r of rep.rows) if (mine(r) && faithful(r) && r.op === op) n += r.count;
      if (n < 3) lacking.push(`${op} ${n}`);
    }
    rows.push({ name: "breadth", met: ops.length > 0 && lacking.length === 0, text: `breadth: ${ops.length === 0 ? "no ops registered" : lacking.length === 0 ? `all ${ops.length} ops have 3 or more` : `below 3: ${lacking.join(", ")}`}` });
  }

  // differences and share
  if (na) {
    rows.push(naRow("differences"));
    rows.push(naRow("share"));
  } else {
    let unexplained = 0;
    let fa = 0;
    let un = 0;
    for (const rep of reports) {
      for (const r of rep.rows) {
        if (!mine(r)) continue;
        if (r.outcome === "unexplained") unexplained += r.count;
        if (r.outcome === "unfaithful") un += r.count;
        else if (r.faithful) fa += r.count;
      }
    }
    rows.push({ name: "differences", met: unexplained === 0, text: `unexplained differences: ${unexplained}` });
    const share = fa + un === 0 ? 0 : un / (fa + un);
    rows.push({ name: "share", met: share <= 0.2, text: `unfaithful share: ${un} of ${fa + un} (${(share * 100).toFixed(1)} %, at most 20 %)` });
  }

  // coverage and fuzz
  const cov = readJsonFile(g.coverageFile);
  const covOk = !!cov && cov.module === g.module && cov.complete === true && g.head !== null && cov.commit === g.head;
  rows.push({ name: "coverage", met: covOk, text: `coverage: ${covOk ? "complete at HEAD" : !g.coverageFile ? "no --coverage file" : g.head === null ? "package is no git checkout" : "file does not show a complete run of this module at HEAD"}` });
  const fz = readJsonFile(g.fuzzFile);
  const fzOk = !!fz && fz.module === g.module && fz.green === true && g.head !== null && fz.commit === g.head;
  rows.push({ name: "fuzz", met: fzOk, text: `fuzz: ${fzOk ? "green at HEAD" : !g.fuzzFile ? "no --fuzz file" : g.head === null ? "package is no git checkout" : "file does not show a green run of this module at HEAD"}` });
  return rows;
}

function readOutcomesFor(g: GateInput): OutcomeLine[] {
  return readOutcomes(g.parityDir, g.module);
}
