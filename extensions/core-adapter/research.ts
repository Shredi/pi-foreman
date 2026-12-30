// Only a head [research] tag on an explorer task asks for the research model floor.
import type { Json } from "./config.ts";
import { launchEntries } from "./ladder.ts";
import { splitLevel } from "./launchmodel.ts";
import { headTokens } from "./occasion.ts";

export function researchMarkerOf(text: unknown): "research" | null {
  return typeof text === "string" && headTokens(text).some((t) => t.trim().toLowerCase() === "research") ? "research" : null;
}

/** A marked entry writes research_rung instead of launch_entry, so retro counts it once. */
export function researchTraces(input: Json, skip?: Json): Record<string, unknown>[] {
  const composite = Array.isArray(input.tasks) || Array.isArray(input.chain);
  return launchEntries(input).flatMap((e) => {
    if (typeof e.agent !== "string") return [];
    const model = typeof e.model === "string" ? splitLevel(e.model).base : null;
    if (e.agent === "explorer" && e !== skip && researchMarkerOf(e.task)) return [{ event: "research_rung", role: e.agent, marker: "research", kind: composite ? "entry" : "single", model }];
    return composite ? [{ event: "launch_entry", role: e.agent, kind: "entry", model }] : [];
  });
}
