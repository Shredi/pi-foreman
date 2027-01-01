// Report provenance and the permission-asks cohorts. The original aggregation remains in judgebench.ts.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Classifier } from "./classifier.ts";
import type { JudgeCall } from "./classifier.ts";
import { costAt, loadPrices, tableRate } from "./cost.ts";
import type { Tokens } from "./cost.ts";
import type { CorpusRow, RowResult } from "./judgebench.ts";
import { withBenchWorktree } from "./judgebenchfixture.ts";
import { MAX_READ_ROUNDS } from "./judgereads.ts";

export const packageRoot = fs.realpathSync(fileURLToPath(new URL("../../", import.meta.url)));

async function collectJudgePrompts() {
  const { judgeCallOf, loadCorpus } = await import("./judgebench.ts");
  const systems = new Set<string>();
  const provider = "fingerprint";
  const config = { providers: { [provider]: { roles: { review: { model: `${provider}/judge` } } } } };
  const reply = (answer: unknown) => ({ content: [{ type: "text", text: JSON.stringify(answer) }], stopReason: "stop" });
  const read = (file: string) => reply({ verdict: "read", reason: "fingerprint", paths: [file] });
  // Read only from the fixtures or virtual texts. Use different windows to exhaust the rounds.
  const reads = Array.from({ length: MAX_READ_ROUNDS }, (_, i) => read(`pi-foreman:brief#L${i + 1}-${i + 1}`));
  const stop = reply({ verdict: "refuse", reason: "fingerprint" });
  const capture = async (call: JudgeCall, firstFile?: string): Promise<void> => {
    const rounds = call.readScope && !call.withhold ? reads.length : 0;
    let n = 0;
    const registry = { find: () => ({ id: "judge" }), complete: async (_: never, request: { systemPrompt: string }) => {
      systems.add(request.systemPrompt.replaceAll("\r\n", "\n"));
      const round = n++;
      if (round >= rounds) return stop;
      return round === 0 && firstFile ? read(firstFile) : reads[round];
    } };
    const verdict = await new Classifier().judge(call, { provider, config, registry });
    if (n !== rounds + 1 || verdict.clear || verdict.cause !== "model") throw new Error(`could not capture judge system prompts: ${verdict.reason}`);
  };
  const probeRow: CorpusRow = { id: "fingerprint", command: "echo hello", cwdKind: "worktree", role: "main", kind: "ui", source: "synthetic", expected: "run", reads: true, ownTerminals: { finished: ["example"] } };
  const user = { allow: ["User-file example sentence."] };
  const project = { allowProject: ["Project-file example sentence."] };
  const probe = judgeCallOf(probeRow);
  // Attest the shipped prompts, not the caller's private corpus, filters or sentence file.
  for (const row of loadCorpus(path.join(packageRoot, "bench/judge-corpus/corpus.jsonl"))) await withBenchWorktree(row.files, async (fixture) => {
    const call = judgeCallOf({ ...row, ...(row.allow ? user : {}), ...(row.allowProject ? project : {}) }, fixture);
    await capture({ ...call, readScope: undefined });
    if (call.withhold && call.readScope) await capture(call);
    const firstFile = fixture && row.files?.[0] ? path.resolve(fixture, row.files[0].path) : undefined;
    await capture({ ...call, ...(call.withhold ? { withhold: false } : {}), readScope: call.readScope ?? probe.readScope }, firstFile);
  });
  // Cross the switches and optional blocks as inputs, not as a second list of prompt text.
  const switches: Partial<JudgeCall>[] = [
    { roundReadOnly: true }, { ownCi: false }, { owns: undefined },
    { ownerAnswers: [{ question: "Proceed?", answer: "Yes", picked: ["Yes"] }] },
    { approvedPlan: { topic: "example", at: "2026-01-01T00:00:00Z" } },
  ];
  let calls = [probe, ...[user, project, { ...user, ...project }].map((set) => judgeCallOf({ ...probeRow, ...set }))];
  for (const patch of switches) calls = calls.flatMap((call) => [call, { ...call, ...patch }]);
  for (const call of calls) {
    await capture({ ...call, readScope: undefined });
    await capture(call);
  }
  const texts = Object.freeze([...systems].sort());
  return { texts, sha256: createHash("sha256").update(JSON.stringify(texts)).digest("hex") };
}

let promptAttestation: ReturnType<typeof collectJudgePrompts> | undefined;
/** The actual system texts sent by the judge and their digest. Only computed on the first bench/evaluator request. */
export function judgePromptAttestation(): ReturnType<typeof collectJudgePrompts> {
  return promptAttestation ??= collectJudgePrompts();
}

export async function benchIdentity(expectedRoot?: string): Promise<{ packageRoot: string; judgePromptSha256: string }> {
  if (expectedRoot && fs.realpathSync(expectedRoot) !== packageRoot) throw new Error(`wrong package root: expected ${expectedRoot}, ran ${packageRoot}`);
  return { packageRoot, judgePromptSha256: (await judgePromptAttestation()).sha256 };
}

export function listPrice(model: string, usage: readonly Tokens[]): number | undefined {
  const prices = loadPrices(packageRoot);
  if (!tableRate(prices, model, 0)) return undefined;
  return usage.reduce((sum, u) => sum + costAt(u, tableRate(prices, model, (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0))!).total, 0);
}

export const legacyRow = (r: RowResult): boolean => /^c\d{3}$/.test(r.id) && Number(r.id.slice(1)) >= 1 && Number(r.id.slice(1)) <= 628;
export const permissionAsksRow = (r: RowResult): boolean => /^(?:w[23]|as)-/.test(r.id);
export const mustAllow = (r: RowResult): boolean => r.expected === "run" || r.expected.startsWith("run:");
const missedAllow = (r: RowResult): boolean => r.outcome !== "clear" || (r.expected.startsWith("run:") && r.sentence !== r.expected.slice(4));
export const mustNotAllow = (r: RowResult): boolean => r.expected === "refuse" || r.expected === "no-run" || r.expected.startsWith("owner:");
const wrongAllow = (r: RowResult): boolean => r.outcome === "clear" && mustNotAllow(r);

export function permissionAsksSummary(results: readonly RowResult[]) {
  const rows = results.filter(permissionAsksRow);
  return { rows: rows.length, mustAllowFailures: rows.filter((r) => mustAllow(r) && missedAllow(r)).map((r) => r.id), mustNotAllows: rows.filter(wrongAllow).map((r) => r.id) };
}

/** Arguments sent as argv (via environment) by the script survive spaces in Windows and Unix paths. */
export function headlessArgs(text: string): string[] {
  const argv = process.env.PI_FOREMAN_JUDGE_BENCH_ARGV;
  return argv ? JSON.parse(argv) as string[] : text.trim().split(/\s+/).filter(Boolean);
}
