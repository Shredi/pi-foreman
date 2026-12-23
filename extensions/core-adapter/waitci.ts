// GitHub Actions reads and freshness rules for a CI wait.
import { execFile } from "node:child_process";
import { resolveGh } from "./ghbin.ts";
import { strOf } from "./strof.ts";

export const CI_TIMEOUT_MS = 30_000;
export const GH_MISSING = "gh was not found on PATH outside the workspace (empty, relative and workspace PATH entries are skipped).";

function ghReader(cwd: string): (args: string[]) => Promise<string> {
  const gh = resolveGh(cwd);
  if (!gh) throw new Error(GH_MISSING);
  return (args) => new Promise((resolve, reject) => {
    execFile(gh, args, { cwd, timeout: CI_TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || "").trim() || err.message));
      resolve(stdout);
    });
  });
}

/** Pin the jobs read to the completed attempt so a rerun cannot mix answers. */
export async function ghRunView(runId: string, cwd: string, read = ghReader(cwd)): Promise<CiStatus> {
  const args = ["run", "view", runId];
  const fields = "status,conclusion,url,attempt";
  const summary = parseGhRunView(await read([...args, "--json", fields]));
  if (summary.status !== "completed") return { ...summary, completedAt: null };
  return parseGhRunView(await read([...args, "--attempt", String(summary.attempt), "--json", `${fields},jobs`]));
}

export interface CiStatus {
  status: string;
  conclusion: string;
  url: string;
  attempt: number;
  completedAt: number | null;
}

export function parseGhRunView(raw: string): CiStatus {
  let j: Record<string, unknown> | null;
  try {
    j = JSON.parse(raw) as Record<string, unknown> | null;
  } catch {
    throw new Error("gh run view: unreadable JSON");
  }
  const attempt = j?.attempt;
  if (!j || typeof attempt !== "number" || !Number.isInteger(attempt) || attempt <= 0) throw new Error("gh run view: no run attempt");
  let completedAt: number | null = null;
  if (Array.isArray(j.jobs)) {
    for (const job of j.jobs as ({ status?: unknown; completedAt?: unknown } | null)[]) {
      const end = job?.status === "completed" && typeof job.completedAt === "string" ? Date.parse(job.completedAt) : NaN;
      if (!Number.isFinite(end)) {
        completedAt = null;
        break;
      }
      completedAt = completedAt === null ? end : Math.max(completedAt, end);
    }
  }
  return { status: strOf(j.status), conclusion: strOf(j.conclusion), url: strOf(j.url), attempt, completedAt };
}

export interface CiWaitState {
  highest: number;
  unconfirmed?: number;
}

/** An error supplies no answer, so the caller leaves this state alone on a poll error. */
export function ciAnswer(state: CiWaitState | undefined, r: CiStatus, started: number): CiWaitState & { outcome?: string } {
  if (state && r.attempt < state.highest) return state;
  const highest = r.attempt;
  if (r.status !== "completed") return { highest };
  const conclusion = r.conclusion || "unknown";
  if (r.completedAt !== null && r.completedAt >= started) return { highest, outcome: `${conclusion} (attempt ${highest}) ${r.url}` };
  if (state?.unconfirmed !== highest) return { highest, unconfirmed: highest };
  return { highest, outcome: `no new completion confirmed: attempt ${highest} is completed (${conclusion}), but no job end after the start of this wait was found ${r.url}` };
}
