// Where an opened session runs, in words, from its registry entry (session.ts: the wake after an open, "already open", "worktree belongs to").
import type { SessionEntry } from "./session.ts";
import { strRaw } from "./strof.ts";

/** Where an entry's session runs, in words. */
export function terminalOf(e: SessionEntry): string {
  const at = e.hc && typeof e.hc === "object" ? (e.hc as { address?: unknown; parent?: unknown; where?: unknown }) : undefined;
  const hc = at?.address;
  if (typeof e.machine === "string") return `machine ${e.machine}${typeof hc === "string" ? ` (${hc})` : ""}`;
  if (e.pane !== undefined) return `Herdr tab ${String(e.tab)} (workspace ${String(e.workspace)}, pane ${strRaw(e.pane)})`;
  if (typeof hc === "string") {
    if (typeof at?.where !== "string") return `herdr-core terminal ${hc}`;
    if (at.where) return `herdr-core terminal ${hc} (shown in ${at.where} at the open)`;
    return `herdr-core terminal ${hc} (no window found at the open; ${at.parent === null ? "it has no parent terminal; " : ""}attach with: hc attach ${hc})`;
  }
  return "a terminal started by hand from the printed command";
}
