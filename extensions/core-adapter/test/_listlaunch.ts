import assert from "node:assert/strict";
import { chooseLaunchModels } from "../launchchoice.ts";
import type { LadderState } from "../ladder.ts";
import { takeSizing } from "../sizing.ts";

type Input = Parameters<typeof chooseLaunchModels>[0];
type Facts = Parameters<typeof chooseLaunchModels>[1];
type Options = Partial<Omit<Facts, "ladder" | "resolution" | "sizing">>;

/** A resolved role list for planner tests, without a config subprocess or a live Pi session. */
export const listed = (...models: string[]): Input => ({ model: models[0], entries: models.map((model) => ({ model })) });

export function choose(input: Input, roles: Facts["resolution"]["roles"], ladder: LadderState, options: Options = {}) {
  return chooseLaunchModels(input, {
    resolution: { provider: "p", source: "cli", roles }, ladder, sizing: takeSizing(input),
    ranks: new Map(), foreman: null, tier: "standard", reviewFailed: false,
    recordedRisks: [], cwd: process.cwd(), maxThinking: undefined, childMaxThinking: undefined, ...options,
  });
}

export function plan(...args: Parameters<typeof choose>) {
  const result = choose(...args);
  assert.ok(!("code" in result), "text" in result ? result.text : undefined);
  return result;
}
