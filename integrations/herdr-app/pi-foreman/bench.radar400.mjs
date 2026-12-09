// Cost of one radar poll answer that holds 15 sessions and 400 ended runs (D349), against the same answer without the runs.
// Prints, per shape, the median ms of: parseRadarDoc, radarKey + sessionsKey, and one render of the mod.
// Budget (printed, not a CI gate): radarKey + sessionsKey under 2 ms per poll on a developer machine.
// Usage: node bench.radar400.mjs [--main <path to a main.js>]  (that folder must hold model.js, fixtures.mjs and the stubs)
import { register } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { parseRadarDoc, buildTree, radarKey, sessionsKey } = await import("./model.js");
const { sess, run } = await import("./fixtures.mjs");

const at = process.argv.indexOf("--main");
const mainPath = at > 0 ? path.resolve(process.argv[at + 1]) : fileURLToPath(new URL("./main.js", import.meta.url));
const { default: Mod } = await import(pathToFileURL(mainPath).href);

const WARMUP = 50;
const BATCH = 200;
const SAMPLES = 9;
const BUDGET_MS = 2;
const SESSIONS = 15;

export function docText(ended) {
  const roots = [];
  for (let i = 0; i < SESSIONS; i++) {
    const kids = [run(`live${i}`, "builder")];
    for (let k = 0; k < ended / SESSIONS; k++) kids.push(run(`r${i}-${k}`, "builder", { state: "done", ended_s: 3600 + k }));
    roots.push(sess(`s${i}`, `session-${i}`, { pid: 100 + i, state: "working", sym: "working" }, kids));
  }
  return JSON.stringify({ v: 1, openPrsAt: new Date().toISOString(), roots, openPrs: [] });
}

/** Median over SAMPLES batches of BATCH calls, in ms per call, after WARMUP calls. */
export function median(fn) {
  for (let i = 0; i < WARMUP; i++) fn();
  const per = [];
  for (let s = 0; s < SAMPLES; s++) {
    const t0 = performance.now();
    for (let i = 0; i < BATCH; i++) fn();
    per.push((performance.now() - t0) / BATCH);
  }
  per.sort((a, b) => a - b);
  return per[SAMPLES >> 1];
}

function mod(d) {
  stubs.world.agents = [];
  stubs.world.terminals = [];
  for (let i = 0; i < SESSIONS; i++) {
    stubs.world.agents.push({ address: `t${i}`, pane: `p${i}`, space: 1, space_name: "space", status: "working", focused: false, app: "pi", program: { name: "pi" } });
    stubs.world.terminals.push({ address: `t${i}`, state: "live", foreground: { pid: 100 + i } });
  }
  stubs.world.notices = [];
  const m = Object.create(Mod.prototype);
  m.changed = {}; m.feed = []; m.folded = new Set(); m.vp = { width: 400, height: 900 };
  m.radar = new Map([["local", { ok: true, tree: buildTree(d.nodes), nodes: d.nodes, tried: Date.now(), openPrs: d.openPrs, openPrsAt: Date.now() }]]);
  m.busy = new Map(); m.recs = new Map(); m.childPi = new Set(); m.poll = () => {};
  return m;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  console.log(`main: ${mainPath}`);
  console.log("| ended runs | parse ms | keys ms | render ms |");
  console.log("|---:|---:|---:|---:|");
  for (const ended of [0, 400]) {
    const text = docText(ended);
    const d = parseRadarDoc(text);
    const rec = { ok: true, nodes: d.nodes, openPrs: d.openPrs, openPrsAt: "t" };
    const m = mod(d);
    const parse = median(() => parseRadarDoc(text));
    const keys = median(() => { radarKey(rec); sessionsKey(rec); });
    const render = median(() => m.render({}));
    console.log(`| ${ended} | ${parse.toFixed(3)} | ${keys.toFixed(3)} | ${render.toFixed(3)} |`);
  }
  console.log(`budget: radarKey + sessionsKey under ${BUDGET_MS} ms per poll (printed, not a gate)`);
}
