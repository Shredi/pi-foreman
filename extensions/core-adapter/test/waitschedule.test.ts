// Clock-time and repeat logic of foreman_wait timers (waitschedule.ts). Pure: every case names its zone and a fixed epoch, so the
// runner's own time zone (Linux, macOS, Windows) cannot change a result.
import { test } from "node:test";
import assert from "node:assert/strict";
import { COUNT_CAP, countDue, dueFirings, formatLocal, localToInstant, nextFiring, parseDateTime, parseTimerFields, ruleText, spanText, validRule, zonedParts } from "../waitschedule.ts";
import type { Schedule, Weekday } from "../waitschedule.ts";

const BERLIN = "Europe/Berlin";
const utc = (y: number, mo: number, d: number, h = 0, mi = 0): number => Date.UTC(y, mo - 1, d, h, mi);
const daily = (at: string, on: Weekday[] = [], until: number | null = null, zone = BERLIN): Schedule => ({ rule: { every: "day", at, on }, zone, until });
const NOW = utc(2026, 12, 1, 12, 0);

test("parseDateTime: a local date-time in Europe/Berlin, America/New_York and UTC", () => {
  assert.equal(parseDateTime("2026-12-04 19:00", BERLIN), utc(2026, 12, 4, 18, 0));
  assert.equal(parseDateTime("2026-12-04T19:00", BERLIN), utc(2026, 12, 4, 18, 0));
  assert.equal(parseDateTime("2026-12-04 19:00", "America/New_York"), utc(2026, 12, 5, 0, 0));
  assert.equal(parseDateTime("2026-07-04 19:00", "America/New_York"), utc(2026, 7, 4, 23, 0), "summer time");
  assert.equal(parseDateTime("2026-12-04 19:00", "UTC"), utc(2026, 12, 4, 19, 0));
});

test("parseDateTime: ISO with an explicit offset ignores the zone; garbage and impossible dates are null", () => {
  assert.equal(parseDateTime("2026-12-04T19:00+01:00", "America/New_York"), utc(2026, 12, 4, 18, 0));
  assert.equal(parseDateTime("2026-12-04T19:00Z", BERLIN), utc(2026, 12, 4, 19, 0));
  assert.equal(parseDateTime("2026-12-04T19:00:30-05:00", BERLIN), utc(2026, 12, 5, 0, 0) + 30_000);
  for (const bad of ["", "tomorrow", "2026-02-30 10:00", "2026-13-01 10:00", "2026-12-04 24:00", "2026-12-04 10:60", "2026-12-04"]) assert.equal(parseDateTime(bad, BERLIN), null, bad);
});

test("zonedParts and formatLocal are locale-neutral", () => {
  const t = utc(2026, 11, 30, 18, 0);
  assert.deepEqual(zonedParts(t, BERLIN), { year: 2026, month: 11, day: 30, hour: 19, minute: 0, second: 0, weekday: 1 });
  assert.equal(formatLocal(t, BERLIN), "2026-11-30 19:00 Mon (Europe/Berlin)");
  assert.equal(formatLocal(t, "UTC"), "2026-11-30 18:00 Mon (UTC)");
  assert.equal(formatLocal(utc(2026, 12, 6, 23, 30), "America/New_York"), "2026-12-06 18:30 Sun (America/New_York)");
});

test("an at in the past is refused (more than 60 s), a near one is accepted", () => {
  const old = parseTimerFields({ at: "2026-12-01 12:58" }, NOW, BERLIN); // 11:58 UTC: two minutes ago
  assert.ok("error" in old && /in the past/.test(old.error), JSON.stringify(old));
  const near = parseTimerFields({ at: "2026-12-01T11:59:30Z" }, NOW, BERLIN); // 30 s ago: a slow clock, not a mistake
  assert.ok("kind" in near && near.kind === "once");
  const ok = parseTimerFields({ at: "2026-12-04 07:30" }, NOW, BERLIN);
  assert.deepEqual(ok, { kind: "once", dueAt: utc(2026, 12, 4, 6, 30), zone: BERLIN });
  const zoned = parseTimerFields({ at: "2026-12-04 07:30", timeZone: "UTC" }, NOW, BERLIN);
  assert.deepEqual(zoned, { kind: "once", dueAt: utc(2026, 12, 4, 7, 30), zone: "UTC" });
  assert.deepEqual(parseTimerFields({ at: "2026-12-01T12:00Z" }, NOW, BERLIN), { kind: "once", dueAt: NOW, zone: BERLIN });
});

