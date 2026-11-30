// `foreman_worktree_remove`: which registry session uses the worktree, and where its `.workflow/` notes are copied
// before the remove. The adapter decides this from the session registry; the model never supplies it.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readRegistry, registryFile, type SessionEntry } from "./session.ts";

const PRUNE_NOTE = "pruned: process and terminal gone"; // what `prune` wrote before it set `closedBy` (foreman_session.py PRUNE_NOTE)

export type WorktreeArchivePlan = { kind: "in_use"; label: string } | { kind: "unreadable" } | { kind: "archive"; dir: string };

/** realpath that also resolves the part below the nearest existing ancestor (matches Python's os.path.realpath). */
function real(p: string): string {
  const r = path.resolve(p);
  const rest: string[] = [];
  let cur = r;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return r;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

function fold(p: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? p.replace(/\\/g, "/").toLowerCase() : p;
}

function inside(root: string, p: string): boolean {
  const rel = path.relative(fold(root), fold(p));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** A child that `prune` closed may be restarted in its folder. */
function prunedClosed(e: SessionEntry): boolean {
  return e.status === "closed" && (e.closedBy === "prune" || e.note === PRUNE_NOTE);
}

/**
 * Local registry entries (never a `machine` one) whose cwd is inside `target`: one that is not closed or failed, or that
 * `prune` closed, refuses the remove (`in_use`); the calling session's own entry (`child` is one of `selfIds`: its intercom id or Pi
 * session id) never counts, as `in_use_by` in foreman_close.py skips the closing `sid`. Else the archive folder: the newest closed entry's `<handoff>/workflow`
 * (the self-finish archive uses the same folder), or with no entry a fixed folder per worktree in the state dir.
 */
export function worktreeArchivePlan(agentDir: string, target: string, selfIds: readonly string[] = []): WorktreeArchivePlan {
  const root = real(target);
  try {
    const r = JSON.parse(fs.readFileSync(registryFile(agentDir), "utf8")) as { sessions?: unknown };
    if (!r || !Array.isArray(r.sessions)) return { kind: "unreadable" };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { kind: "unreadable" }; // a missing file is "no entries"
  }
  const mine = readRegistry(agentDir).sessions.filter((e) => e.machine === undefined && typeof e.cwd === "string" && e.cwd !== "" && inside(root, real(e.cwd)));
  for (const e of mine) {
    if (selfIds.includes(e.child)) continue;
    if ((e.status !== "closed" && e.status !== "failed") || prunedClosed(e)) return { kind: "in_use", label: e.label };
  }
  const closed = mine.filter((e) => e.status === "closed" && typeof e.handoff === "string" && path.isAbsolute(e.handoff));
  closed.sort((a, b) => String(b.opened ?? "").localeCompare(String(a.opened ?? "")));
  if (closed[0]) return { kind: "archive", dir: path.join(real(closed[0].handoff as string), "workflow") };
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 8);
  return { kind: "archive", dir: path.join(real(path.join(agentDir, "pi-foreman", "state")), "workflow-archive", `${path.basename(root)}-${hash}`) };
}
