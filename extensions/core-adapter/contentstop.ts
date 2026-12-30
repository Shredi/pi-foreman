import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { dirtyPaths, resolveCheckout, unchangedSince, type DirtyBase } from "./dirtybase.ts";
import { sessionContentStop, type RunEnd } from "./launchwait.ts";
import { tracksChildProvider, type ProviderSession } from "./providersession.ts";
import { capSet } from "./reviews.ts";
import { cleanLine } from "./strof.ts";

interface Session {
  id: string;
  ledgerByRun: ReadonlyMap<string, { builders?: readonly { checkout: string }[] }>;
  launchedRoles: ReadonlyMap<string, readonly string[]>;
  dirtyBase: DirtyBase | null;
}

// Both run-end channels share a bounded set. A reload has a new session object (and restores the launch route, not this set).
const noted = new WeakMap<Session, Map<string, true>>();

async function changes(id: string, checkouts: string[], baseline: DirtyBase | null, platform: string): Promise<string> {
  if (!checkouts.length) return `pi-foreman: run ${id}: the uncommitted changes could not be read (no builder checkout recorded).`;
  const lines = await Promise.all(checkouts.map(async (checkout) => {
    const dir = cleanLine(checkout);
    const unreadable = `run ${id}: the uncommitted changes in ${dir} could not be read.`;
    try {
      const c = await resolveCheckout(checkout, platform);
      if (!c) return unreadable;
      const dirty = await dirtyPaths(c.top);
      if (dirty === null) return unreadable;
      const base = baseline?.[c.key]?.paths;
      const same = base && dirty.length ? await unchangedSince(c.top, base) : null;
      const names = same ? dirty.filter((p) => !same.has(p)) : dirty;
      const when = base ? "These may include edits made before the run in this session." : "The state before the run is not known.";
      if (!names.length) return `run ${id} left no uncommitted changes in ${dir}.${base ? " (Compared with the session baseline.)" : ` ${when}`}`;
      const shown = names.slice(0, 20).map((p) => cleanLine(p)).join(", ");
      return `run ${id} left uncommitted changes in ${dir}: ${shown}${names.length > 20 ? ` (+${names.length - 20} more)` : ""}. ${when}`;
    } catch {
      return unreadable;
    }
  }));
  return `pi-foreman: ${lines.join("\n")}`;
}

/** A quiet notice before the open-parts check, then a best-effort dirty report after the run-end handler. */
export function noteContentStop(pi: Pick<ExtensionAPI, "sendMessage">, s: Session, end: RunEnd, evidence: ProviderSession[], data: unknown, platform: string, active: () => boolean): void {
  if (!end.policyBlock || noted.get(s)?.has(end.runId)) return;
  const route = s.ledgerByRun.get(end.runId);
  const launched = s.launchedRoles.get(end.runId);
  const event = data as { source?: string; sessionId?: string; results?: { agent?: unknown }[] };
  // Foreground completion can precede tool_result; its session id names the launch owner.
  if (!launched && !route && !(event.source === "foreground" && event.sessionId === s.id)) return;
  const roles = launched ?? [end.role, ...(Array.isArray(event.results) ? event.results.map((r) => r?.agent) : [])];
  const helper = roles.find((r): r is string => typeof r === "string" && tracksChildProvider(r));
  if (!helper && !route?.builders?.length) return;
  const seen = noted.get(s) ?? new Map<string, true>();
  capSet(seen, end.runId, true);
  noted.set(s, seen);

  const send = (content: string) => pi.sendMessage({ customType: "pi-foreman-content-stop", content, display: true }, { triggerTurn: false });
  const stops = evidence.filter(sessionContentStop);
  const first = stops[0];
  const id = cleanLine(end.runId).slice(0, 8);
  const role = cleanLine(first?.role || end.role || helper || "builder", 64);
  const who = first ? `, ${cleanLine(first.provider, 64)}/${cleanLine(first.model, 160)}${stops.length > 1 ? ` and ${stops.length - 1} more` : ""}` : "";
  send(`pi-foreman: run ${id} (${role}) was stopped by its provider for its content (content stop${who}). It is no failure of the work, and the harness does not climb: a stronger model of the same provider meets the same filter. Do not relaunch this task there. Ask your parent session, or the user when there is none, how to go on.`);

  if (roles.includes("builder") || route?.builders?.length) {
    const checkouts = [...new Set(route?.builders?.map((b) => b.checkout))];
    const baseline = s.dirtyBase;
    // Do not start Git or send the follow-up until the synchronous run-end work has finished.
    void Promise.resolve().then(() => changes(id, checkouts, baseline, platform)).then((text) => {
      if (active()) send(text);
    }).catch(() => undefined);
  }
}
