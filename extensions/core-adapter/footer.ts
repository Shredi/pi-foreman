// Usage footer (item 11): one status line per Pi process from in-memory totals, refreshed after
// each assistant message_end. Cost is Pi's `usage.cost` (list price from Pi's model registry).
import { tableRate } from "./cost.ts";
import type { PriceTable } from "./cost.ts";
import { symbolSet } from "./symbols.ts";
import { isCostLine } from "./usage.ts";
import { renderFooter } from "./footerview.ts";
import type { CacheBarView, FooterTheme, FooterView } from "./footerview.ts";
import { cacheBar, formatLeft, formatTotal, shareAhead, warmShares, warmSpan, type CacheTier } from "./cachebar.ts";
import type { CachePolicy } from "./cachepolicy.ts";
import { warmDelayMs } from "./selfwarm.ts";
import { coldAt } from "./warmcompact.ts";
import { realTimers, type Timers } from "./prwatch.ts";
import { strOf } from "./strof.ts";
type Json = Record<string, unknown>;
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export const FOOTER_KEY = "foreman-usage";

export interface FooterTotals {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  cost: number;
  costCacheRead: number;
  costCold: number;
  /** Some tokens had neither Pi cost nor a registry price (shown as n/a). */
  unpriced: boolean;
}

export interface PriceRegistry {
  find(provider: string, modelId: string): { cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } } | undefined;
}

/** Registry rates (USD per million tokens) of a message's model; the claude-bridge provider is priced at anthropic rates. */
export function lookupRate(registry: PriceRegistry | undefined, provider: unknown, model: unknown): { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined {
  try {
    return registry?.find(provider === "claude-bridge" ? "anthropic" : strOf(provider), strOf(model))?.cost;
  } catch {
    return undefined;
  }
}

export const zeroTotals = (): FooterTotals => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0, costCacheRead: 0, costCold: 0, unpriced: false });

/** Add one assistant message's usage to the totals. */
export function addMessage(t: FooterTotals, message: unknown, registry?: PriceRegistry, table?: PriceTable | null): void {
  const m = (message && typeof message === "object" ? message : {}) as Json;
  if (m.kind === "keepalive" || !isCostLine(m)) return; // keep-alive refreshes are summed by /foreman cost, not per turn; a tool-usage line is no model call
  const u = (m.usage && typeof m.usage === "object" ? m.usage : {}) as Json;
  const c = (u.cost && typeof u.cost === "object" ? u.cost : {}) as Json;
  t.input += num(u.input);
  t.cacheRead += num(u.cacheRead);
  t.cacheWrite += num(u.cacheWrite);
  t.output += num(u.output);
  if (num(c.total) === 0 && num(u.input) + num(u.output) + num(u.cacheRead) + num(u.cacheWrite) !== 0) {
    // claude-bridge (and any provider that reports no cost): list price from the registry, anthropic rates for the bridge.
    const reg = lookupRate(registry, m.provider, m.model);
    const rate = reg && (num(reg.input) !== 0 || num(reg.output) !== 0) ? reg : tableRate(table, m.model, num(u.input) + num(u.cacheRead) + num(u.cacheWrite)) ?? reg; // registry first, else config/prices.json (cost.ts)
    if (!rate || (num(rate.input) === 0 && num(rate.output) === 0)) {
      t.unpriced = true;
      return;
    }
    const mtok = (n: unknown, r: unknown): number => (num(n) * num(r)) / 1e6;
    const warm = mtok(u.cacheRead, rate.cacheRead);
    const cold = mtok(u.input, rate.input) + mtok(u.cacheWrite, rate.cacheWrite);
    t.cost += warm + cold + mtok(u.output, rate.output);
    t.costCacheRead += warm;
    t.costCold += cold;
    return;
  }
  t.cost += num(c.total);
  t.costCacheRead += num(c.cacheRead);
  t.costCold += num(c.input) + num(c.cacheWrite);
}

