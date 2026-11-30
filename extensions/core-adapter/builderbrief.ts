// Explorer brief for builders (frugal-roles D7, item 5): when an explorer run of this session has
// ended, the next builder launch gets its report (bounded) and result path prepended to the task,
// so the builder does not redo the exploration. Foreman side, in memory. Each report is handed
// over once. Composes with ladder.ts: the rung-up handoff is prepended after this (handoff first).
import { BRIEF_CLOSE, BRIEF_OPEN, neutraliseMarkers } from "./blockmarkers.ts";
import type { RunEnd } from "./launchwait.ts";

export const BRIEF_MAX = 16_000;
export { BRIEF_CLOSE, BRIEF_OPEN };

export interface Brief {
  runId: string;
  summary: string;
  resultPath: string | null;
  /** The full report as a file the builder can read without an ask (childscratch.ts storeBrief). */
  briefPath?: string | null;
}

/** `exists` (D178): a result or brief path it rejects is left out of the block (the folder may be gone by the time a builder launches). */
export function briefBlock(b0: Brief, exists?: (p: string) => boolean): string {
  const b: Brief = exists ? { ...b0, resultPath: b0.resultPath && exists(b0.resultPath) ? b0.resultPath : null, briefPath: b0.briefPath && exists(b0.briefPath) ? b0.briefPath : null } : b0;
  const cut = b.summary.length > BRIEF_MAX;
  const cutNote = !cut ? "" : b.briefPath ? `\n[... cut at ${BRIEF_MAX} characters]` : `\n[... cut at ${BRIEF_MAX} characters${b.resultPath ? "; the full report is under the result path" : ""}]`;
  const note = cutNote + (b.briefPath ? `\n[full brief at ${b.briefPath}]` : "");
  const s = neutraliseMarkers((cut ? b.summary.slice(0, BRIEF_MAX) : b.summary) + note);
  return [`${BRIEF_OPEN} Findings of the explorer run ${neutraliseMarkers(b.runId)}; use them instead of exploring again.`, s, ...(b.resultPath ? [`Full result: ${neutraliseMarkers(b.resultPath)}`] : []), BRIEF_CLOSE, ""].join("\n");
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export class ExplorerBrief {
  private latest: Brief | null = null;

  /** A run end: an explorer run that completed with a report becomes the latest brief; `store` writes the full report to a file (null = none). */
  onRunEnd(end: RunEnd | null, roles?: readonly string[], store?: (runId: string, text: string) => string | null): void {
    const role = end?.role ?? (roles && roles.length === 1 ? roles[0] : null);
    if (end && role === "explorer" && end.status === "completed" && end.summary.trim()) {
      const summary = end.summary.trim();
      this.latest = { runId: end.runId, summary, resultPath: end.resultPath, briefPath: store ? store(end.runId, summary) : null };
    }
  }

  /**
   * Prepend the brief to the task of every fresh builder step of a `subagent` input (single, tasks,
   * chain); a resume carries no brief. Returns the trace records.
   */
  apply(input: Record<string, unknown>, exists?: (p: string) => boolean): Record<string, unknown>[] {
    const b = this.latest;
    if (!b || typeof input.action === "string") return [];
    const out: Record<string, unknown>[] = [];
    const block = briefBlock(b, exists);
    const visit = (e: unknown): void => {
      if (!isObj(e)) return;
      if (e.agent === "builder" && typeof e.task === "string") {
        e.task = block + e.task;
        out.push({ event: "explorer_brief", role: "builder", chars: block.length, cut: b.summary.length > BRIEF_MAX, action: b.briefPath && (!exists || exists(b.briefPath)) ? "file" : "none" });
      }
      for (const k of ["tasks", "chain", "parallel"]) if (Array.isArray(e[k])) e[k].forEach(visit);
    };
    visit(input);
    if (out.length > 0) this.latest = null;
    return out;
  }
}
