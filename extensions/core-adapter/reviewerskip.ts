import { splitLevel } from "./model-ref.mjs";

const MAX_RUNS = 32;
const TTL = 60 * 60 * 1000;
export type OutageCause = "login" | "limit";
type Cause = OutageCause | "safety";
type Scope = { cause: OutageCause; provider: string } | { cause: "safety"; checkout: string; model: string };
type GetAvailable = () => readonly { provider: string; id: string }[];
export type SkipFailure = Scope & { entry: string };
type Note = SkipFailure & { runId: string; at: number; cleared?: true };
type NoteRun = { id: string; at: number; notes: Note[] };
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

/** Short-lived selection notes, never persisted. Keep all distinct failures of a run together. */
export class ReviewerSkips {
  private runs: NoteRun[] = [];

  private get notes(): Note[] { return this.runs.flatMap((run) => run.notes); }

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
    return this.noteRun(runId, [{ ...scope, entry }], now);
  }

  noteRun(runId: string, failures: readonly SkipFailure[], now = Date.now()): boolean {
    this.expire(now);
    if (this.runs.some((run) => run.id === runId)) return false;
    if (!failures.length) return true;
    const notes = new Map<string, Note>();
    for (const failure of failures) {
      const entry = splitLevel(failure.entry).base;
      const key = JSON.stringify(failure.cause === "safety" ? [entry, failure.checkout, failure.model] : [entry, failure.provider]);
      if (!notes.has(key)) notes.set(key, { ...failure, entry, runId, at: now });
    }
    this.runs = [...this.runs.slice(1 - MAX_RUNS), { id: runId, at: now, notes: [...notes.values()] }];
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
    // Clearing changes selection per row, but the run still suppresses re-delivery.
    for (const note of this.notes) if (!note.cleared && matches(note)) note.cleared = true;
  }

  private expire(now: number): void {
    this.runs = this.runs.filter((run) => now - run.at < TTL);
  }
}

function stateFor(noted: readonly Note[], getAvailable: GetAvailable): ((entry: string) => EntryState) | undefined {
  if (!noted.length) return undefined;
  const available = new Set<string>();
  try { for (const m of getAvailable()) available.add(`${m.provider}/${m.id}`); } catch { available.clear(); }
  return (entry) => entryState(entry, available, noted);
}