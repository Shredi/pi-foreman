// Render cost of the Agents view with many agents, and whether render can leave `renderOpen` set (D292).
// Prints, for 10 / 25 / 50 / 100 agents (each joined to a radar session with three PR dots, a quarter of them working with a child run):
// elements drawn, the median and slowest of 20 renders in ms, and what the next tick's render notice says (it fires only when a render
// threw, or a PR part fell back, since the last tick: render is synchronous, so an overrun alone leaves `renderOpen` clear).
// Usage: node bench.agents.mjs [--main <path to a main.js>]  (that folder must hold model.js, sample.mjs and the stubs)
import { register } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { parseRadarDoc, buildTree } = await import("./model.js");
const { sess, run } = await import("./fixtures.mjs");

const at = process.argv.indexOf("--main");
const mainPath = at > 0 ? path.resolve(process.argv[at + 1]) : fileURLToPath(new URL("./main.js", import.meta.url));
const { default: Mod } = await import(pathToFileURL(mainPath).href);

const RUNS = 20;
const SHAPES = [10, 25, 50, 100];

function world(n) {
  const roots = [];
  const agents = [];
  const terminals = [];
  const openPrs = [];
  for (let i = 0; i < n; i++) {
    const working = i % 4 === 0;
    const dots = [0, 1, 2].map((k) => ({ n: 1000 + i * 3 + k, state: k === 0 ? "fail" : "ok", label: `#${1000 + i * 3 + k}`, src: "pr", url: `https://example.test/acme/app${i % 9}/pull/${1000 + i * 3 + k}` }));
    for (const d of dots) openPrs.push({ repo: `acme/app${i % 9}`, number: d.n, title: `Change ${d.n}`, url: d.url, state: "open", author: "octo", headRefName: `feat/${d.n}`, baseRefName: "main", mergeable: "MERGEABLE", bodyText: "A short description.", checks: [{ n: "test", state: d.state }] });
    roots.push(sess(`s${i}`, `session-${i}`, { pid: 100 + i, state: working ? "working" : "idle", sym: working ? "working" : "idle", dots, age_s: 60 + i }, working ? [run(`r${i}`, "builder")] : []));
    agents.push({ address: `t${i}`, pane: `p${i}`, space: 1 + (i % 4), space_name: `space-${i % 4}`, status: working ? "working" : "idle", focused: false, app: "pi", program: { name: "pi" } });
    terminals.push({ address: `t${i}`, state: "live", foreground: { pid: 100 + i } });
  }
  return { roots, agents, terminals, openPrs };
}

function mod(w) {
  stubs.world.agents = w.agents;
  stubs.world.terminals = w.terminals;
  stubs.world.notices = [];
  const d = parseRadarDoc(JSON.stringify({ v: 1, openPrsAt: new Date().toISOString(), roots: w.roots, openPrs: w.openPrs }));
  const m = Object.create(Mod.prototype);
  m.changed = {}; m.feed = []; m.folded = new Set(); m.vp = { width: 400, height: 900 };
  m.radar = new Map([["local", { ok: true, tree: buildTree(d.nodes), tried: Date.now(), openPrs: d.openPrs, openPrsAt: Date.now() }]]);
  m.busy = new Map(); m.recs = new Map(); m.childPi = new Set(); m.poll = () => {};
  return m;
}

const count = (root) => {
  const seen = new Set();
  const visit = (el) => {
    if (!el || typeof el !== "object" || seen.has(el)) return;
    seen.add(el);
    el.kids?.forEach(visit);
    visit(el.contentEl);
    if (el.kind === "HoverCard") visit(el.props.trigger);
  };
  visit(root);
  return seen.size;
};

console.log(`main: ${mainPath}`);
console.log("| agents | elements | median ms | slowest ms | notice after the renders |");
console.log("|---:|---:|---:|---:|---|");
for (const n of SHAPES) {
  const m = mod(world(n));
  let tree = m.render({}); // warm-up
  m.renderNotice();
  const times = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    tree = m.render({});
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  m.renderNotice();
  const notice = stubs.world.notices.length ? "fired" : "none";
  console.log(`| ${n} | ${count(tree)} | ${times[Math.floor(RUNS / 2)].toFixed(1)} | ${times[RUNS - 1].toFixed(1)} | ${notice} |`);
}
