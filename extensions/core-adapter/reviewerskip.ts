import { splitLevel } from "./model-ref.mjs";

const MAX_NOTES = 32;
const TTL = 60 * 60 * 1000;
export type OutageCause = "login" | "limit";
type Cause = OutageCause | "safety";
type Scope = { cause: OutageCause; provider: string } | { cause: "safety"; checkout: string; model: string };
type GetAvailable = () => readonly { provider: string; id: string }[];
type Note = Scope & { runId: string; at: number; entry: string; cleared?: true };
export type EntryState = { exact: boolean; skipped: Cause | null };

/** A name is exact only where the launcher is certain to resolve it unchanged, including with a thinking level. */
export function entryState(entry: string, available: ReadonlySet<string>, noted: readonly Note[]): EntryState {
  const base = splitLevel(entry).base;
  const provider = base.split("/", 1)[0];
  const exact = available.has(base) && ![...available].some((id) => id.startsWith(`${provider}/`) && splitLevel(id).level !== null);
  const byEntry = noted.find((n) => n.entry === base);
  const matching = byEntry ?? (exact ? noted.find((n) => n.cause === "safety" ? n.model === base : n.provider === provider) : undefined);
  return { exact, skipped: matching?.cause ?? null };
}

/** Short-lived selection notes, never persisted. One row per failure, even for the same provider. */
export class ReviewerSkips {
  private notes: Note[] = [];

  forCheckout(checkout: string, now = Date.now()): readonly Note[] {
    this.expire(now);
    return this.notes.filter((n) => !n.cleared && (n.cause !== "safety" || n.checkout === checkout));
  }

  reviewerState(checkout: string, getAvailable: GetAvailable): ((entry: string) => EntryState) | undefined {
    return stateFor(this.forCheckout(checkout), getAvailable);
  }

  outageState(getAvailable: GetAvailable): ((entry: string) => OutageCause | null) | undefined {
    this.expire(Date.now());
    const state = stateFor(this.notes.filter((n) => !n.cleared && n.cause !== "safety"), getAvailable);
    return state && ((entry) => {
      const { skipped } = state(entry);
      return skipped === "safety" ? null : skipped;
    });
  }

  note(runId: string, entry: string, scope: Scope, now = Date.now()): boolean {
    this.expire(now);
    if (this.notes.some((n) => n.runId === runId)) return false;
    this.notes = [...this.notes.slice(1 - MAX_NOTES), { ...scope, runId, at: now, entry: splitLevel(entry).base }];
    return true;
  }

  completed(provider: string | null, entry: string | null): void {
    const base = entry && splitLevel(entry).base;
    this.clear((n) => n.cause !== "safety" && (n.provider === provider || n.entry === base));
  }

  verdict(checkout: string): void {
    this.clear((n) => n.cause === "safety" && n.checkout === checkout);
  }

  listChanged(): void {
    this.clear(() => true);
  }

  private clear(matches: (note: Note) => boolean): void {
    // Cleared rows no longer affect selection, but suppress re-delivery until they expire or are evicted.
    for (const note of this.notes) if (!note.cleared && matches(note)) note.cleared = true;
  }

  private expire(now: number): void {
    this.notes = this.notes.filter((n) => now - n.at < TTL);
  }
}

function stateFor(noted: readonly Note[], getAvailable: GetAvailable): ((entry: string) => EntryState) | undefined {
  if (!noted.length) return undefined;
  const available = new Set<string>();
  try { for (const m of getAvailable()) available.add(`${m.provider}/${m.id}`); } catch { available.clear(); }
  return (entry) => entryState(entry, available, noted);
}