/** 999, 12.3k, 1.2M. */
export function abbrev(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${(n / 1e3).toFixed(1)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}

const usd = (v: number): string => `$${v.toFixed(2)}`;
/** `n/a` when nothing is priced, `$x + n/a` when only part is. */
const money = (v: number, unpriced: boolean): string => (!unpriced ? usd(v) : v !== 0 ? `${usd(v)} + n/a` : "n/a");

/** `↑in ↓out tok · $total list (warm $x / cold $y)`, plus the summed estimate when the runs cost something. */
export function footerText(t: FooterTotals, runsCost: number | null = null): string {
  const up = t.input + t.cacheRead + t.cacheWrite;
  const base = `↑${abbrev(up)} ↓${abbrev(t.output)} tok · ${money(t.cost, t.unpriced)} list (warm ${money(t.costCacheRead, t.unpriced)} / cold ${money(t.costCold, t.unpriced)})`;
  // The summed estimate: the foreman's cost plus every run's priced cost (lane 3b).
  const all = runsCost !== null && runsCost > 0 ? `${base} · all ${usd(t.cost + runsCost)} est (runs ${usd(runsCost)})` : base;
  return all;
}

export const CACHE_STATUS_KEY = "foreman-cache";

/** The keep-alive glyph while the idle window runs (undefined clears it); tui/rpc only, never throws. */
export function cacheStatus(ctx: Pick<FooterCtx, "mode" | "ui">, active: boolean, glyph: string): void {
  try {
    if (ctx.mode !== "tui" && ctx.mode !== "rpc") return;
    ctx.ui.setStatus(CACHE_STATUS_KEY, active ? glyph : undefined);
  } catch {
    // the footer is cosmetic
  }
}

/** Raw state behind the cache bar, read by the adapter when the footer renders (no side effects, no requests). */
export interface CacheSource {
  /** Warm policy of the current model (resolveWarmPolicy); null = none. */
  policy: CachePolicy | null;
  now: number;
  lastTouch: number | null;
  /** After compaction, the last touch of the system and tools prefix, for this display only. */
  prefixTouch?: number | null;
  /** Self-warm projection (selfwarm.ts snapshot): stretch start, next warm and end of the TTL of the last allowed warm (ms), warms left and the budget tier that holds. */
  stretchStartAt: number | null;
  nextWarmAt: number | null;
  spanEndAt: number | null;
  warmsLeft: number;
  /** Warms a fresh idle stretch would allow in the active tier (selfwarm.ts snapshot); absent = 0. */
  warmsFresh?: number;
  /** How warming ended in the current idle stretch (selfwarm.ts snapshot); absent or null = neither a miss nor an error. */
  endedBy?: "miss" | "error" | null;
  tier: CacheTier | null;
  /** A turn runs: the bar shows the warms a fresh idle stretch would allow. */
  running: boolean;
  /** The running turn waits on the owner (an open question or a blocked dialog): the bar shows the real warm state like an idle one. */
  waiting?: boolean;
  downshifted: boolean;
  /** Id of the configured idle rung; null = none. */
  idleRung: string | null;
  /** `footer.cacheBar`. */
  enabled: boolean;
  /** `ui.symbols` set name. */
  symbols: string;
}

/** Budget-tier glyphs of the footer; the ascii set spells them out. Kept here, not in the shared symbol table. */
export function tierGlyphs(set: string): { half: string; quarter: string } {
  return set === "ascii" ? { half: "1/2", quarter: "1/4" } : { half: "½", quarter: "¼" };
}

/** The vertical mark of the footer bar where the next warm fires; the ascii set draws it as `|`. Kept here with the tier glyphs, not in the shared symbol table. */
export const markGlyph = (set: string): string => (set === "ascii" ? "|" : "│");

/** The dashed cut in front of the marks when more warms come than fit; the ascii set draws it as `:`. Kept with the mark glyph. */
export const cutGlyph = (set: string): string => (set === "ascii" ? ":" : "┆");

/** The bar of a source, or null when it is hidden (no entry, unknown TTL, switched off). */
export function cacheViewOf(src: CacheSource | null): CacheBarView | null {
  const p = src?.policy;
  if (!src || !src.enabled || !p || p.ttlSeconds === null) return null;
  if (p.skip === "no_entry" || p.skip === "ttl_unknown") return null;
  const allowed = !p.skip || (p.skip === "ttl_long" && p.keepaliveOwned);
  const busy = src.running && !src.waiting;
  const warming = allowed && !busy;
  const tick = warmDelayMs(p.ttlSeconds);
  const prefixTouch = src.lastTouch === null ? src.prefixTouch ?? null : null;
  const nextAt = warming && prefixTouch === null ? src.nextWarmAt : null;
  const bar = cacheBar({ now: src.now, lastTouch: src.lastTouch ?? prefixTouch, ttlSeconds: p.ttlSeconds, stretchStartAt: src.stretchStartAt, spanEndAt: src.spanEndAt, warmsLeft: src.warmsLeft, tier: src.tier, nextWarmAt: nextAt });
  const set = symbolSet(src.symbols);
  const glyphs = { keepalive: set.keepalive, cold: set.cold, downshift: set.downshift, mark: markGlyph(src.symbols), cut: cutGlyph(src.symbols), ...tierGlyphs(src.symbols) };
  const step = !src.downshifted ? src.idleRung : null;
  const now = src.now;
  // The prefix still counts down, but no warm can use it alone. Leave any miss/error in the diagnostic state.
  if (prefixTouch !== null) {
    const left = bar.leftMs ?? 0;
    return { share: bar.lifeShare, colorShare: bar.lifeShare, left: formatLeft(left), cold: left <= 0, marks: [], warms: { count: 0, tier: null }, step, glyphs };
  }
  // a running turn with a fresh stretch's warms: the bar is full, the span starts now and runs to cold one lifetime later plus those warms
  if (busy && allowed && tick !== null && src.lastTouch !== null && (src.warmsFresh ?? 0) > 0) {
    const n = src.warmsFresh ?? 0;
    const span = { start: now, end: coldAt(now, p.ttlSeconds) + n * tick };
    return { share: shareAhead(now, span.start, span.end), colorShare: 1, left: formatTotal(span.end - now), cold: false, marks: warmShares(now + tick, tick, n, span), warms: { count: n, tier: src.tier }, step, glyphs };
  }
  // a warm is coming: the budget allows one more, the cache is not cold yet, no turn runs and the stretch did not end
  const ended = !busy && allowed && src.endedBy ? (src.endedBy === "miss" ? ("miss" as const) : ("err" as const)) : null;
  const coming = !busy && !ended && bar.warmsLeft > 0 && bar.leftMs !== null && bar.leftMs > 0;
  const cold = !busy && (bar.leftMs === null || bar.leftMs <= 0);
  const warms = {
    ...(busy ? { count: allowed ? (src.warmsFresh ?? 0) : 0, tier: src.tier } : coming ? { count: bar.warmsLeft, tier: bar.tier } : { count: 0, tier: src.tier }),
    // the idle stretch a miss or an error ended shows it instead of the `♨` (a running turn opens a new stretch at its end)
    ...(ended ? { ended } : {}),
  };
  // idle, budget warms allowed and not ended: the span runs from the stretch start to cold after the last allowed warm, so it keeps its scale after the last warm
  if (warming && !ended && tick !== null && bar.coldAt !== null && !cold && src.lastTouch !== null) {
    const span = warmSpan(src.lastTouch, src.stretchStartAt, bar.coldAt, bar.warmsLeft, tick);
    return {
      share: shareAhead(now, span.start, span.end),
      colorShare: coming ? 1 : bar.lifeShare,
      // the estimated total while a warm comes, else the plain countdown to cold
      left: coming ? formatTotal(span.end - now) : formatLeft(bar.leftMs ?? 0),
      cold,
      marks: coming && nextAt !== null ? warmShares(nextAt, tick, bar.warmsLeft, span) : [],
      warms,
      step,
      glyphs,
    };
  }
  // the lifetime bar: keep-alive off, ttl_long without owned keep-alive, a miss or an error, cold, a running turn without fresh warms
  return {
    share: bar.lifeShare,
    colorShare: coming ? 1 : bar.lifeShare,
    left: bar.leftMs === null ? null : coming ? formatTotal(bar.leftMs + bar.warmsLeft * (tick ?? 0)) : formatLeft(bar.leftMs),
    cold,
    marks: coming && bar.markShare !== null ? [bar.markShare] : [],
    warms,
    step,
    glyphs,
  };
}

/** The countdown runs: a known time left that has not reached cold. */
const counting = (c: CacheBarView | null): boolean => c !== null && !c.cold && c.left !== null;

export interface FooterCtx {
  mode?: string;
  modelRegistry?: PriceRegistry;
  model?: { id: string; provider?: string; reasoning?: boolean; contextWindow?: number };
  getContextUsage?(): { percent: number | null; contextWindow: number } | undefined;
  ui: { setStatus(key: string, text: string | undefined): void };
}

/** The parts of Pi's footer data (git branch, extension statuses) the foreman footer reads. */
export interface FooterData {
  getGitBranch(): string | null;
  getExtensionStatuses(): ReadonlyMap<string, string>;
}

/** `footer.style`: "pi" keeps Pi's footer and the one-line status; any other value is the foreman footer. */
export const footerStyleOf = (value: unknown): "foreman" | "pi" => (value === "pi" ? "pi" : "foreman");

interface FooterMount {
  tui: { requestRender(): void };
  theme: FooterTheme;
  data: FooterData;
  thinking: () => string;
  ctx: FooterCtx;
  cacheSource?: (model: FooterCtx["model"]) => CacheSource | null;
}

/** Per-session totals; `update` never throws and does nothing unless enabled in a tui/rpc session. */
export class UsageFooter {
  private totals = new Map<string, FooterTotals>();
  private mounts = new Map<string, FooterMount>();
  private texts = new Map<string, string>();
  private readonly prices: PriceTable | null;
  private readonly pointOf: (model: FooterCtx["model"]) => number | null;
  private readonly timers: Timers;
  /** One 1-second re-armed timer per mounted session while the cache bar counts down. */
  private ticks = new Map<string, unknown>();

  /** `pointOf`: the compaction point Pi uses for a model (compaction-point.mjs runtimePoint), null when unknown. */
  constructor(prices: PriceTable | null = null, pointOf: (model: FooterCtx["model"]) => number | null = () => null, timers: Timers = realTimers) {
    this.prices = prices;
    this.pointOf = pointOf;
    this.timers = timers;
  }

  update(sessionId: string, ctx: FooterCtx, message: unknown, opts: { enabled: unknown; isChild: boolean; runsCost?: number }): void {
    try {
      const t = this.totals.get(sessionId) ?? zeroTotals();
      this.totals.set(sessionId, t);
      addMessage(t, message, ctx.modelRegistry, this.prices);
      const mount = this.mounts.get(sessionId);
      if (mount) mount.ctx = ctx;
      if (opts.enabled !== true || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return;
      const text = footerText(t, opts.isChild ? null : opts.runsCost ?? null);
      if (!mount) {
        ctx.ui.setStatus(FOOTER_KEY, text);
        return;
      }
      this.texts.set(sessionId, text);
      mount.tui.requestRender();
      this.armTick(sessionId, mount);
    } catch {
      // the footer is cosmetic
    }
  }

  /** The footer's own numbers (in = input + cache read + cache write, out = output) and list-price cost; null before any message. */
  totalsOf(sessionId: string): { tokensIn: number; tokensOut: number; cost: number } | null {
    const t = this.totals.get(sessionId);
    return t ? { tokensIn: t.input + t.cacheRead + t.cacheWrite, tokensOut: t.output, cost: t.cost } : null;
  }

  /** Cache-read share of the session's prompt tokens (in = input + cache read + cache write); null before any prompt. */
  cacheHitOf(sessionId: string): number | null {
    const t = this.totals.get(sessionId);
    const prompt = t ? t.input + t.cacheRead + t.cacheWrite : 0;
    return t && prompt > 0 ? (t.cacheRead / prompt) * 100 : null;
  }

  /** The foreman footer of a tui session (footer.style "foreman"): Pi renders this component and it reads the live data each frame. */
  mount(sessionId: string, ctx: FooterCtx, tui: { requestRender(): void }, theme: FooterTheme, data: FooterData, thinking: () => string, cacheSource?: FooterMount["cacheSource"]): { render(width: number): string[]; invalidate(): void; dispose(): void } {
    const entry: FooterMount = { tui, theme, data, thinking, ctx, cacheSource };
    this.mounts.set(sessionId, entry);
    this.armTick(sessionId, entry);
    return {
      render: (width) => {
        try {
          const view = this.viewOf(sessionId, entry);
          this.armTick(sessionId, entry);
          return renderFooter(view, width, theme);
        } catch {
          return [this.texts.get(sessionId) ?? ""]; // the plain status segment
        }
      },
      invalidate: () => undefined,
      dispose: () => {
        if (this.mounts.get(sessionId) === entry) {
          this.mounts.delete(sessionId);
          this.stopTick(sessionId);
        }
      },
    };
  }

  private cacheOf(m: FooterMount): CacheBarView | null {
    try {
      return cacheViewOf(m.cacheSource?.(m.ctx.model) ?? null);
    } catch {
      return null; // the bar is cosmetic
    }
  }

  /** Re-render once a second while the bar counts down; only `requestRender`, no requests and no model turns. */
  private armTick(sessionId: string, m: FooterMount): void {
    if (this.ticks.has(sessionId) || this.mounts.get(sessionId) !== m || !counting(this.cacheOf(m))) return;
    this.ticks.set(sessionId, this.timers.set(() => {
      this.ticks.delete(sessionId);
      if (this.mounts.get(sessionId) !== m) return;
      try {
        m.tui.requestRender();
      } catch {
        // cosmetic
      }
      this.armTick(sessionId, m);
    }, 1000));
  }

  private stopTick(sessionId: string): void {
    if (!this.ticks.has(sessionId)) return;
    this.timers.clear(this.ticks.get(sessionId));
    this.ticks.delete(sessionId);
  }

  private viewOf(sessionId: string, m: FooterMount): FooterView {
    const model = m.ctx.model;
    const usage = m.ctx.getContextUsage?.();
    const statuses = m.data.getExtensionStatuses();
    return {
      model: model?.id ?? null,
      thinking: model?.reasoning ? m.thinking() : null,
      branch: m.data.getGitBranch(),
      contextPercent: usage?.percent ?? null,
      contextWindow: usage?.contextWindow ?? model?.contextWindow ?? 0,
      contextPoint: this.pointOf(model),
      cacheHit: this.cacheHitOf(sessionId),
      cache: this.cacheOf(m) ?? undefined,
      usage: this.texts.get(sessionId) ?? null,
      statuses: [...statuses].filter(([key]) => key !== FOOTER_KEY && key !== CACHE_STATUS_KEY).sort(([a], [b]) => a.localeCompare(b)).map(([, text]) => text),
    };
  }

  drop(sessionId: string): void {
    this.totals.delete(sessionId);
    this.texts.delete(sessionId);
    this.mounts.delete(sessionId);
    this.stopTick(sessionId);
  }
}
