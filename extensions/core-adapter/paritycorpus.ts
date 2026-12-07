// Reading the parity recorder's corpus (scripts/parity_hook.py `write_record`): `<parity dir>/corpus/<module>/<YYYYMMDD>/index.jsonl` with one
// line per record (`{"id","count","new":true}` for a record that was stored, `{"id","count":1}` for a repeat), the record file `<id>.json`
// beside it and the blob store `<parity dir>/blobs/<hash>`. Temporary migration tooling (removed with the worker, step 31).
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** One stored record: where it lives. `day` is `YYYYMMDD` (UTC, the day the recorder wrote it). */
export interface RecordRef {
  module: string;
  day: string;
  id: string;
}

export interface IndexFile {
  module: string;
  day: string;
  file: string;
}

export const corpusDir = (parityDir: string): string => path.join(parityDir, "corpus");
export const blobsDir = (parityDir: string): string => path.join(parityDir, "blobs");
export const shadowDir = (parityDir: string): string => path.join(parityDir, "shadow");

const SAFE = /^[A-Za-z0-9_.-]+$/;

/** `YYYYMMDD` -> `YYYY-MM-DD`. */
export const dayText = (day: string): string => `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`;

/** Every index file of the corpus, oldest day first, then by module. */
export function listIndexFiles(parityDir: string): IndexFile[] {
  const out: IndexFile[] = [];
  const root = corpusDir(parityDir);
  let modules: string[] = [];
  try {
    modules = fs.readdirSync(root);
  } catch {
    return out;
  }
  for (const module of modules) {
    if (!SAFE.test(module)) continue;
    let days: string[] = [];
    try {
      days = fs.readdirSync(path.join(root, module));
    } catch {
      continue;
    }
    for (const day of days) {
      if (!/^\d{8}$/.test(day)) continue;
      const file = path.join(root, module, day, "index.jsonl");
      if (fs.existsSync(file)) out.push({ module, day, file });
    }
  }
  return out.sort((a, b) => (a.day === b.day ? (a.module < b.module ? -1 : a.module > b.module ? 1 : 0) : a.day < b.day ? -1 : 1));
}

export interface NewLine {
  id: string;
  /** Byte offset where this line starts and where it ends (after its newline). */
  start: number;
  end: number;
}

/** The `"new":true` lines of an index file from byte `offset` on; only complete lines (a half-written last line waits). */
export function readNewLines(file: string, offset: number): { lines: NewLine[]; end: number } {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return { lines: [], end: offset };
  }
  const lines: NewLine[] = [];
  let pos = Math.min(offset, buf.length);
  let end = pos;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    const text = buf.subarray(pos, nl).toString("utf8");
    try {
      const j = JSON.parse(text) as { id?: unknown; new?: unknown };
      if (j.new === true && typeof j.id === "string" && /^[0-9a-f]{16,128}$/.test(j.id)) lines.push({ id: j.id, start: pos, end: nl + 1 });
    } catch {
      // a damaged line is skipped
    }
    pos = nl + 1;
    end = pos;
  }
  return { lines, end };
}

/** Every stored record (a `new` index line) of the corpus, oldest first; `module` narrows it. */
export function listRecords(parityDir: string, module?: string): RecordRef[] {
  const out: RecordRef[] = [];
  for (const f of listIndexFiles(parityDir)) {
    if (module && f.module !== module) continue;
    for (const l of readNewLines(f.file, 0).lines) out.push({ module: f.module, day: f.day, id: l.id });
  }
  return out;
}

/** The record file's JSON, or undefined when it is missing or unreadable. */
export function loadRecordJson(parityDir: string, ref: RecordRef): unknown {
  if (!SAFE.test(ref.module) || !/^\d{8}$/.test(ref.day) || !/^[0-9a-f]{16,128}$/.test(ref.id)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(path.join(corpusDir(parityDir), ref.module, ref.day, `${ref.id}.json`), "utf8"));
  } catch {
    return undefined;
  }
}

/** The hook's record identity without the script hash (`ident` of `write_record` minus `scriptHash`): the same call across versions of the script. */
export function idNoHashOf(json: unknown): string {
  const r = (typeof json === "object" && json !== null ? json : {}) as Record<string, unknown>;
  const reads = Array.isArray(r.reads) ? r.reads : [];
  const keyed = [
    r.module,
    r.argv,
    r.stdin,
    r.env,
    reads.map((x) => {
      const e = (x ?? {}) as Record<string, unknown>;
      return [e.path, e.blob ?? e.hash ?? (e.absent ? "absent" : e.size)];
    }),
  ];
  return createHash("sha256").update(JSON.stringify(keyed)).digest("hex");
}
