// An edge shared by all sessions of an agent dir. The lock covers state changes, never the process measurement.
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultSpawner, type Spawner } from "./spawn.ts";
import { withFileLock, writeAtomic } from "./statefile.ts";
import { SWAP_AMBER, SWAP_RED, swapMB } from "./swaplines.ts";

type Band = "ok" | "amber" | "red";
interface User {
  name: string;
  count: number;
  memMB: number;
  residentMB: number;
  swappedMB: number | null;
}
interface Cause {
  id: string;
  at: string;
  band: Exclude<Band, "ok">;
  swapUsedMB: number;
  totalMemMB: number;
  freeMemMB: number | null;
  top: User[] | null;
}
interface Doc {
  version: 1;
  band: Band;
  seenAt: string | null;
  records: Cause[];
}

const MAX_RECORDS = 20;
const MAX_NAMES = 8;
const REARM = 0.8;
const MIB = 1024 ** 2;
const cleanName = (s: string) => Array.from(s.replace(/\p{Cc}/gu, "").trim()).slice(0, 40).join("").trimEnd();
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const timestamp = (at: unknown): at is string => typeof at === "string" && Number.isFinite(Date.parse(at));
const nullableMB = (n: unknown): n is number | null => n === null || swapMB(n);
const edge = (band: unknown): band is Cause["band"] => band === "amber" || band === "red";
const user = (u: unknown): u is User => obj(u) && typeof u.name === "string" && u.name !== "" && u.name === cleanName(u.name)
  && typeof u.count === "number" && Number.isInteger(u.count) && u.count > 0 && swapMB(u.memMB) && swapMB(u.residentMB) && nullableMB(u.swappedMB);
const cause = (r: unknown): r is Cause => obj(r) && typeof r.id === "string" && timestamp(r.at) && edge(r.band)
  && swapMB(r.swapUsedMB) && swapMB(r.totalMemMB) && r.totalMemMB > 0 && nullableMB(r.freeMemMB)
  && (r.top === null || (Array.isArray(r.top) && r.top.length <= MAX_NAMES && r.top.every(user)));

export const swapCausePath = (pressureFile: string): string => path.join(path.dirname(pressureFile), "swap-causes.json");

const emptyCauses = (): Doc => ({ version: 1, band: "ok", seenAt: null, records: [] });

function loadSwapCauses(file: string): Doc {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return emptyCauses();
    throw err;
  }
  try {
    const d: unknown = JSON.parse(text);
    if (obj(d) && d.version === 1 && (d.band === "ok" || edge(d.band)) && timestamp(d.seenAt)
      && Array.isArray(d.records) && d.records.length <= MAX_RECORDS && d.records.every(cause)) {
      return { version: 1, band: d.band, seenAt: d.seenAt, records: d.records };
    }
  } catch { /* damaged JSON */ }
  return emptyCauses();
}

export function readSwapCauses(pressureFile: string): Doc {
  try { return loadSwapCauses(swapCausePath(pressureFile)); } catch { return emptyCauses(); }
}

/** Save the sample's own readings and band now; on a crossing, return the process measurement to run later. */
export function noteSwapSample(pressureFile: string, text: string, signal?: AbortSignal, measure = collectSwapUsers): (() => Promise<void>) | undefined {
  if (signal?.aborted) return;
  try {
    const sample: unknown = JSON.parse(text);
    if (!obj(sample) || !timestamp(sample.at) || !obj(sample.host)) return;
    const { at } = sample;
    const { swapUsedMB, totalMemMB, freeMemMB } = sample.host;
    if (!swapMB(swapUsedMB) || !swapMB(totalMemMB) || totalMemMB === 0) return;
    const file = swapCausePath(pressureFile);
    const share = swapUsedMB / totalMemMB;
    const id = withFileLock(`${file}.lock`, () => {
      if (signal?.aborted) return;
      const d = loadSwapCauses(file);
      if (d.seenAt !== null) {
        const seen = Date.parse(d.seenAt);
        if (seen <= Date.now() && Date.parse(at) < seen) return;
      }
      const band = share >= SWAP_RED || (d.band === "red" && share >= SWAP_RED * REARM) ? "red"
        : share >= SWAP_AMBER || (d.band !== "ok" && share >= SWAP_AMBER * REARM) ? "amber" : "ok";
      const raised = (band === "red" && d.band !== "red") || (band === "amber" && d.band === "ok");
      const next = raised ? randomUUID() : undefined;
      if (next !== undefined && band !== "ok") {
        d.records.push({ id: next, at, band, swapUsedMB, totalMemMB, freeMemMB: swapMB(freeMemMB) ? freeMemMB : null, top: null });
        d.records = d.records.slice(-MAX_RECORDS);
      }
      writeAtomic(file, { ...d, band, seenAt: at });
      return next;
    }, 200);
    if (id === undefined) return;
    return async () => {
      if (signal?.aborted) return;
      try {
        const top = await measure(signal);
        if (!top || signal?.aborted) return;
        withFileLock(`${file}.lock`, () => {
          if (signal?.aborted) return;
          const d = loadSwapCauses(file);
          const rec = d.records.find((r) => r.id === id);
          if (!rec) return;
          rec.top = top;
          if (cause(rec)) writeAtomic(file, d);
        }, 200);
      } catch { /* process measurements are best effort */ }
    };
  } catch { /* cause history is best effort; never change the pressure level */ }
}

