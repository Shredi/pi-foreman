// Run-end findings (docs/review.md): every completed review child of a run is handed to
// `scripts/foreman_findings.py record` (the verdict record's item numbers and located findings as JSON on stdin, the reviewed files in a
// temp list), which appends the review to the session's findings store. Fail-soft: a failed or slow call records nothing.
// The located findings are the `defect` findings of the reviewer's verdict record that name a file (verdict.ts); they
// feed the `finding` trace (file basename only) and the panel's attributed block (panel.ts PendingPanels).
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { withFileLock } from "./statefile.ts";
import { adviceOf, defectsOf } from "./verdict.ts";
import { splitLevel } from "./launchmodel.ts";
import type { PanelFinding } from "./panel.ts";
import type { ReviewLaunch, ReviewResult } from "./occasion.ts";

export interface Finding extends PanelFinding {
  id: string;
}

export const RECORD_TIMEOUT_MS = 10_000;

/** The id of a finding: the triple of scripts/foreman_findings.py `finding_id` (file, line // 5, class), first 12 hex of its sha1. */
export const findingId = (file: string, line: number | null, cls: string): string => crypto.createHash("sha1").update(`${file}\0${line !== null ? Math.floor(line / 5) : ""}\0${cls}`).digest("hex").slice(0, 12);

/** The located findings of a review result: its `defect` findings that name a file (a finding without a file cannot be located). */
export function findingsOfResult(r: Pick<ReviewResult, "findings">): Finding[] {
  return defectsOf(r.findings).flatMap((f) => (f.file ? [{ id: findingId(f.file, f.line ?? null, f.class ?? ""), file: f.file, line: f.line ?? null, class: f.class ?? "", note: f.text }] : []));
}

/** Unified-diff file names (`diff --git a/x b/y`, `+++ b/y`), repo-relative, in order, without repeats. */
export function filesOfDiff(diff: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const line of (diff ?? "").split(/\r?\n/)) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line) ?? /^\+\+\+ b\/(.+)$/.exec(line);
    if (m) out.add((m[2] ?? m[1]).trim());
  }
  return [...out];
}

/** Changed lines (added + removed) of a unified diff, file headers left out. */
export function diffLinesOf(diff: string | null | undefined): number {
  return (diff ?? "").split(/\r?\n/).filter((l) => /^[+-]/.test(l) && !/^(?:\+\+\+|---) (?:[ab]\/|\/dev\/null)/.test(l)).length;
}