test("daily 19:00 Berlin: next after 18:59, 19:00 and 19:01 local", () => {
  const s = daily("19:00");
  assert.equal(nextFiring(s, utc(2026, 11, 30, 17, 59)), utc(2026, 11, 30, 18, 0));
  assert.equal(nextFiring(s, utc(2026, 11, 30, 18, 0)), utc(2026, 12, 1, 18, 0), "strictly after");
  assert.equal(nextFiring(s, utc(2026, 11, 30, 18, 1)), utc(2026, 12, 1, 18, 0));
});

test("on mon-fri skips the weekend; one weekday finds next week", () => {
  const weekdays = daily("19:00", ["mon", "tue", "wed", "thu", "fri"]);
  // Friday 2026-12-04 19:01 Berlin -> Monday 2026-12-07 19:00 Berlin
  assert.equal(nextFiring(weekdays, utc(2026, 12, 4, 18, 1)), utc(2026, 12, 7, 18, 0));
  assert.equal(nextFiring(daily("19:00", ["sun"]), utc(2026, 12, 6, 18, 1)), utc(2026, 12, 13, 18, 0));
  assert.equal(ruleText(weekdays), "every day 19:00 mon-fri");
  assert.equal(ruleText(daily("08:15", ["sat", "mon"])), "every day 08:15 mon,sat");
  assert.equal(ruleText(daily("08:15", ["mon", "tue", "wed", "thu", "fri", "sat", "sun"])), "every day 08:15");
});

test("interval grid stays anchored on the first firing after a late tick", () => {
  const anchor = utc(2026, 12, 1, 8, 0);
  const s: Schedule = { rule: { every: "interval", ms: 30 * 60_000, anchor }, zone: BERLIN, until: null };
  assert.equal(nextFiring(s, anchor - 1), anchor, "before the first firing: the first firing");
  assert.equal(nextFiring(s, anchor), anchor + 30 * 60_000);
  assert.equal(nextFiring(s, anchor + 95 * 60_000), anchor + 120 * 60_000, "a tick 5 minutes late does not shift the grid");
  assert.equal(ruleText(s), "every 30m");
  assert.equal(ruleText({ ...s, rule: { every: "interval", ms: 7_200_000, anchor } }), "every 2h");
});

test("until: a date is inclusive through the end of that local day, a date-time is exact", () => {
  const p = parseTimerFields({ every: "day", at: "19:00", until: "2026-12-04" }, NOW, BERLIN);
  assert.ok("schedule" in p);
  const s = p.schedule;
  assert.equal(nextFiring(s, utc(2026, 12, 3, 18, 1)), utc(2026, 12, 4, 18, 0), "the last day still fires");
  assert.equal(nextFiring(s, utc(2026, 12, 4, 18, 0)), null, "nothing after it");
  assert.equal(ruleText(s), "every day 19:00 until 2026-12-04");
  const t = parseTimerFields({ every: "day", at: "19:00", until: "2026-12-04 19:00" }, NOW, BERLIN);
  assert.ok("schedule" in t);
  assert.equal(nextFiring(t.schedule, utc(2026, 12, 3, 18, 1)), utc(2026, 12, 4, 18, 0), "a firing at the until instant counts");
  assert.equal(nextFiring(t.schedule, utc(2026, 12, 4, 18, 0)), null);
  assert.equal(ruleText(t.schedule), "every day 19:00 until 2026-12-04 19:00");
  const early = parseTimerFields({ every: "day", at: "19:00", until: "2026-12-01 10:00" }, NOW, BERLIN);
  assert.ok("error" in early && /until is before the first firing/.test(early.error));
});

test("DST gap: 02:30 on the day summer time starts in Berlin fires at 03:00 (the first valid minute)", () => {
  assert.equal(localToInstant(2026, 3, 29, 2, 30, BERLIN), utc(2026, 3, 29, 1, 0));
  assert.equal(localToInstant(2026, 3, 29, 2, 0, BERLIN), utc(2026, 3, 29, 1, 0));
  assert.equal(localToInstant(2026, 3, 29, 3, 0, BERLIN), utc(2026, 3, 29, 1, 0));
  assert.equal(formatLocal(utc(2026, 3, 29, 1, 0), BERLIN), "2026-03-29 03:00 Sun (Europe/Berlin)");
  const s = daily("02:30");
  assert.equal(nextFiring(s, utc(2026, 3, 28, 12, 0)), utc(2026, 3, 29, 1, 0));
  assert.equal(nextFiring(s, utc(2026, 3, 29, 1, 0)), utc(2026, 3, 30, 0, 30), "next day: normal 02:30 summer time");
  assert.equal(localToInstant(2026, 3, 8, 2, 30, "America/New_York"), utc(2026, 3, 8, 7, 0), "New York: 02:30 does not exist either, 03:00 EDT");
});

