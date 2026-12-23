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

const strip = { version: 1, at: "2026-11-20T10:00:00Z", cpu: { pct: 42, history: [10, 90], tone: "neutral" }, mem: { pct: 71, usedMB: 26624, totalMB: 32768, tone: "neutral" },
  level: { level: "high", reasons: ["load"] }, disks: [{ label: "/", usedPct: 78, freeGB: 52, tone: "neutral" }] };

function view(stripDoc) {
  world.agents = []; world.terminals = []; world.spaces = []; world.notices = [];
  const doc = parseRadarDoc(JSON.stringify({ v: 1, roots: [], ...(stripDoc === undefined ? {} : { strip: stripDoc }) }));
  const m = Object.create(Mod.prototype);
  m.changed = {}; m.feed = []; m.folded = new Set(); m.busy = new Map(); m.recs = new Map(); m.childPi = new Set(); m.poll = () => {};
  m.hotCard = null; m.seenChips = new Set(); m.vp = { width: 1200, height: 900 };
  m.radar = new Map([["local", { ok: true, tree: buildTree(doc.nodes), nodes: doc.nodes, openPrs: doc.openPrs, openPrsAt: null, strip: doc.strip ?? null, tried: Date.now() }]]);
  return m;
}

test("strip: drawn above the list, unfolded with the head line and the disk row", () => {
  const root = view(strip).render({});
  const all = walk(root);
  const at = all.findIndex((e) => idOf(e) === "strip");
  assert.ok(at > 0, "the strip is drawn");
  assert.ok(at < all.findIndex((e) => idOf(e) === "foreman-list"), "above the session list");
  const t = texts(all[at]).join("|");
  assert.match(t, /CPU/);
  assert.match(t, /71%/);
  assert.match(t, /26 \/ 32 GB/, "the memory row shows used and total");
  assert.match(t, /load/, "the reason shows at high");
  assert.ok(all.some((e) => idOf(e) === "strip-disk:0"));
});

test("strip: a click on the head folds it to the summary, a second one opens it", () => {
  const m = view(strip);
  const head = (r) => walk(r).find((e) => idOf(e) === "strip-head");
  head(m.render({})).props.on_click({}, { notify() {} });
  assert.ok(m.folded.has("strip"));
  const folded = m.render({});
  assert.equal(walk(folded).some((e) => idOf(e) === "strip-disk:0"), false);
  assert.match(texts(head(folded)).join(""), /● high.*CPU 42%.*Mem 71%.*Disk 78%/);
  head(folded).props.on_click({}, { notify() {} });
  assert.equal(m.folded.has("strip"), false);
});

test("strip: stale draws the one line, a missing strip draws nothing", () => {
  assert.match(texts(view({ stale: true }).render({})).join(""), /● no session measuring/);
  assert.equal(walk(view(undefined).render({})).some((e) => idOf(e) === "strip"), false);
});

// The status strip's rows are two stacks of the same rows in the same order. The names (stack strip-names, each name in strip-name-<id>) take the
// widest name's width, at least 64 px, and each name ends in an ellipsis. The cells (stack strip-cells, row strip-<id>: bar, value, extra) take the rest.
// Both stacks hold 16 px rows with equal gaps, so a row's name and its cells line up. A row's words are its name, then its value and extra.
const rowWords = (all, id) => [
  ...texts(all.find((e) => idOf(e) === `strip-name-${id}`)),
  ...texts(all.find((e) => idOf(e) === `strip-${id}`)),
];

