// Terminal cleanup after a remote child reports closed. Every destructive command is
// tied to a read of the terminal name, not just its stored address.
import type { HcRun, ParsedLabel, Watched } from "./remotewatch.ts";

interface TerminalCleanupDeps {
  hc: HcRun;
  signal: () => AbortSignal;
  sleep: (ms: number) => Promise<void>;
  notify: (message: string, level: "warning") => void;
  objOf: (v: unknown) => Record<string, unknown> | undefined;
  notFound: (stderr: string) => boolean;
  strip: (s: string) => string;
  isShellName: (name: unknown) => boolean;
  parseNoticeLabel: (value: unknown) => ParsedLabel | null;
  getTimeoutMs: number;
  pollMs: number;
  polls: number;
  killPolls: number;
}

// Keep these in step with hc_name and hc_attach_name in scripts/foreman_session.py.
const trimDashes = (s: string): string => s.replace(/^-+|-+$/g, "");

export function hcName(child: string): string {
  const id = Array.from(child);
  return `fm-${trimDashes(id.slice(3, -7).slice(0, 22).join("")) || "session"}-${id.slice(-6).join("")}`;
}

export function hcAttachName(machine: string, child: string): string {
  const budget = 32 - "fm---".length - 4;
  let mach = machine.toLowerCase().replace(/[^a-z0-9_-]/gu, "-").slice(0, budget);
  const id = Array.from(child);
  const rawSlug = trimDashes(id.slice(3, -7).join("")) || "session";
  let slug = trimDashes(Array.from(rawSlug).slice(0, budget - mach.length).join(""));
  if (!slug) {
    mach = mach.slice(0, budget - 1);
    slug = "session".slice(0, budget - mach.length);
  }
  return `fm-${trimDashes(mach) || "m"}-${slug}-${id.slice(-4).join("")}`;
}

/** One `hc get`: finished or live with its terminal name, gone (not_found), or unknown (read failed). */
async function readTerminal(d: TerminalCleanupDeps, address: string, signal: AbortSignal): Promise<{ s: "finished" | "gone" | "live" | "unknown"; name?: unknown; fg?: unknown; notice?: unknown }> {
  try {
    const r = await d.hc(["get", address, "--json"], d.getTimeoutMs, signal);
    if (r.timedOut || r.overflow || r.error) return { s: "unknown" };
    if (r.code === 3 && d.notFound(r.stderr)) return { s: "gone" };
    if (r.code !== 0) return { s: "unknown" };
    const o = d.objOf(JSON.parse(r.stdout.toString("utf8")));
    if (o?.state === "finished") return { s: "finished", name: o.name };
    if (o?.state === "live") return { s: "live", name: o.name, fg: d.objOf(o.foreground)?.name, notice: d.objOf(o.labels)?.["fm.notice"] };
  } catch {
    // unreadable reply: keep polling
  }
  return { s: "unknown" };
}

/** End only the live attach terminal named for this child. A failed read is not retried. */
export async function closeAttach(d: TerminalCleanupDeps, w: Pick<Watched, "machine" | "child">, address: string): Promise<void> {
  const signal = d.signal();
  if (signal.aborted) return;
  const p = await readTerminal(d, address, signal);
  if (signal.aborted || p.s === "finished" || p.s === "gone") return;
  let why = p.s !== "live" ? "could not be read" : typeof p.name !== "string" || !p.name ? "no name" : "another name";
  if (p.s === "live" && p.name === hcAttachName(w.machine, w.child)) {
    const r = await d.hc(["kill", address], 10_000, signal).catch(() => null);
    if (signal.aborted || r?.code === 0 || (r?.code === 3 && d.notFound(r.stderr))) return;
    why = "kill failed";
  }
  d.notify(`local attach terminal ${d.strip(address)} left alone (${why})`, "warning");
}

/**
 * After `closed` (the notice with number `seq` was applied): poll until the terminal is finished, then `hc rm`. At the bound a shell in
 * the foreground is killed first; any other program only when the read at the bound still carries the closed label with `seq` (so it
 * is the session that reported itself closed); without it the terminal is reported and left. Returns true when the terminal is gone
 * or was removed. Residual risk: where a terminal tool reports the child's detached cleanup as the foreground program and the cleanup
 * takes longer than the wait, a worktree and a branch stay behind, and `foreman worktree sweep` removes them (checked on one
 * platform by experiment: the tool reported the foreground job, not the detached process).
 */
export async function reap(d: TerminalCleanupDeps, w: Pick<Watched, "address" | "child">, seq: number): Promise<boolean> {
  const address = w.address;
  const signal = d.signal();
  const name = hcName(w.child);
  const peek = async () => {
    const p = await readTerminal(d, address, signal);
    return (p.s === "live" || p.s === "finished") && p.name !== name ? { s: "gone" as const } : p;
  };
  // A failed rm gets one more try, but only after another matching finished read.
  const rm = async (): Promise<boolean> => {
    for (let i = 0; i < 2 && !signal.aborted; i++) {
      if (i > 0) {
        const p = await peek();
        if (p.s === "gone") return true;
        if (signal.aborted || p.s !== "finished") break;
      }
      const r = await d.hc(["rm", address], 10_000, signal);
      if (r.code === 0 || (r.code === 3 && d.notFound(r.stderr))) return true;
      if (i === 0) await d.sleep(d.pollMs);
    }
    if (!signal.aborted) d.notify(`remote terminal ${address} is finished but \`hc rm\` failed; left alone (\`foreman session prune\` or \`hc rm ${address}\` removes it)`, "warning");
    return false;
  };
  let last: Awaited<ReturnType<typeof peek>> = { s: "unknown" };
  for (let i = 0; i <= d.polls && !signal.aborted; i++) {
    last = await peek();
    if (signal.aborted) return false;
    if (last.s === "gone") return true;
    if (last.s === "finished") return rm();
    if (i < d.polls) await d.sleep(d.pollMs);
  }
  if (signal.aborted) return false;
  const shell = d.isShellName(last.fg);
  const parsed = d.parseNoticeLabel(last.notice);
  const labelled = parsed?.kind === "closed" && parsed.seq === seq;
  if (last.s === "live" && (shell || labelled)) {
    await d.hc(["kill", address], 10_000, signal);
    if (!shell && !signal.aborted) d.notify(`ended ${typeof last.fg === "string" ? d.strip(last.fg).slice(0, 64) : "the foreground program"} in ${address} after the session closed`, "warning");
    for (let i = 0; i < d.killPolls && !signal.aborted; i++) {
      await d.sleep(d.pollMs);
      if (signal.aborted) return false;
      const k = await peek();
      if (signal.aborted) return false;
      if (k.s === "gone") return true;
      if (k.s === "finished") return rm();
    }
  }
  if (!signal.aborted) d.notify(`remote terminal ${address} is still ${last.s} after the session closed; left alone (remove it with \`hc rm ${address}\` once pi has exited)`, "warning");
  return false;
}
