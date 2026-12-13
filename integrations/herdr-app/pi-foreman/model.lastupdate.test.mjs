// The age line under the Agents title (lastUpdateText) and the answer check of hc get records (hcAnswerOk).
import test from "node:test";
import assert from "node:assert/strict";
import { lastUpdateText, hcAnswerOk } from "./model.js";

const T = 1_800_000_000_000;
const rec = (okAt, extra = {}) => ({ ok: true, okAt, ...extra });
// The text is the local time of okAt, zero-padded: build the expected string the same way.
const hms = (ms) => { const d = new Date(ms); const p = (n) => String(n).padStart(2, "0"); return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };

test("lastUpdateText: fresh data (up to and including 10 s old) has no line", () => {
  assert.equal(lastUpdateText(rec(T), T), "");
  assert.equal(lastUpdateText(rec(T), T + 3000), "");
  assert.equal(lastUpdateText(rec(T), T + 10000), "", "exactly 10 s is still fresh");
});

test("lastUpdateText: data older than 10 s shows the local time of its last good read, zero-padded", () => {
  assert.equal(lastUpdateText(rec(T), T + 10001), `last update ${hms(T)}`);
  assert.match(lastUpdateText(rec(T), T + 60000), /^last update \d{2}:\d{2}:\d{2}$/);
});

test("lastUpdateText: the time is the read's time, not the time of the line (two reads apart)", () => {
  const early = T + 5_000;
  assert.equal(lastUpdateText(rec(early), early + 20_000), `last update ${hms(early)}`);
});

test("lastUpdateText: no line without an okAt (sample mode), a failed record or none", () => {
  assert.equal(lastUpdateText({ ok: true }, T + 3600000), "");
  assert.equal(lastUpdateText({ ok: true, okAt: Number.NaN }, T + 3600000), "");
  assert.equal(lastUpdateText({ ok: false, okAt: T }, T + 3600000), "");
  assert.equal(lastUpdateText(undefined, T), "");
  assert.equal(lastUpdateText(null, T), "");
});

test("hcAnswerOk: a JSON object or array is an answer, anything else is not", () => {
  assert.equal(hcAnswerOk("{\"records\":{}}"), true, "an empty answer is a good answer");
  assert.equal(hcAnswerOk("{}"), true);
  assert.equal(hcAnswerOk("[]"), true);
  assert.equal(hcAnswerOk("null"), false);
  assert.equal(hcAnswerOk("42"), false);
  assert.equal(hcAnswerOk("\"text\""), false);
  assert.equal(hcAnswerOk("<html>busy</html>"), false);
  assert.equal(hcAnswerOk(""), false);
  assert.equal(hcAnswerOk(undefined), false);
});
