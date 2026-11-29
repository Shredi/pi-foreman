// Clock-time and repeat logic of `foreman_wait` timers (plan wait-schedules). Pure: no clock, no file, no Pi import; time zones come
// from `Intl` only (official Node builds ship full ICU on Linux, macOS and Windows), so there is no dependency. Every function takes
// the instant or the zone it works on, so tests pin explicit zones and fixed epochs whatever the runner's zone is.
//
// A schedule is a rule (daily at HH:MM on some weekdays, or every N minutes/hours on a grid anchored at the first firing), a zone and an
// optional end. A local time that does not exist (the hour skipped when summer time starts) fires at the first valid minute after it; a
// local time that exists twice (summer time ends) fires at the earlier instant.
const PREFIX = "foreman_wait: ";
const MIN_MS = 60_000;
const DAY_MS = 86_400_000;
/** `foreman_wait` refuses an `at` this far in the past (a clock a few seconds behind is not a mistake). */
export const PAST_TOLERANCE_MS = 60_000;
export const MIN_INTERVAL_MS = 10 * MIN_MS;
export const MAX_INTERVAL_MS = 7 * DAY_MS;
/** A due time or `until` further ahead than this is refused: 10 years (3650 days). Timers have no 24 h cap; the bound only keeps the instant a valid date. */
export const MAX_AHEAD_MS = 3650 * DAY_MS;
export const MAX_AHEAD_TEXT = "10 years (3650 days)";
/** True when `ms` is an instant a Date can hold. */
export const validInstant = (ms: number): boolean => Number.isFinite(ms) && Number.isFinite(new Date(ms).getTime());
/** True for a daily firing time "HH:MM" on a 24-hour clock (00:00 to 23:59). */
export const validTimeOfDay = (v: unknown): v is string => typeof v === "string" && /^\d{2}:\d{2}$/.test(v) && Number(v.slice(0, 2)) <= 23 && Number(v.slice(3)) <= 59;
/** The longest wait note. */
export const NOTE_MAX = 200;
/** One line, control characters dropped, capped. */
export function oneLine(v: unknown, max: number): string {
  const s = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() : "";
  return s.length > max ? s.slice(0, max) : s;
}
/** `countDue` stops here; the count is then reported as `10000+`. */
export const COUNT_CAP = 10_000;

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];
const SUN_FIRST: Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const SHOWN_DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export type Rule = { every: "day"; at: string; on: Weekday[] } | { every: "interval"; ms: number; anchor: number };
export interface Schedule {
  rule: Rule;
  zone: string;
  /** No firing after this instant (ms), or null = runs until cancelled. */
  until: number | null;
}

export interface Parts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday. */
  weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterOf(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    formatters.set(zone, f);
  }
  return f;
}

/** The system time zone (an IANA name). */
export function systemZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function validZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || !zone.trim()) return false;
  try {
    formatterOf(zone);
    return true;
  } catch {
    return false;
  }
}

/** The local calendar and clock fields of an instant in a zone. */
export function zonedParts(ms: number, zone: string): Parts {
  const v: Record<string, number> = {};
  for (const x of formatterOf(zone).formatToParts(new Date(ms))) if (x.type !== "literal") v[x.type] = Number(x.value);
  const hour = v.hour === 24 ? 0 : v.hour;
  return { year: v.year, month: v.month, day: v.day, hour, minute: v.minute, second: v.second, weekday: new Date(Date.UTC(v.year, v.month - 1, v.day)).getUTCDay() };
}

