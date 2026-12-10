import test from "node:test";
import assert from "node:assert/strict";
import { parseStrip, stripRows } from "./model.js";

const q = (o) => parseStrip({ version: 1, quotas: [o] }).quotas[0];

test("parseStrip keeps amount and unit within bounds and still drops other unknown fields", () => {
  const a = q({ label: "Credits A", used: null, amount: 41.2049, unit: "€uro!", tone: "neutral", group: "x", secret: 1 });
  assert.equal(a.amount, 41.2);
  assert.equal(a.unit, "€uro");
  assert.equal("group" in a, false);
  assert.equal("secret" in a, false);
  assert.equal(q({ label: "C", amount: 1e9 }).amount, null);
  assert.equal(q({ label: "C", amount: "5" }).amount, null);
  assert.equal(q({ label: "C", unit: "€" }).unit, "", "a unit without an amount is dropped");
  assert.equal(q({ label: "C", amount: 3, unit: "a\nb" }).unit, "a b");
});

test("stripRows: an amount-only row has no bar, an empty percent and the amount in the extra column", () => {
  const row = stripRows(parseStrip({ version: 1, quotas: [{ label: "Credits A", used: null, amount: 41.2, unit: "€", tone: "neutral" }] })).rows[0];
  assert.equal(row.bar, null);
  assert.deepEqual(row.value, { text: "", tone: "neutral", measured: false });
  assert.equal(row.extra, "41.20 €");
});

test("stripRows: a used row with an amount shows the bar and the amount instead of the reset text; no unit is trimmed", () => {
  const rows = stripRows(parseStrip({ version: 1, quotas: [
    { label: "Week", used: 0.4, pace: 0.5, resetsAt: "2026-11-26T20:00:00Z", amount: 12, unit: "$", tone: "green" },
    { label: "Cr", used: null, amount: 5, tone: "neutral" },
    { label: "Dash", used: null, tone: "neutral" },
  ] })).rows;
  assert.deepEqual(rows[0].bar, { frac: 0.4, marker: 0.5 });
  assert.equal(rows[0].value.text, "40%");
  assert.equal(rows[0].extra, "12.00 $");
  assert.equal(rows[1].extra, "5.00");
  assert.deepEqual(rows[2].value, { text: "—", tone: "neutral", measured: false }, "no amount: still a dash");
  assert.equal(rows[2].extra, "");
});
