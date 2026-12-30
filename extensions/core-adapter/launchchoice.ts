// The launch hook supplies the facts; modellist.ts makes the model decision for every managed entry.
import type { Json } from "./config.ts";
import { launchEntries, type Climb, type Handoff, type LadderState } from "./ladder.ts";
import { cappedRung, mappedLaunchModel, type Tier } from "./launchmodel.ts";
import { checkPick, currentModelList, isStrongModel, listOf, outdatedModelList, writtenModel, type ModelFloor, type ModelPick, type ModelRefusal, type OutageOf, type Rank } from "./modellist.ts";
import { tracksChildProvider } from "./providersession.ts";
import { researchMarkerOf } from "./research.ts";
import { unmappedRole, type RoleResolution } from "./roles.ts";
import { planSizing, type EntryPlan, type takeSizing } from "./sizing.ts";
import { cleanLine } from "./strof.ts";

interface LaunchFacts {
  resolution: RoleResolution;
  ranks: Map<string, Rank[]>;
  foreman: string | null;
  tier: Tier;
  reviewFailed: boolean;
  recordedRisks: readonly string[];
  sizing: ReturnType<typeof takeSizing>;
  ladder: LadderState;
  claimCheck?: { entry: Json; handoffs: readonly Handoff[] };
  maxThinking: unknown;
  childMaxThinking: unknown;
  cwd: string;
  outageOf?: OutageOf;
}

interface LaunchChoices {
  picks: Map<Json, ModelPick>;
  plans: EntryPlan[];
  climbs: Climb[];
  notices: string[];
}

function outageNotice(role: string, pick: ModelPick): string | undefined {
  const outages = pick.outages;
  if (!outages?.length) return;
  const prefix = `pi-foreman: ${cleanLine(role, 64)}`;
  const describe = ({ entry, cause }: typeof outages[number]) => `${cleanLine(entry, 160)} (${cause === "limit" ? "usage limit" : "login"})`;
  if (pick.picked === "foreman") return `${prefix} picked ${cleanLine(pick.written, 160)} despite a provider note (${outages[0].cause === "limit" ? "usage limit" : "login"}).`;
  if (outages[0].entry === pick.written) return `${prefix} retrying ${describe(outages[0])}; all eligible entries have provider notes.`;
  return cleanLine(`${prefix} skipped ${outages.map(describe).join(", ")}.`, 1024);
}

export function chooseLaunchModels(input: Json, facts: LaunchFacts): LaunchChoices | { code: ModelRefusal | "sizing_invalid"; text: string } {
  const sizing = planSizing(input, facts.sizing, facts.recordedRisks, facts.cwd);
  if ("block" in sizing) return { code: "sizing_invalid", text: sizing.block };
  const picks = new Map<Json, ModelPick>();
  const climbs: Climb[] = [];
  const notices: string[] = [];
  const topModel = input.model;
  const topReason = input.reason;
  const models: [Json, string][] = [];
  const noticedHandoffs = new Set<string>();
  for (const p of sizing.plans) {
    const { entry, role } = p;
    if (role === "reviewer") {
      const model = mappedLaunchModel(role, facts.resolution.roles, facts.maxThinking, facts.childMaxThinking);
      if (model) models.push([entry, model]);
      continue;
    }
    const r = facts.resolution.roles[role];
    const list = listOf(r);
    const claim = facts.claimCheck?.entry === entry ? facts.claimCheck : undefined;
    const retry = claim ? claim.handoffs[0] : facts.ladder.eligible.get(role);
    const handoff = claim ? undefined : retry;
    const floor: ModelFloor | undefined = p.probe.length ? "risk" : retry ? "handoff" : role === "builder"
      ? facts.reviewFailed ? "review_fail" : facts.tier === "heavy" ? "heavy" : undefined
      : role === "explorer" && !claim && researchMarkerOf(entry.task) ? "research" : undefined;
    if (floor && r?.modelListOutdated === true && list.length > 0) {
      return { code: "model_list_outdated", text: outdatedModelList(role, r, list, facts.resolution.provider ?? "<provider>", "launch") };
    }
    const pick = checkPick(list, entry.model ?? topModel, floor, entry.reason ?? topReason, facts.ranks, facts.foreman, tracksChildProvider(role) ? facts.outageOf : undefined);
    if (!pick) return { code: "model_off_list", text: unmappedRole(role, facts.resolution.provider) };
    if ("code" in pick) return { code: pick.code, text: `pi-foreman: launch refused [${pick.code}]: ${pick.why} ${currentModelList(role, list)}` };
    picks.set(entry, pick);
    const note = outageNotice(role, pick);
    if (note) notices.push(note);
    const model = cappedRung(pick.written, facts.maxThinking, facts.childMaxThinking);
    models.push([entry, model]);
    const everyday = writtenModel(list[0]);
    const baseStrong = pick.picked === "foreman" ? pick.strong && pick.written !== everyday : facts.tier === "heavy" || (facts.reviewFailed && list.length > 1);
    if (role === "builder" && baseStrong) p.base = "strong";
    const from = facts.ladder.live.get(role) ?? everyday;
    const wasStrong = isStrongModel(list, from, facts.ranks);
    const reason = floor === "risk" ? "sizing" : floor === "handoff" ? retry?.cause : floor === "research" ? undefined : floor;
    const step = pick.strong && (!wasStrong || facts.ladder.live.has(role)) ? reason : undefined;
    if (step || retry) climbs.push({ entry, role, from, to: pick.written, reason: step || undefined, top: wasStrong, handoff, claimHandoffs: claim?.handoffs });
    if (handoff?.strong && !noticedHandoffs.has(role)) {
      noticedHandoffs.add(role);
      notices.push(`pi-foreman: no stronger entry exists for ${cleanLine(role, 64)}; the earlier run was already strong.`);
    }
    if (p.omitted.length) notices.push(`pi-foreman: ${cleanLine(role, 64)} launch omitted recorded floor risks: ${p.omitted.join(", ")}.`);
  }
  delete input.reason;
  if (Array.isArray(input.tasks) || Array.isArray(input.chain)) delete input.model;
  for (const e of launchEntries(input)) delete e.reason;
  for (const [e, model] of models) e.model = model;
  return { picks, plans: sizing.plans, climbs, notices };
}