/** Record one sample and wait for its process measurement, if it crossed an edge. */
export async function recordSwapCause(pressureFile: string, text: string, signal?: AbortSignal, measure = collectSwapUsers): Promise<void> {
  await noteSwapSample(pressureFile, text, signal, measure)?.();
}

/** Use only the OS's short process name, not argv, executable paths, or owners. Group before ranking; the rankings differ by OS. */
export async function collectSwapUsers(signal?: AbortSignal, platform: string = process.platform, spawn: Spawner = defaultSpawner, proc = "/proc"): Promise<User[] | null> {
  const groups = new Map<string, User>();
  const add = (name: string, memMB: number, residentMB: number, swappedMB: number | null): void => {
    name = cleanName(name);
    if (!name || !swapMB(memMB) || !swapMB(residentMB) || !nullableMB(swappedMB)) return;
    const group = groups.get(name);
    if (group) {
      group.count++;
      group.memMB += memMB;
      group.residentMB += residentMB;
      if (group.swappedMB !== null && swappedMB !== null) group.swappedMB += swappedMB;
    } else groups.set(name, { name, count: 1, memMB, residentMB, swappedMB });
  };
  const run = async (exe: string, args: string[]): Promise<string | null> => {
    if (signal?.aborted) return null;
    const r = await spawn(exe, args, { timeoutMs: 10_000, signal });
    return r.code === 0 && !r.error && !r.timedOut && !signal?.aborted ? r.stdout : null;
  };
  try {
    if (platform === "darwin") {
      const top = await run("/usr/bin/top", ["-l", "1", "-stats", "pid,command,mem,cmprs"]);
      if (!top) return null;
      const ps = await run("/bin/ps", ["-axo", "pid=,rss="]);
      if (ps === null) return null;
      const rss = new Map(Array.from(ps.matchAll(/^[ \t]*(\d+)[ \t]+(\d+)[ \t]*$/gm), (m) => [m[1], Number(m[2]) / 1024]));
      const mb = (size: string) => Number(size.slice(0, -1)) * 1024 ** ("BKMGT".indexOf(size.slice(-1)) - 2);
      for (const m of top.matchAll(/^[ \t]*(\d+)[ \t]+(.+?)[ \t]+(\d+(?:\.\d+)?[BKMGT])[ \t]+(\d+(?:\.\d+)?[BKMGT])[ \t]*$/gm)) {
        add(m[2]!, mb(m[3]!), rss.get(m[1]) ?? 0, mb(m[4]!));
      }
    } else if (platform === "linux") {
      if (signal?.aborted) return null;
      for (const pid of await fs.promises.readdir(proc)) {
        if (signal?.aborted) return null;
        if (!/^\d+$/.test(pid)) continue;
        let status: string;
        try { status = await fs.promises.readFile(path.join(proc, pid, "status"), { encoding: "utf8", signal }); } catch { continue; }
        const name = /^Name:[ \t]+(.*)$/m.exec(status)?.[1];
        const values = new Map(Array.from(status.matchAll(/^(VmRSS|RssAnon|VmSwap):[ \t]+(\d+) kB$/gm), (m) => [m[1], Number(m[2])]));
        if (!name || values.size === 0) continue;
        const swapped = values.get("VmSwap") ?? 0;
        add(name, ((values.get("RssAnon") ?? 0) + swapped) / 1024, (values.get("VmRSS") ?? 0) / 1024, swapped / 1024);
      }
    } else if (platform === "win32") {
      const rows = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Process -ErrorAction Stop | ForEach-Object { $_.PrivateMemorySize64, $_.WorkingSet64, $_.ProcessName -join [char]9 }"]);
      if (!rows) return null;
      for (const m of rows.matchAll(/^(\d+)\t(\d+)\t([^\r\n]+)$/gm)) add(m[3]!, Number(m[1]) / MIB, Number(m[2]) / MIB, null);
    }
  } catch { return null; }
  return signal?.aborted || groups.size === 0 ? null : [...groups.values()].sort((a, b) => b.memMB - a.memMB).slice(0, MAX_NAMES);
}
