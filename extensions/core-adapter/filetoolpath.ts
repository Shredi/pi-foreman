// Pi 1.11 local file tools: one spelling for write, ordered lstat lookup for existing entries.
import * as fs from "node:fs";
import * as path from "node:path";
import { realDeep, toolPath, toolPathCandidates } from "./pathnorm.ts";

export type FilePathContext = { cwd: string; home: string; platform: string };
export type FileSpellings = { raw: string; candidates: readonly string[] };
type FileEntry = { real: string; identity: string | null; referent?: string | null };
type Target = { file: string; entries: Map<string, FileEntry> };
export type FileCall = { tool: string; spellings: FileSpellings | null; target?: Target | null };

const READ_TOOLS = new Set(["read", "ls", "grep", "find"]);
const FILE_TOOLS = new Set(["write", "edit", ...READ_TOOLS]);
const TRANSFERS = new Set(["foreman_move", "foreman_copy"]);

/** Candidate spellings for guards and for siblings that Pi has not yet preflighted. No existence lookup. */
export function fileSpellings(tool: string, input: unknown, { cwd, home, platform }: FilePathContext): FileSpellings | null {
  if (!FILE_TOOLS.has(tool)) return null;
  const given = (input as { path?: unknown } | null | undefined)?.path;
  const defaultDir = READ_TOOLS.has(tool) && tool !== "read";
  const raw = defaultDir && (given === undefined || given === "") ? "." : given;
  if (typeof raw !== "string") return null;
  const literal = tool === "write" ? toolPath(raw, cwd, home, platform) : null;
  const candidates = tool === "write" ? (literal === null ? null : [literal]) : toolPathCandidates(raw, cwd, home, platform);
  return candidates ? { raw, candidates } : null;
}

/** A known absence is different from a failed lookup. Keep identity, not mtime: edit/write change the bytes in place. */
function fileEntry(file: string, transfer: boolean): FileEntry | null {
  const id = (st: fs.BigIntStats) => `${st.dev}:${st.ino}:${st.birthtimeNs}`;
  try {
    const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    const identity = st ? id(st) : null;
    // A checked move renames the entry, not a symlink's referent.
    if (transfer) return { real: path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file)), identity };
    if (!st) return { real: realDeep(file), identity };
    if (!st.isSymbolicLink()) return { real: fs.realpathSync.native(file), identity };
    const target = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    // Write can create the single missing referent of an existing symlink.
    const link = path.resolve(fs.realpathSync.native(path.dirname(file)), fs.readlinkSync(file));
    return { real: target ? fs.realpathSync.native(file) : realDeep(link), identity, referent: target ? id(target) : null };
  } catch {
    return null;
  }
}

function snapshot(tool: string, paths: readonly string[], transfer: boolean): Target | null {
  const entries = new Map<string, FileEntry>();
  for (const p of paths) {
    const entry = fileEntry(p, transfer);
    if (!entry) return null;
    entries.set(p, entry);
  }
  // Looking past the first existing entry would disagree with Pi when both spellings exist.
  const file = tool === "write" || transfer ? paths[0] : [...entries].find(([, e]) => e.identity !== null)?.[0];
  return file === undefined ? null : { file, entries };
}

/** Owns the preflight pick until the matching result. The result verifies identities; it never picks again. */
export class FileToolTargets {
  private calls = new Map<string, FileCall>();

  /** The permission preflight may need the names before it is safe to inspect their entries. */
  prepare(id: string, tool: string, input: unknown, opts: FilePathContext): FileCall | undefined {
    const held = this.calls.get(id);
    if (held) return held.tool === tool ? held : undefined;
    if (!TRANSFERS.has(tool) && !FILE_TOOLS.has(tool)) return undefined;
    const call = { tool, spellings: fileSpellings(tool, input, opts) };
    this.calls.set(id, call);
    return call;
  }

  begin(id: string, tool: string, input: unknown, opts: FilePathContext): FileCall | undefined {
    const call = this.prepare(id, tool, input, opts);
    if (!call || call.target !== undefined) return call;
    const transfer = TRANSFERS.has(tool);
    let paths = call.spellings?.candidates ?? [];
    if (transfer) {
      const args = input as { src?: unknown; dst?: unknown } | undefined;
      const given = tool === "foreman_move" ? [args?.dst, args?.src] : [args?.dst];
      if (given.every((p): p is string => typeof p === "string")) paths = given.map((p) => path.isAbsolute(p) ? p : `${opts.cwd}${path.sep}${p}`);
    }
    call.target = snapshot(tool, paths, transfer);
    return call;
  }

  /** Sibling facts are predictive: Pi may not have called its hook yet. Only use candidate names then. */
  sibling(id: string, tool: string, input: unknown, opts: FilePathContext): FileCall | undefined {
    const held = this.calls.get(id);
    return held ? (held.tool === tool ? held : undefined) : { tool, spellings: fileSpellings(tool, input, opts) };
  }

  discard(id: string): void { this.calls.delete(id); }
  clear(): void { this.calls.clear(); }

  finish(id: string, tool: string, isError: boolean | undefined): Target | null {
    const call = this.calls.get(id);
    this.discard(id);
    const target = call?.target;
    if (isError || call?.tool !== tool || !target) return null;
    const transfer = TRANSFERS.has(tool);
    for (const [file, before] of target.entries) {
      const after = fileEntry(file, transfer);
      if (!after || after.real !== before.real) return null;
      if (file === target.file && before.identity === null && (tool === "write" || transfer)) {
        if (after.identity === null || (!transfer && after.referent !== undefined)) return null;
      } else if (tool === "foreman_move" && file !== target.file) {
        if (before.identity === null || after.identity !== null) return null;
      } else if (after.identity !== before.identity) return null;
      if (tool === "write" && before.referent === null) {
        if (!after.referent) return null;
      } else if (after.referent !== before.referent) return null;
    }
    return target;
  }
}