/** Offset of the zone from UTC at an instant, in ms (local = UTC + offset). */
function offsetAt(ms: number, zone: string): number {
  const p = zonedParts(ms, zone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** The instant of a local date and minute in a zone: a gap gives the first valid minute after it, an overlap the earlier instant. */
export function localToInstant(year: number, month: number, day: number, hour: number, minute: number, zone: string): number {
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  const before = offsetAt(naive - DAY_MS, zone);
  const after = offsetAt(naive + DAY_MS, zone);
  const c1 = naive - before;
  if (before === after) return c1;
  const c2 = naive - after;
  const ok1 = offsetAt(c1, zone) === before;
  const ok2 = offsetAt(c2, zone) === after;
  if (ok1 && ok2) return Math.min(c1, c2);
  if (ok1) return c1;
  if (ok2) return c2;
  // a gap: no instant has this local time; the first valid minute is the instant the offset changes
  let lo = Math.min(c1, c2);
  let hi = Math.max(c1, c2);
  const loOffset = offsetAt(lo, zone);
  // bisection on whole milliseconds: the span halves every step, so it ends after about 40 steps whatever the size of the skipped span
  // (a historic zone offset such as London's -0:01:15 skips 75 seconds, not whole minutes)
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (offsetAt(mid, zone) === loOffset) lo = mid;
    else hi = mid;
  }
  return hi;
}

const pad = (n: number, w = 2): string => String(n).padStart(w, "0");

/** `2026-11-30 19:00 Mon (Europe/Berlin)`; no locale in it. */
export function formatLocal(ms: number, zone: string): string {
  const p = zonedParts(ms, zone);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)} ${SHOWN_DAY[p.weekday]} (${zone})`;
}

const daysIn = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** `YYYY-MM-DD HH:MM` / `YYYY-MM-DDTHH:MM` in `zone`, or ISO with an explicit offset (`Z`, `+01:00`); null when it is neither or not a real date. */
export function parseDateTime(text: string, zone: string): number | null {
  const s = text.trim();
  const local = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(s);
  if (local) {
    const [y, mo, d, h, mi] = local.slice(1).map(Number);
    if (mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo) || h > 23 || mi > 59) return null;
    return localToInstant(y, mo, d, h, mi, zone);
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(s)) {
    const ms = Date.parse(s);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/** `until` as a date: through the end of that local day (the last millisecond). */
function endOfLocalDay(text: string, zone: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const [y, mo, d] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo)) return null;
  const next = new Date(Date.UTC(y, mo - 1, d + 1));
  return localToInstant(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, zone) - 1;
}

/** The first firing strictly after `afterMs`, or null when the schedule is over (past `until`). */
export function nextFiring(s: Schedule, afterMs: number): number | null {
  let t: number | null = null;
  const r = s.rule;
  if (r.every === "interval") {
    const k = Math.max(0, Math.floor((afterMs - r.anchor) / r.ms) + 1);
    t = r.anchor + k * r.ms;
  } else {
    const [h, mi] = r.at.split(":").map(Number);
    const start = zonedParts(afterMs, s.zone);
    for (let i = 0; i < 8 && t === null; i++) {
      const date = new Date(Date.UTC(start.year, start.month - 1, start.day + i));
      if (r.on.length > 0 && !r.on.includes(SUN_FIRST[date.getUTCDay()])) continue;
      const c = localToInstant(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), h, mi, s.zone);
      if (c > afterMs) t = c;
    }
  }
  if (t === null || (s.until !== null && t > s.until)) return null;
  return t;
}

/** The firings in [fromMs, toMs] (counted up to COUNT_CAP) and the latest of them. */
export function dueFirings(s: Schedule, fromMs: number, toMs: number): { count: number; last: number | null } {
  const r = s.rule;
  const limit = s.until === null ? toMs : Math.min(toMs, s.until);
  if (r.every === "interval") {
    const k0 = Math.max(0, Math.ceil((fromMs - r.anchor) / r.ms));
    const kLast = Math.floor((limit - r.anchor) / r.ms);
    if (kLast < k0) return { count: 0, last: null };
    return { count: Math.min(kLast - k0 + 1, COUNT_CAP), last: r.anchor + kLast * r.ms };
  }
  let count = 0;
  let last: number | null = null;
  for (let t = nextFiring(s, fromMs - 1); t !== null && t <= limit && count < COUNT_CAP; t = nextFiring(s, t)) {
    count++;
    last = t;
  }
  return { count, last };
}

/** How many firings fall in [fromMs, toMs]; COUNT_CAP means `10000+`. */
export function countDue(s: Schedule, fromMs: number, toMs: number): number {
  return dueFirings(s, fromMs, toMs).count;
}

const intervalText = (ms: number): string => (ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : `${ms / MIN_MS}m`);

function onText(on: Weekday[]): string {
  if (on.length === 0 || on.length === 7) return "";
  const idx = on.map((d) => WEEKDAYS.indexOf(d)).sort((a, b) => a - b);
  const run = idx.every((v, i) => i === 0 || v === idx[i - 1] + 1);
  return idx.length >= 3 && run ? `${WEEKDAYS[idx[0]]}-${WEEKDAYS[idx[idx.length - 1]]}` : idx.map((i) => WEEKDAYS[i]).join(",");
}

function untilText(until: number, zone: string): string {
  const p = zonedParts(until, zone);
  const date = `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;
  return p.hour === 23 && p.minute === 59 && p.second === 59 ? date : `${date} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** `every day 19:00 mon-fri until 2026-12-04`, `every 30m`. */
export function ruleText(s: Schedule): string {
  const r = s.rule;
  const base = r.every === "day" ? `every day ${r.at}${onText(r.on) ? ` ${onText(r.on)}` : ""}` : `every ${intervalText(r.ms)}`;
  return s.until === null ? base : `${base} until ${untilText(s.until, s.zone)}`;
}

/** `3h20m`, `45m`, `30s`: a span for the list of waits. */
export function spanText(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h${m}m` : `${m}m`;
}

export interface TimerFields {
  at?: unknown;
  every?: unknown;
  on?: unknown;
  until?: unknown;
  timeZone?: unknown;
}

export type TimerPlan = { kind: "once"; dueAt: number; zone: string } | { kind: "series"; schedule: Schedule; first: number; zone: string };

const AT_FORMS = `"YYYY-MM-DD HH:MM" (local), or ISO with an offset such as "2026-12-04T19:00+01:00"`;