test("strip: names and cells are two stacks of the same rows, in order, 16 px high with equal gaps", () => {
  const doc = { ...strip, quotas: [{ key: "q", label: "Week", used: 1.6, pace: 0.5, resetsAt: "2026-11-26T20:00:00Z", tone: "red" }] };
  const root = view(doc).render({});
  const all = walk(root);
  const byId = (id) => all.find((e) => idOf(e) === id);
  const ids = ["cpu", "mem", "disk:0", "quota:0"];
  const names = byId("strip-names");
  const cells = byId("strip-cells");
  assert.ok(names && cells, "both stacks are drawn");
  assert.equal(names.props.min_w, 64, "the name stack keeps 64 px");
  assert.equal(names.props.flex_none, undefined, "the name stack takes the widest name's width, it does not fix one");
  assert.equal(cells.props.min_w, 122, "the cells keep 24 px bar, 32 value, 58 extra and two 4 px gaps");
  assert.equal(names.props.gap, 3, "the name rows are 3 px apart");
  assert.equal(cells.props.gap, 3, "the cell rows are 3 px apart, as the names");
  assert.deepEqual(names.kids.map((row) => idOf(row.kids[0])), ids.map((id) => `strip-name-${id}`), "the names are in row order");
  assert.deepEqual(cells.kids.map(idOf), ids.map((id) => `strip-${id}`), "the cells are in the same row order");
  for (const row of [...names.kids, ...cells.kids]) assert.equal(row.props.h, 16, "every row is 16 px high");
  for (const id of ids) {
    const name = byId(`strip-name-${id}`);
    assert.ok(name.props.truncate, `${id}: the name ends in an ellipsis`);
    assert.ok(name.props.whitespace_nowrap, `${id}: the name does not wrap`);
    assert.equal(name.props.min_w, 0, `${id}: the name can shrink into the stack`);
    assert.ok(name.props.flex_1, `${id}: the name fills its row`);
  }
  for (const id of ids) {
    const row = byId(`strip-${id}`);
    assert.equal(row.props.min_w, 0, `${id}: the row can shrink`);
    assert.ok(row.props.overflow_hidden, `${id}: the row clips`);
    assert.equal(row.kids.length, 3, `${id}: bar, value, extra`);
    const [bar, value, extra] = row.kids;
    assert.equal(value.props.w, 32);
    assert.ok(value.props.justify_end, `${id}: the value is right-aligned`);
    assert.equal(extra.props.w, 58);
    assert.ok(extra.props.truncate);
    assert.equal(row.props.gap, 4, `${id}: the cells are 4 px apart`);
    assert.ok(bar.props.flex_1 && bar.props.min_w === 24, `${id}: the bar cell takes the rest`);
  }
  const memTrack = byId("strip-mem").kids[0];
  assert.ok(memTrack.props.bg && memTrack.props.h === 6, "the track is a box");
  assert.equal(memTrack.kids[0].props.w, "71%", "the fill is a box of the used share");
  assert.equal(rowWords(all, "mem").join("|"), "Memory|71%|26 / 32 GB", "the memory row reads name, percent, used and total");
  const spark = byId("strip-cpu").kids[0];
  assert.deepEqual(spark.kids.map((k) => k.props.h), [1, 11]);
  assert.ok(spark.kids.every((k) => k.props.flex_1 && k.props.min_w === 1 && k.props.w === undefined), "the spark bars stretch across the bar column");
  assert.equal(walk(root).some((e) => texts(e).some((s) => /[█░▁▂▃▄▅▆▇]/.test(s))), false, "no block glyphs");
  const qt = byId("strip-quota:0").kids[0];
  assert.equal(qt.kids[0].props.w, "100%", "an overrun fills the track");
  assert.equal(qt.kids[1].props.w, 2, "the pace marker is 2 px wide");
  assert.equal(qt.kids[1].props.left, "50%");
  assert.match(rowWords(all, "quota:0").join("|"), /160%/);
  assert.equal(rowWords(all, "quota:0").join("|").includes("resets"), false, "the reset column has no label word");
});

// The row's width: the strip's 6 px padding each side and the content's 16 px left and 8 px right. A 480 px and a 280 px sidebar leave 444 and 244 px.
test("strip: the minimum widths fit the 280 px sidebar's row, and the 480 px one leaves the bar its floor", () => {
  const doc = { ...strip, quotas: [{ key: "q", label: "Week", used: 1.6, pace: 0.5, resetsAt: "2026-11-26T20:00:00Z", tone: "red" }] };
  const all = walk(view(doc).render({}));
  const byId = (id) => all.find((e) => idOf(e) === id);
  const stripEl = byId("strip");
  const content = byId("strip-grid");
  const inner = (w) => w - 2 * stripEl.props.px - content.props.pl - content.props.pr;
  assert.equal(inner(480), 444, "the wide budget");
  assert.equal(inner(280), 244, "the narrow budget");
  const minSum = byId("strip-names").props.min_w + content.props.gap + byId("strip-cells").props.min_w;
  assert.equal(content.props.gap, 4, "one 4 px gap between the stacks");
  assert.ok(minSum <= inner(280), `the minimums (64 names, one gap, 122 cells) fit 244 px (${minSum})`);
  assert.equal(byId("strip-cells").props.min_w - 32 - 58 - 2 * 4, 24, "the cells keep the bar's 24 px floor after the value, extra and two gaps");
});

test("strip: 20 to 24 character labels with wide or narrow glyphs keep their whole text in the name cell; the bar, pace mark and reset stay", () => {
  const labels = ["Team Alpha weekly (test)", "MMMMMMMMMMMMMMMMMMMMMMMM", "iiiiiiiiiiiiiiiiiiiii", "Opus weekly · 2 of 5"];
  for (const label of labels) {
    assert.ok(label.length >= 20 && label.length <= 24, `"${label}" is 20 to 24 characters`);
    const doc = { ...strip, quotas: [{ key: "q", label, used: 0.4, pace: 0.5, resetsAt: "2026-11-26T20:00:00Z", tone: "green" }] };
    const all = walk(view(doc).render({}));
    const name = all.find((e) => idOf(e) === "strip-name-quota:0");
    assert.equal(texts(name).join(""), label, `${label}: the whole label is in the name cell`);
    assert.ok(name.props.truncate, `${label}: a longer label would end in an ellipsis`);
    const [bar, , extra] = all.find((e) => idOf(e) === "strip-quota:0").kids;
    assert.equal(rowWords(all, "quota:0")[1], "40%", `${label}: the value follows the name`);
    const marker = bar.kids[1];
    assert.equal(marker.props.left, "50%", `${label}: the marker stays at the pace fraction`);
    assert.equal(marker.props.w, 2);
    assert.ok(extra.props.truncate, `${label}: the reset cell still truncates`);
    assert.notEqual(texts(extra).join(""), "", `${label}: the reset text is drawn`);
  }
});

