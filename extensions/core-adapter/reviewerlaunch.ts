import type { LaunchedRoles, LaunchedRun } from "./actions.ts";
import { inputHash } from "./childask.ts";
import { outageCategory } from "./judgeoutage.ts";
import { cappedRung } from "./launchmodel.ts";
import { sessionContentStop, type RunEnd } from "./launchwait.ts";
import { splitLevel } from "./model-ref.mjs";
import { OCCASIONS, type Occasion } from "./occasion.ts";
import { attachRefsOf, type AttachRef } from "./prattach.ts";
import { takePressureOverride } from "./pressure.ts";
import { tracksChildProvider, type ProviderSession } from "./providersession.ts";
import { capSet } from "./reviews.ts";
import { pickReviewer, reviewerModels, sameModelLine, type ReviewerPick } from "./reviewerpick.ts";
import { ReviewerSkips, type OutageCause, type SkipFailure } from "./reviewerskip.ts";
import { cleanLine } from "./strof.ts";
import type { RoleResolution } from "./roles.ts";
import { stripBinding } from "./usage.ts";
import { itemIdOf, type ItemId } from "./verdict.ts";

const CONFIRM_TTL = 30 * 60 * 1000;
const MAX_CONFIRMATIONS = 16;
export interface ReviewerEntry { checkout?: string; entry: string }
export interface ReviewRoute {
  launch: string; items: ItemId[]; occasion: Occasion; shadow: boolean; failed?: boolean; attach?: AttachRef[]; risk?: string[];
  /** Reviewed checkout for a future resume's trace snapshot. The snapshot itself is not persisted. */
  traceCheckout?: string;
}

/** The `review` part of a route entry read back from a session file. */
export function reviewRouteOf(raw: unknown): ReviewRoute | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as { launch?: unknown; items?: unknown; occasion?: unknown; shadow?: unknown; failed?: unknown; attach?: unknown; risk?: unknown; traceCheckout?: unknown };
  if (typeof r.launch !== "string" || !r.launch || !Array.isArray(r.items) || !(OCCASIONS as readonly unknown[]).includes(r.occasion) && r.occasion !== "high-stakes") return undefined;
  const items = r.items.map(itemIdOf);
  if (items.some((i) => i === null)) return undefined;
  const attach = attachRefsOf(r.attach);
  const risk = Array.isArray(r.risk) && r.risk.length > 0 && r.risk.every((t) => typeof t === "string") ? (r.risk as string[]) : undefined;
  const traceCheckout = r.occasion !== "plan-review" && typeof r.traceCheckout === "string" && r.traceCheckout ? r.traceCheckout : undefined;
  return { launch: r.launch, items: items as ItemId[], occasion: r.occasion as Occasion, shadow: r.shadow === true, ...(r.failed === true ? { failed: true } : {}), ...(attach ? { attach } : {}), ...(risk ? { risk } : {}), ...(traceCheckout ? { traceCheckout } : {}) };
}

/** A trace-only snapshot, bound to the returned run id like the other launch facts. */
export class ReviewBuilderSnapshots {
  private readonly byCall = new Map<string, string>();
  private readonly byRun = new Map<string, string>();

  start(callId: string, builderRunId: string | undefined): void {
    if (builderRunId !== undefined) capSet(this.byCall, callId, builderRunId);
  }

  bind(callId: string, runId: string | null): void {
    const builderRunId = this.byCall.get(callId);
    this.byCall.delete(callId);
    if (runId === null) return;
    if (builderRunId === undefined) this.byRun.delete(runId);
    else capSet(this.byRun, runId, builderRunId);
  }

  end(runId: string): string | undefined {
    const builderRunId = this.byRun.get(runId);
    this.byRun.delete(runId);
    return builderRunId;
  }
}

/** Capture the model's call for confirmation before the adapter resolves and fills in launch fields. */
export function reviewerConfirmationInput(input: Record<string, unknown>): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
  stripBinding(copy);
  takePressureOverride(copy);
  for (const key of ["options", "args"]) {
    const box = copy[key];
    if (box && typeof box === "object" && !Array.isArray(box) && Object.keys(box).length === 0) delete copy[key];
  }
  return copy;
}