/** Validates the `at` / `every` / `on` / `until` / `timeZone` fields of a timer that has no `seconds`; `now` and `defaultZone` come from the caller. */
export function parseTimerFields(p: TimerFields, now: number, defaultZone: string): TimerPlan | { error: string } {
  const err = (m: string): { error: string } => ({ error: `${PREFIX}${m}` });
  let zone = defaultZone;
  if (p.timeZone !== undefined) {
    if (!validZone(p.timeZone)) return err(`timeZone must be an IANA time zone name such as "Europe/Berlin" or "UTC".`);
    zone = p.timeZone;
  }
  const hasAt = p.at !== undefined;
  const hasEvery = p.every !== undefined;
  if (!hasAt && !hasEvery) return err(`a timer needs seconds, at, or every.`);
  if (!hasEvery) {
    if (p.on !== undefined) return err(`on is only for every: "day".`);
    if (p.until !== undefined) return err(`until is only for a repeating timer (every).`);
    if (typeof p.at !== "string") return err(`at must be a string: ${AT_FORMS}.`);
    const dueAt = parseDateTime(p.at, zone);
    if (dueAt === null) return err(`at must be ${AT_FORMS}.`);
    if (dueAt < now - PAST_TOLERANCE_MS) return err(`at is in the past (${formatLocal(dueAt, zone)}).`);
    if (dueAt > now + MAX_AHEAD_MS) return err(`at is more than ${MAX_AHEAD_TEXT} ahead.`);
    return { kind: "once", dueAt, zone };
  }
  const every = p.every;
  let rule: Rule;
  let first: number | null = null;
  if (every === "day") {
    if (!validTimeOfDay(p.at)) return err(`every "day" needs at as "HH:MM" (24-hour clock), the daily firing time.`);
    let on: Weekday[] = [];
    if (p.on !== undefined) {
      if (!Array.isArray(p.on) || p.on.length === 0) return err(`on must be a list of mon, tue, wed, thu, fri, sat, sun.`);
      const days = p.on.map((d) => (typeof d === "string" ? d.trim().toLowerCase() : ""));
      if (!days.every((d): d is Weekday => (WEEKDAYS as readonly string[]).includes(d))) return err(`on must be a list of mon, tue, wed, thu, fri, sat, sun.`);
      on = WEEKDAYS.filter((d) => days.includes(d));
    }
    rule = { every: "day", at: p.at, on };
  } else {
    const m = typeof every === "string" ? /^(\d{1,5})([mh])$/.exec(every.trim()) : null;
    const ms = m ? Number(m[1]) * (m[2] === "h" ? 3_600_000 : MIN_MS) : 0;
    if (!m || ms < MIN_INTERVAL_MS || ms > MAX_INTERVAL_MS) return err(`every must be "day" or an interval like "30m" or "2h" (at least 10m, at most 168h = 7 days).`);
    if (p.on !== undefined) return err(`on is only for every: "day".`);
    if (p.at !== undefined) {
      if (typeof p.at !== "string") return err(`at must be a string: ${AT_FORMS}.`);
      first = parseDateTime(p.at, zone);
      if (first === null) return err(`at must be ${AT_FORMS}.`);
      if (first < now - PAST_TOLERANCE_MS) return err(`at is in the past (${formatLocal(first, zone)}).`);
      if (first > now + MAX_AHEAD_MS) return err(`at is more than ${MAX_AHEAD_TEXT} ahead.`);
    }
    rule = { every: "interval", ms, anchor: first ?? now + ms };
    first = rule.anchor;
  }
  let until: number | null = null;
  if (p.until !== undefined) {
    if (typeof p.until !== "string") return err(`until must be "YYYY-MM-DD" (inclusive) or a date-time as for at.`);
    until = endOfLocalDay(p.until, zone) ?? parseDateTime(p.until, zone);
    if (until === null) return err(`until must be "YYYY-MM-DD" (inclusive) or a date-time as for at.`);
    if (until > now + MAX_AHEAD_MS) return err(`until is more than ${MAX_AHEAD_TEXT} ahead.`);
  }
  const schedule: Schedule = { rule, zone, until };
  if (first === null) first = nextFiring(schedule, now);
  if (first === null || (until !== null && first > until)) return err(`until is before the first firing.`);
  return { kind: "series", schedule, first, zone };
}

/** True when the value is a rule written by this module (a stored file is data, not trusted). */
export function validRule(r: unknown): r is Rule {
  if (!r || typeof r !== "object") return false;
  const x = r as Record<string, unknown>;
  if (x.every === "day") return validTimeOfDay(x.at) && Array.isArray(x.on) && x.on.every((d) => (WEEKDAYS as readonly string[]).includes(d as string));
  return x.every === "interval" && typeof x.ms === "number" && Number.isFinite(x.ms) && x.ms >= MIN_INTERVAL_MS && x.ms <= MAX_INTERVAL_MS && typeof x.anchor === "number" && validInstant(x.anchor);
}