test("strip: the head is found by field, so a strip of only disks or only quotas still draws its rows under a Status head", () => {
  const onlyDisks = walk(view({ version: 1, disks: [{ label: "/", usedPct: 5, freeGB: 1, tone: "neutral" }] }).render({}));
  assert.ok(onlyDisks.some((e) => idOf(e) === "strip-disk:0"), "the disk row is a row, not the head");
  assert.match(texts(onlyDisks.find((e) => idOf(e) === "strip-head")).join(""), /Status/);
  const onlyQuotas = walk(view({ version: 1, quotas: [{ key: "q", label: "Week", used: 0.2, tone: "green" }] }).render({}));
  assert.ok(onlyQuotas.some((e) => idOf(e) === "strip-quota:0"));
  assert.match(texts(onlyQuotas.find((e) => idOf(e) === "strip-head")).join(""), /Status/);
});

test("strip: Swap's unfolded GB cell and folded GB text use the same amber or red as its bar", () => {
  const inks = [];
  for (const [swapTone, swapUsedMB, pct, gb] of [["amber", 8192, "25%", "8.0 GB"], ["red", 16384, "50%", "16 GB"]]) {
    const m = view({ ...strip, mem: { ...strip.mem, swapUsedMB, swapTone } });
    const all = walk(m.render({}));
    const row = all.find((e) => idOf(e) === "strip-swap");
    assert.ok(row);
    const ink = (el, text) => walk(el).find((e) => (e.kids ?? []).includes(text))?.props.text_color;
    const pctInk = ink(row, pct);
    assert.ok(pctInk && pctInk !== row.props.text_color);
    assert.equal(ink(row, gb), pctInk);
    assert.equal(walk(row).find((e) => e.props?.h === 6 && e.props?.bg)?.kids[0]?.props.bg, pctInk);
    const memory = all.find((e) => idOf(e) === "strip-mem");
    assert.equal(ink(memory, "26 / 32 GB"), undefined, "memory extra still inherits muted");
    m.folded.add("strip");
    assert.equal(ink(m.render({}), gb), pctInk);
    inks.push(pctInk);
  }
  assert.notEqual(...inks);
});

test("strip: traffic lights, a calm value draws green, dashes, a missing disk and the stale line stay dim", () => {
  const doc = { ...strip, level: { level: "ok", reasons: [] }, disks: [{ label: "/", usedPct: 78, freeGB: 52, tone: "neutral" }, { label: "/gone", missing: true, usedPct: null, freeGB: null, tone: "neutral" }],
    quotas: [{ key: "a", label: "Week", used: 0.3, pace: 0.5, resetsAt: null, tone: "neutral" }, { key: "b", label: "Five", used: null, pace: null, resetsAt: null, tone: "neutral" }] };
  const all = walk(view(doc).render({}));
  const byId = (id) => all.find((e) => idOf(e) === id);
  const green = (e) => {
    const els = walk(e);
    return {
      ink: els.find((x) => (x.kids ?? []).some((k) => typeof k === "string" && /%/.test(k)))?.props.text_color,
      bar: els.find((x) => x.props?.h === 6 && x.props?.bg)?.kids[0]?.props.bg,
      spark: els.find((x) => x.props?.items_end)?.kids[0]?.props.bg,
    };
  };
  const head = byId("strip-level");
  const cpu = green(byId("strip-cpu"));
  const mem = green(byId("strip-mem"));
  const disk = green(byId("strip-disk:0"));
  const quota = green(byId("strip-quota:0"));
  const dim = byId("strip-disk:1").props.text_color;
  assert.ok(cpu.ink && cpu.ink !== dim, "cpu percent is not the muted grey");
  assert.equal(cpu.spark, cpu.ink, "the sparkline has the percent's colour");
  assert.equal(mem.bar, mem.ink);
  assert.equal(disk.bar, disk.ink);
  assert.equal(quota.bar, quota.ink);
  assert.equal(mem.ink, cpu.ink, "one green for all");
  assert.equal(head.kids[0].props.text_color, cpu.ink, "the level dot and word at ok are green");
  for (const id of ["strip-disk:1", "strip-quota:1"]) {
    const dash = walk(byId(id)).filter((e) => (e.kids ?? []).includes("—"));
    assert.equal(dash.length, 1);
    assert.equal(dash[0].props.text_color, dim, `${id}: the dash stays dim`);
  }
  const stale = walk(view({ stale: true }).render({})).find((e) => (e.kids ?? []).some((k) => typeof k === "string" && /no session measuring/.test(k)));
  assert.equal(stale.props.text_color, dim, "the stale line stays dim");
});
