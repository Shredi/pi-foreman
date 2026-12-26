// Synthetic disk fixtures and session facts for the judge bench. The gate's reader handles the actual reads.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { harnessCliFact } from "./harnesscli.ts";
import { MAX_OWN_CHILDREN, MAX_OWN_PER_LIST, noOwnFacts } from "./sessionowns.ts";
import type { JudgeCall } from "./classifier.ts";
import type { CorpusRow } from "./judgebench.ts";

export interface BenchFixtureFields {
  /** Portable worktree-relative paths. An empty list supplies a real read scope without adding files. */
  files?: { path: string; text: string }[];
  /** IDs from an example owned PR and from the list of cancellable runs. Main only. */
  ownRuns?: { failed?: string[]; cancellable?: string[] };
  /** Child labels (`label@machine` for remote children), in display order. Main only. */
  ownChildren?: string[];
  /** Add the package's live harness command fact. Main only. */
  harnessCli?: boolean;
}

const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)/i;
const segment = (s: string): boolean => !!s && !/[<>:"\\|?*\x00-\x1f]|[ .]$/.test(s) && !reserved.test(s);

function validFiles(v: unknown): v is NonNullable<BenchFixtureFields["files"]> {
  if (!Array.isArray(v)) return false;
  const paths = new Set<string>();
  for (const f of v as Record<string, unknown>[]) {
    if (!f || typeof f !== "object" || Object.keys(f).length !== 2 || typeof f.path !== "string" || typeof f.text !== "string" || !f.path.split("/").every(segment)) return false;
    const key = f.path.normalize().toLowerCase();
    if (paths.has(key)) return false;
    paths.add(key);
  }
  for (const p of paths) for (let i = p.indexOf("/"); i !== -1; i = p.indexOf("/", i + 1)) if (paths.has(p.slice(0, i))) return false;
  return true;
}

function validRuns(v: unknown): boolean {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const fields = Object.entries(v);
  return fields.length > 0 && fields.every(([k, ids]) => (k === "failed" || k === "cancellable") && Array.isArray(ids) && ids.length <= MAX_OWN_PER_LIST && ids.every((id: unknown) => typeof id === "string" && /^[0-9]{1,20}$/.test(id)));
}

function validChildren(v: unknown): boolean {
  return Array.isArray(v) && v.length > 0 && v.length <= MAX_OWN_CHILDREN && v.every((label: unknown) =>
    typeof label === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/.test(label));
}

export function fixtureProblems(r: Record<string, unknown>): string[] {
  return [
    ...(r.files !== undefined && !validFiles(r.files) ? ["files is not a list of {path, text} objects with distinct portable worktree-relative paths"] : []),
    ...(r.ownRuns !== undefined && (r.role !== "main" || !validRuns(r.ownRuns)) ? ["ownRuns is not {failed and/or cancellable: [run ids]} on a main row"] : []),
    ...(r.ownChildren !== undefined && (r.role !== "main" || !validChildren(r.ownChildren)) ? ["ownChildren is not a list of 1 to 24 labels or label@machine addresses on a main row"] : []),
    ...(r.harnessCli !== undefined && (r.role !== "main" || typeof r.harnessCli !== "boolean") ? ["harnessCli is not a boolean on a main row"] : []),
  ];
}

export function fixtureFacts(row: CorpusRow, worktree: string): Pick<JudgeCall, "owns" | "harnessCli"> {
  const runs = row.role === "main" ? row.ownRuns : undefined;
  const children = row.role === "main" ? row.ownChildren : undefined;
  return {
    ...(row.ownTerminals || runs?.failed?.length || runs?.cancellable?.length || children?.length ? { owns: {
      ...noOwnFacts(),
      ...(children?.length ? { children: children.map((label) => ({ label })) } : {}),
      ...(row.ownTerminals ? { finishedTerminals: row.ownTerminals.finished } : {}),
      ...(runs?.failed?.length ? { prs: [{ pr: "example.com demo/project#7", cwd: worktree, head: "aaaaaaaaaaaa", failedRuns: runs.failed }] } : {}),
      ...(runs?.cancellable?.length ? { cancellableRuns: runs.cancellable } : {}),
    } } : {}),
    ...(row.role === "main" && row.harnessCli ? { harnessCli: harnessCliFact() } : {}),
  };
}

export async function withBenchWorktree<T>(files: BenchFixtureFields["files"], run: (worktree?: string) => Promise<T>): Promise<T> {
  if (files === undefined) return run();
  // runModel also accepts rows furnished by callers, not just those checked by parseCorpus.
  if (!validFiles(files)) throw new Error("invalid bench fixture files");
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "pf-judge-row-"));
  try {
    for (const f of files) {
      const p = path.join(worktree, f.path);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, f.text, { flag: "wx" });
    }
    return await run(worktree);
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true, maxRetries: 3 });
  }
}
