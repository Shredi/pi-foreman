import { inputHash } from "./childask.ts";
import { outageCategory } from "./judgeoutage.ts";
import { cappedRung } from "./launchmodel.ts";
import { POLICY_BLOCK_RE, type RunEnd } from "./launchwait.ts";
import { splitLevel } from "./model-ref.mjs";
import type { ProviderSession } from "./providersession.ts";
import { pickReviewer, reviewerModels, sameModelLine, type ReviewerPick } from "./reviewerpick.ts";
import { entryState, ReviewerSkips } from "./reviewerskip.ts";
import type { RoleResolution } from "./roles.ts";

const CONFIRM_TTL = 30 * 60 * 1000;
const MAX_CONFIRMATIONS = 16;
export interface ReviewerEntry { checkout: string; entry: string }
interface OffList { key: string; model: string; list: string[] }
interface Confirmation { batch: number; at: number }
export interface ReviewerAdmission { off: OffList; batch: number; allowed: Confirmation }
export interface ReviewerPlan { picked: ReviewerPick; checkout: string; offList?: OffList }

export class ReviewerLaunches {
  readonly skips = new ReviewerSkips();
  private readonly confirmations = new Map<string, Confirmation>();

  plan(mapped: RoleResolution, checkout: string, foreman: string | null, builder: string | null, asked: unknown, raw: Record<string, unknown>, single: boolean, getAvailable: () => readonly { provider: string; id: string }[]): ReviewerPlan | null {
    const list = reviewerModels(mapped.roles.reviewer?.model);
    if (!list.length) return null;
    const model = typeof asked === "string" ? asked.trim() : "";
    const base = splitLevel(model).base;
    const qualified = /^[^/\s]+\/\S+$/.test(base);
    const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
    const same = sameModelLine(model, foreman) || sameModelLine(model, builder);
    if (single && qualified && reason && reason !== "second-opinion" && !same) {
      const picked: ReviewerPick = { model, reason: "named", skipped: [], notes: [] };
      return { picked, checkout, ...(list.some((m) => splitLevel(m).base === base) ? {} : { offList: { key: inputHash([checkout, raw]), model: base, list } }) };
    }
    const notes = this.skips.forCheckout(checkout);
    const available = new Set<string>();
    if (notes.length) try { for (const m of getAvailable()) available.add(`${m.provider}/${m.id}`); } catch { available.clear(); }
    const picked = pickReviewer(list, foreman, builder, notes.length ? (entry) => entryState(entry, available, notes) : undefined);
    if (!picked) return null;
    if (model) {
      const why = single && qualified && reason && reason !== "second-opinion" && same ? "It is on the same model line as the foreman or last completed builder."
        : single && base !== "strong" && base !== "default" ? "To name a reviewer, give provider/id and a reason other than second-opinion." : "";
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

  finish(end: RunEnd, launch: ReviewerEntry | undefined, sessions: readonly ProviderSession[], hasVerdict: boolean, resumedCheckout: string | undefined): string | undefined {
    const record = sessions.find((r) => r.role === "reviewer");
    if (end.status === "completed") this.skips.completed(record?.provider ?? null, launch?.entry ?? null);
    // A resumed high-stakes run after reload knows its checkout but has no in-memory pick.
    const checkout = launch?.checkout ?? resumedCheckout;
    if (hasVerdict && checkout) this.skips.verdict(checkout);
    if (!launch || end.status !== "failed" || !record?.error || record.aborted || hasVerdict) return;
    const name = `${record.provider}/${record.model}`;
    if (POLICY_BLOCK_RE.test(record.error)) {
      if (this.skips.note(end.runId, launch.entry, { cause: "safety", checkout: launch.checkout, model: name })) return `pi-foreman: ${name} refused this review for safety. A fresh review of this checkout skips that model and the failed entry when another allowed choice exists.`;
    } else {
      const cause = outageCategory(record.error);
      if ((cause === "login" || cause === "limit") && this.skips.note(end.runId, launch.entry, { cause, provider: record.provider })) return `pi-foreman: reviewer provider ${record.provider} failed (${cause === "login" ? "login" : "usage limit"}). A fresh review skips that provider's exact entries and the failed entry when another allowed choice exists.`;
    }
    return;
  }
}

export function reviewerResolution(mapped: RoleResolution, plan: ReviewerPlan | null, maxThinking: unknown, childMaxThinking: unknown): RoleResolution {
  const model = plan ? cappedRung(plan.picked.model, maxThinking, childMaxThinking) : null;
  return { ...mapped, roles: { ...mapped.roles, reviewer: { ...mapped.roles.reviewer, model, thinking: (model && splitLevel(model).level) ?? mapped.roles.reviewer?.thinking } } };
}

export function reviewerPickTrace({ model, skipped, reason }: ReviewerPick): Record<string, unknown> {
  return { event: "reviewer_pick", role: "reviewer", model: splitLevel(model).base, skipped: skipped.map((id) => id.replaceAll("/", "|")).join(","), reason };
}