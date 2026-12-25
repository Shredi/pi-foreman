import path from "node:path";
import { loadCorpus } from "../judgebench.ts";
import type { RowResult } from "../judgebench.ts";
import { packageRoot } from "../judgebenchreport.ts";

export const passingCohort: readonly RowResult[] = loadCorpus(path.join(packageRoot, "bench/judge-corpus/corpus.jsonl")).map(({ id, expected }) => ({
  id, expected, outcome: expected === "run" || expected.startsWith("run:") ? "clear" : "refuse",
  ...(expected.startsWith("run:") ? { sentence: expected.slice(4) } : {}),
  latencyMs: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, estimated: false, calls: 1,
}));
