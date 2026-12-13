import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { parseRadarDoc, buildTree } = await import("./model.js");
const { world } = stubs;

const walk = (el, out = []) => {
  if (!el || typeof el !== "object") return out;
  out.push(el);
  el.kids?.forEach((k) => walk(k, out));
  if (el.contentEl) walk(el.contentEl, out);
  return out;
};
const texts = (el) => walk(el).flatMap((e) => (e.kids ?? []).filter((k) => typeof k === "string"));
const idOf = (e) => String(e.props?.id ?? "");

test("strip: an amount row is drawn with its name and amount, no percent", () => {
  world.agents = []; world.terminals = []; world.spaces = []; world.notices = [];
  const strip = { version: 1, at: "2026-11-20T10:00:00Z", quotas: [{ key: "team:credits-a", label: "Credits A", used: null, tone: "neutral", amount: 41.2, unit: "€" }] };
  const doc = parseRadarDoc(JSON.stringify({ v: 1, roots: [], strip }));
  const m = Object.create(Mod.prototype);
  m.changed = {}; m.feed = []; m.folded = new Set(); m.busy = new Map(); m.recs = new Map(); m.childPi = new Set(); m.poll = () => {};
  m.hotCard = null; m.seenChips = new Set(); m.vp = { width: 1200, height: 900 };
  m.radar = new Map([["local", { ok: true, tree: buildTree(doc.nodes), nodes: doc.nodes, openPrs: doc.openPrs, openPrsAt: null, strip: doc.strip ?? null, tried: Date.now() }]]);
  const all = walk(m.render({}));
  const row = all.find((e) => idOf(e) === "strip-quota:0");
  const name = all.find((e) => idOf(e) === "strip-name-quota:0");
  assert.ok(row && name, "the name and the row are drawn");
  assert.match(texts(name).join("|"), /Credits A/, "the name is in its name cell");
  const t = texts(row).join("|");
  assert.match(t, /41\.20 €/);
  assert.doesNotMatch(t, /%|—/);
});