interface OffList { key: string; model: string; list: string[] }
interface Confirmation { batch: number; at: number }
export interface ReviewerAdmission { off: OffList; batch: number; allowed: Confirmation }
export interface ReviewerPlan { picked: ReviewerPick; checkout: string; offList?: OffList }
interface ReviewEnd { launch?: ReviewerEntry; hasVerdict: boolean; checkout?: string }

function failureCause(record: ProviderSession): OutageCause | "safety" | null {
  if (sessionContentStop(record)) return "safety";
  if (!record.error) return null;
  const cause = outageCategory(record.error);
  return cause === "limit" || cause === "login" ? cause : null;
}

export class ReviewerLaunches {
  readonly skips = new ReviewerSkips();
  private readonly confirmations = new Map<string, Confirmation>();
  private readonly resumes = new Map<string, ReviewerEntry>();

  plan(mapped: RoleResolution, checkout: string, foreman: string | null, builder: string | null, asked: unknown, input: Record<string, unknown>, single: boolean, getAvailable: () => readonly { provider: string; id: string }[], confirmationInput = input): ReviewerPlan | null {
    const list = reviewerModels(mapped.roles.reviewer?.model);
    if (!list.length) return null;
    const model = typeof asked === "string" ? asked.trim() : "";
    const base = splitLevel(model).base;
    const qualified = /^[^/\s]+\/\S+$/.test(base);
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    const same = sameModelLine(model, foreman) || sameModelLine(model, builder);
    if (single && qualified && reason && reason !== "second-opinion" && !same) {
      const picked: ReviewerPick = { model, reason: "named", skipped: [], notes: [] };
      return { picked, checkout, ...(list.some((m) => splitLevel(m).base === base) ? {} : { offList: { key: inputHash([checkout, confirmationInput]), model: base, list } }) };
    }
    const picked = pickReviewer(list, foreman, builder, this.skips.reviewerState(checkout, getAvailable));
    if (!picked) return null;
    if (model) {
      const why = single && qualified && reason && reason !== "second-opinion" && same ? "It is on the same model line as the foreman or last completed builder."
        : single ? "To name a reviewer, give provider/id and a reason other than second-opinion." : "";
      picked.notes.unshift(`pi-foreman: reviewer model ${model} was replaced by the reviewer list pick ${picked.model}.`, ...(why ? [`pi-foreman: ${why}`] : []));
    }
    return { picked, checkout };
  }

  private refuse(off: OffList, batch: number, now: number): string {
    if (!this.confirmations.has(off.key)) {
      this.confirmations.set(off.key, { batch, at: now });
      if (this.confirmations.size > MAX_CONFIRMATIONS) this.confirmations.delete(this.confirmations.keys().next().value!);
    }
    return `pi-foreman: launch refused [reviewer_off_list]: ${off.model} is not in the current reviewer list (${off.list.join(", ")}). Repeat the same call in a later step within 30 minutes to use it once.`;
  }

  check(plan: ReviewerPlan | null, batch: number, now = Date.now()): ReviewerAdmission | string | undefined {
    const off = plan?.offList;
    if (!off) return;
    for (const [key, seen] of this.confirmations) if (now - seen.at >= CONFIRM_TTL) this.confirmations.delete(key);
    const seen = this.confirmations.get(off.key);
    return seen && seen.batch < batch ? { off, batch, allowed: seen } : this.refuse(off, batch, now);
  }

  /** Recheck at admission: identical calls in a parallel batch can only spend the confirmation once. */
  consume({ off, allowed, batch }: ReviewerAdmission, now = Date.now()): string | undefined {
    const seen = this.confirmations.get(off.key);
    if (seen === allowed && now - seen.at < CONFIRM_TTL) {
      this.confirmations.delete(off.key);
      return;
    }
    if (seen && now - seen.at >= CONFIRM_TTL) this.confirmations.delete(off.key);
    return this.refuse(off, batch, now);
  }