/** `plan-*.md` and `plan-*.html` paths a plan-review task names, then the ledger: the files a plan review covers. */
export function planReviewFiles(task: string, ledger: string | null): string[] {
  const plans = [...task.matchAll(/[^\s`'"()<>[\]]*plan-[\w.-]+\.(?:md|html)[*_]*/g)].flatMap(([ref]) =>
    // A comma before another path separator could be in a directory name. Keep that path intact.
    ref.split(/(?<=\.(?:md|html)[*_]*),(?=[*_]*(?:[A-Za-z][\w-]+:)?plan-)(?!.*[\\/])/).map((file) => file
      // Strip paired marks around paths, not a literal leading underscore in a directory name.
      .replace(/^([*_]+)(.*)\1$/, "$2").replace(/[*_]+$/, "")
      // A label can precede a bare name, but a one-letter drive prefix or part of a word is not a label.
      .replace(/^[*_]*(?:[A-Za-z][\w-]+:)?(?=plan-[\w.-]+\.(?:md|html)$)/, "")),
  );
  return [...new Set([...plans, ...(ledger ? [ledger] : [])])];
}

/** A finding's file for the trace: its base name only (either separator). */
export const traceFile = (file: string): string => file.split(/[\\/]/).pop() ?? "";

export interface RecordContext {
  session: string;
  agentDir: string;
  runId: string;
  /** Workspace the review ran in (the result's cwd, else the session's). */
  cwd: string;
  head: string | null;
  /** The live reviewer rung, for a result that names no model. */
  live: string | null;
  now: number;
  /** Workspace key of the main checkout, `owner/name` of its remote and the branch checked out where the review ran (each omitted when unknown). */
  workspace?: string | null;
  repo?: string | null;
  branch?: string | null;
}

/** The `record` arguments of one review result (without --files-from). */
export function recordArgs(r: ReviewResult, launch: ReviewLaunch | null | undefined, c: RecordContext): string[] {
  const model = r.model ?? c.live ?? "unknown";
  const args = ["record", "--session", c.session, "--gate", r.occasion, "--model", model, "--rung", String(r.rung), "--primary", r.primary ? "1" : "0", "--role", r.role, "--run-id", c.runId, "--source", r.primary ? "live" : "panel", "--cwd", c.cwd, "--agent-dir", c.agentDir];
  if (c.head) args.push("--head", c.head);
  if (c.workspace) args.push("--workspace", c.workspace);
  if (c.repo) args.push("--repo", c.repo);
  if (c.branch) args.push("--branch", c.branch);
  if (r.verdict) args.push("--verdict", r.verdict.toUpperCase());
  if (launch) args.push("--secs", ((c.now - launch.started) / 1000).toFixed(1), "--started-ts", new Date(launch.started).toISOString());
  return args;
}

/** The JSON on stdin of a `record` call: the numbered items the reviewer gave a result (not `open`), its located findings and its advice (the `now` and `later` findings; the file is optional). */
export function recordInput(r: Pick<ReviewResult, "items" | "findings">): string {
  const items = r.items.flatMap((i) => (typeof i.id === "number" && i.result !== "open" ? [i.id] : []));
  const findings = findingsOfResult(r).map((f) => ({ file: f.file, line: f.line, class: f.class || undefined, note: f.note }));
  const advice = adviceOf(r.findings).map((f) => ({ kind: f.kind, note: f.text, ...(f.file ? { file: f.file } : {}), ...(f.line ? { line: f.line } : {}), ...(f.class ? { class: f.class } : {}) }));
  return JSON.stringify({ items, findings, advice });
}

/** Runs one `foreman_findings.py` call: args, stdin text; never throws in practice (runScript). */
export type RecordRunner = (args: string[], input: string) => Promise<{ text: string; ok: boolean }>;

/** Record one review result in the findings store (fail-soft); its located findings come from the verdict record. The temp file list lives in `tmpDir` and is removed after. */
export async function recordReview(r: ReviewResult, launch: ReviewLaunch | null | undefined, c: RecordContext, tmpDir: string, run: RecordRunner): Promise<Finding[]> {
  const list = path.join(tmpDir, `findings-files-${process.pid}-${Date.now()}-${r.index}-${Math.random().toString(36).slice(2, 8)}.txt`);
  try {
    fs.writeFileSync(list, (launch?.files ?? []).join("\n") + "\n", "utf8");
    await run([...recordArgs(r, launch, c), "--files-from", list], recordInput(r));
    return findingsOfResult(r);
  } catch {
    return findingsOfResult(r);
  } finally {
    try {
      fs.unlinkSync(list);
    } catch {
      // never written, or already gone
    }
  }
}

export interface RunEndFindings {
  /** Trace records: `finding` per located finding. */
  traces: Record<string, unknown>[];
  byResult: { result: ReviewResult; findings: Finding[] }[];
}

export interface RunEndInput {
  results: ReviewResult[];
  launch: ReviewLaunch | null | undefined;
  context: RecordContext;
  tmpDir: string;
}

/**
 * Record every review result of a run end (awaited one after the other) and trace its findings.
 */
export async function onReviewRunEnd(o: RunEndInput, run: RecordRunner): Promise<RunEndFindings> {
  const out: RunEndFindings = { traces: [], byResult: [] };
  for (const r of o.results) {
    const findings = await recordReview(r, o.launch, o.context, o.tmpDir, run);
    out.byResult.push({ result: r, findings });
    const model = r.model ?? o.context.live ?? "unknown";
    for (const f of findings) out.traces.push({ event: "finding", role: r.role, findingId: f.id, model: splitLevel(model).base, gate: r.occasion, class: f.class, file: traceFile(f.file), line: f.line, primary: r.primary });
  }
  return out;
}

/** IDs the store actually recorded for this run and occasion; a failed write or a filtered finding has no row. */
export function storedFindingIds(agentDir: string, session: string, runId: string, gate: ReviewResult["occasion"]): Set<string> {
  const ids = new Set<string>();
  let text: string;
  try {
    text = fs.readFileSync(sessionFileOf(agentDir, session), "utf8");
  } catch {
    return ids;
  }
  for (const line of text.split("\n")) {
    if (!line.includes('"finding"')) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (row.type === "finding" && row.runId === runId && row.gate === gate && typeof row.id === "string") ids.add(row.id);
    } catch {
      // A torn line is not a recorded finding.
    }
  }
  return ids;
}

/** `<agent dir>/pi-foreman/state/findings`, the findings store directory (scripts/foreman_findings.py `findings_dir`). */
export const findingsDirOf = (agentDir: string): string => path.join(agentDir, "pi-foreman", "state", "findings");

/** A session's findings file, named as `_session_id` of scripts/foreman_findings.py names it: characters outside [A-Za-z0-9._-] dropped, 64 at most, `session` when empty. */
export const sessionFileOf = (agentDir: string, session: string): string => path.join(findingsDirOf(agentDir), `${String(session ?? "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64) || "session"}.jsonl`);

export interface PrRow {
  session: string;
  workspace: string | null;
  repo: string;
  branch: string | null;
  number: number;
  head: string | null;
  ts: string;
}

/**
 * Appends a `pr` row to the session's findings file, once per PR number (and repository): under the lock file of the Python writer
 * (`<file>.lock`). Returns false when the row was already there. Throws on a lock timeout or a write error (the caller treats it as best effort).
 */
export function appendPrRow(agentDir: string, row: PrRow): boolean {
  const file = sessionFileOf(agentDir, row.session);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withFileLock(`${file}.lock`, () => {
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      // no file yet
    }
    for (const line of text.split("\n")) {
      if (!line.includes('"pr"')) continue;
      try {
        const r = JSON.parse(line) as Record<string, unknown>;
        if (r.type === "pr" && r.number === row.number && r.repo === row.repo) return false;
      } catch {
        // a torn line
      }
    }
    fs.appendFileSync(file, `${JSON.stringify({ type: "pr", ...row })}\n`, "utf8");
    return true;
  });
}