test("DST overlap: 02:30 on the day summer time ends in Berlin fires once, at the earlier instant", () => {
  assert.equal(localToInstant(2026, 10, 25, 2, 30, BERLIN), utc(2026, 10, 25, 0, 30), "the CEST one");
  const s = daily("02:30");
  assert.equal(nextFiring(s, utc(2026, 10, 24, 12, 0)), utc(2026, 10, 25, 0, 30));
  assert.equal(nextFiring(s, utc(2026, 10, 25, 0, 30)), utc(2026, 10, 26, 1, 30), "not again at the second 02:30; next day is CET");
});

test("countDue over a 3-day gap, with the latest firing; the count is capped", () => {
  const s = daily("19:00");
  const first = utc(2026, 11, 30, 18, 0);
  assert.equal(countDue(s, first, utc(2026, 12, 2, 20, 0)), 3);
  assert.deepEqual(dueFirings(s, first, utc(2026, 12, 2, 20, 0)), { count: 3, last: utc(2026, 12, 2, 18, 0) });
  assert.equal(countDue(s, first, first - 1), 0);
  assert.equal(countDue(daily("19:00", [], utc(2026, 12, 1, 23, 0)), first, utc(2026, 12, 9, 0, 0)), 2, "no firing past until");
  const every10: Schedule = { rule: { every: "interval", ms: 10 * 60_000, anchor: first }, zone: BERLIN, until: null };
  assert.equal(countDue(every10, first, first + 6 * 3_600_000), 37);
  assert.equal(countDue(every10, first, first + 100 * 86_400_000), COUNT_CAP);
});

test("refusals name the field and the accepted form", () => {
  const bad = (p: Record<string, unknown>, re: RegExp): void => {
    const r = parseTimerFields(p, NOW, BERLIN);
    assert.ok("error" in r && re.test(r.error), JSON.stringify([p, r]));
  };
  bad({ at: "2026-12-04 07:30", timeZone: "Mars/Olympus" }, /timeZone must be an IANA time zone/);
  bad({ every: "5m" }, /every must be "day" or an interval like "30m" or "2h" \(at least 10m/);
  bad({ every: "169h" }, /every must be "day" or an interval/);
  bad({ every: "8d" }, /every must be "day" or an interval/);
  bad({ every: "weekly" }, /every must be "day" or an interval/);
  bad({ every: "30m", on: ["mon"] }, /on is only for every: "day"/);
  bad({ at: "2026-12-04 07:30", on: ["mon"] }, /on is only for every: "day"/);
  bad({ at: "2026-12-04 07:30", until: "2026-12-05" }, /until is only for a repeating timer/);
  bad({ every: "day" }, /every "day" needs at as "HH:MM"/);
  bad({ every: "day", at: "25:00" }, /every "day" needs at as "HH:MM"/);
  bad({ every: "day", at: "07:30", on: ["funday"] }, /on must be a list of mon/);
  bad({ every: "day", at: "07:30", until: "someday" }, /until must be/);
  bad({ at: "soon" }, /at must be "YYYY-MM-DD HH:MM"/);
  bad({}, /needs seconds, at, or every/);
  const ok = parseTimerFields({ every: "2h", at: "2026-12-02 08:00", until: "2026-12-02" }, NOW, BERLIN);
  assert.ok("schedule" in ok && ok.first === utc(2026, 12, 2, 7, 0));
  const dflt = parseTimerFields({ every: "30m" }, NOW, BERLIN);
  assert.ok("schedule" in dflt && dflt.first === NOW + 30 * 60_000, "default first firing: now plus the interval");
  const days = parseTimerFields({ every: "day", at: "19:00", on: ["FRI", "mon", "Mon"] }, NOW, BERLIN);
  assert.ok("schedule" in days && JSON.stringify(days.schedule.rule) === JSON.stringify({ every: "day", at: "19:00", on: ["mon", "fri"] }), "case-insensitive, deduplicated, in week order");
});

test("validRule and spanText", () => {
  assert.ok(validRule({ every: "day", at: "19:00", on: ["mon"] }));
  assert.ok(validRule({ every: "interval", ms: 600_000, anchor: 5 }));
  for (const bad of [null, {}, { every: "day", at: "7:00", on: [] }, { every: "day", at: "19:00", on: ["x"] }, { every: "interval", ms: 1, anchor: 0 }, { every: "interval", ms: 700_000_000, anchor: 0 }]) assert.equal(validRule(bad), false, JSON.stringify(bad));
  assert.equal(spanText(30), "30s");
  assert.equal(spanText(45 * 60), "45m");
  assert.equal(spanText(3 * 3600 + 20 * 60), "3h20m");
  assert.equal(spanText(49 * 3600), "49h0m");
});