  resume(runId: string, original: ReviewerEntry | undefined, model: string | null, checkout: string | undefined): void {
    const entry = original ?? (model ? { entry: model, checkout } : undefined);
    if (entry) capSet(this.resumes, runId, entry);
  }

  finish(end: RunEnd, sessions: readonly ProviderSession[], roles: LaunchedRoles, child: LaunchedRun | undefined, review?: ReviewEnd): string | undefined {
    const workflowEntries = roles.workflowEntries;
    delete roles.workflowEntries;
    const failures: SkipFailure[] = [];
    const successes: [provider: string | null, entry: string | null][] = [];
    let notice: string | undefined;
    let verdictCheckout: string | undefined;
    if (review) {
      const launch = this.resumes.get(end.runId) ?? review.launch;
      this.resumes.delete(end.runId);
      const record = sessions.find((r) => r.role === "reviewer");
      const checkout = launch?.checkout ?? review.checkout;
      if (review.hasVerdict) verdictCheckout = checkout;
      if (end.status === "completed" || (end.status === "failed" && record?.completed && !record.error && !record.contentStop && !record.aborted)) {
        successes.push([record?.provider ?? null, launch?.entry ?? null]);
      }
      if (launch && end.status === "failed" && record && !record.completed && !record.aborted && !review.hasVerdict) {
        const cause = failureCause(record);
        if (cause === "safety") {
          const name = `${record.provider}/${record.model}`;
          if (checkout) {
            failures.push({ entry: launch.entry, cause, checkout, model: name });
            notice = `pi-foreman: ${cleanLine(record.provider, 64)}/${cleanLine(record.model, 160)} refused this review for safety. A fresh review of this checkout skips that model and the failed entry when another allowed choice exists.`;
          }
        } else if (cause) {
          failures.push({ entry: launch.entry, cause, provider: record.provider });
          notice = `pi-foreman: reviewer provider ${cleanLine(record.provider, 64)} failed (${cause === "login" ? "login" : "usage limit"}). A fresh review skips that provider's exact entries and the failed entry when another allowed choice exists.`;
        }
      }
    }
    if (end.status === "failed" || end.status === "completed") for (const record of sessions) {
      if (!tracksChildProvider(record.role) || !roles.includes(record.role) || record.aborted) continue;
      const step = record.workflowKey ? workflowEntries?.get(record.workflowKey) : undefined;
      const written = step?.role === record.role ? step.entry : child?.role === record.role ? child.pick?.written ?? child.model : undefined;
      const entry = written ?? `${record.provider}/${record.model}`;
      if (record.completed) successes.push([record.provider, entry]);
      else if (end.status === "failed") {
        const cause = failureCause(record);
        if (cause === "login" || cause === "limit") failures.push({ entry, cause, provider: record.provider });
      }
    }
    if ((roles.length > 1 || failures.length) && !this.skips.noteRun(end.runId, failures)) return;
    if (verdictCheckout) this.skips.verdict(verdictCheckout);
    const outages = failures.filter((f) => f.cause !== "safety");
    const failedProviders = new Set(outages.map((f) => f.provider));
    const failedEntries = new Set(outages.map((f) => splitLevel(f.entry).base));
    for (const [provider, entry] of successes) {
      this.skips.completed(provider && !failedProviders.has(provider) ? provider : null, entry && !failedEntries.has(splitLevel(entry).base) ? entry : null);
    }
    return notice;
  }
}

export function reviewerResolution(mapped: RoleResolution, plan: ReviewerPlan | null, maxThinking: unknown, childMaxThinking: unknown): RoleResolution {
  const model = plan ? cappedRung(plan.picked.model, maxThinking, childMaxThinking) : null;
  return { ...mapped, roles: { ...mapped.roles, reviewer: { ...mapped.roles.reviewer, model, thinking: (model && splitLevel(model).level) ?? mapped.roles.reviewer?.thinking } } };
}

export function reviewerPickTrace({ model, skipped, reason }: ReviewerPick): Record<string, unknown> {
  return { event: "reviewer_pick", role: "reviewer", model: splitLevel(model).base, skipped: skipped.map((id) => id.replaceAll("/", "|")).join(","), reason };
}