import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stubs-hooks.mjs", import.meta.url);
const stubs = await import("./stubs.mjs");
const { default: Mod } = await import("./main.js");
const { world } = stubs;

// The package update lines under the Agents title (docs/herdr.md "Package updates") and their button.
const npm = { name: "pi-foreman", installed: "0.2.0", latest: "0.3.0" };
const other = { name: "@acme/tools", installed: "1.0.0", latest: "1.1.0" };
const half = { name: "pi-foreman", interrupted: true, undoLine: 'sh "/a/run/update-x.sh" undo' };
const START = { cwd: "/a/pi-foreman/updates/pi-foreman-0a1b2c-20270102T030405Z", argv: ["/n/node", "/p/cli.js", "go"], env: { PATH: "/x", PI_CODING_AGENT_DIR: "/a" } };

const walk = (el, out = []) => {
  if (!el || typeof el !== "object") return out;
  out.push(el);
  el.kids?.forEach((k) => walk(k, out));
  if (el.contentEl) walk(el.contentEl, out);
  return out;
};
const texts = (root) => walk(root).flatMap((e) => (e.kids ?? []).filter((k) => typeof k === "string"));
const buttons = (root) => walk(root).filter((e) => String(e.props.id ?? "").startsWith("hand-over:"));

function mod(records, over = {}) {
  Object.assign(world, { agents: [], terminals: [], spaces: [], execCalls: [], notices: [], platform: "macos", checking: false, execFn: null });
  const m = Object.create(Mod.prototype);
  Object.assign(m, { view: "sidebar", changed: {}, feed: [], folded: new Set(), busy: new Map(), recs: new Map(), childPi: new Set(), pressed: new Map(), poll() {} }, over);
  m.radar = new Map(Object.entries(records).map(([k, r]) => [k, { ok: true, tree: [], openPrs: [], tried: Date.now(), ...r }]));
  return m;
}
const click = async (button) => {
  const tasks = [];
  const cx = { notify() {}, stop_propagation() {}, sleep: () => new Promise(() => {}), spawn: (f) => tasks.push(f(cx)) };
  button.props.on_click(null, cx);
  await Promise.all(tasks);
};
const answer = (handOver, run = { code: 0, stdout: "{}" }) => (cmd, args) => (args[0] === "update-check" ? handOver : run);
const good = { code: 0, stdout: JSON.stringify(START) };

test("one line per local package, each with its button; no line for a radar without the fields", () => {
  const root = mod({ local: { updates: [npm, other] } }).render({});
  assert.ok(texts(root).includes("Update: pi-foreman 0.3.0 (installed 0.2.0)"));
  assert.ok(texts(root).includes("Update: @acme/tools 1.1.0 (installed 1.0.0)"));
  assert.deepEqual(buttons(root).map((b) => b.kids), [["Hand to agent"], ["Hand to agent"]]);
  assert.ok(!texts(root).includes("This computer"), "one machine: no heading");
  assert.ok(!texts(mod({ local: {} }).render({})).some((x) => x.startsWith("Update")));
});

test("remote lines stand under their machine and have no button", () => {
  const root = mod({ local: { updates: [npm] }, box1: { updates: [other] } }).render({});
  const t = texts(root);
  assert.ok(t.indexOf("This computer") < t.indexOf("box1") && t.includes("This computer"));
  assert.deepEqual(buttons(root).map((b) => b.props.id), ["hand-over:pi-foreman"]);
});

test("updatesBlocked hides every local button; a stopped run shows its text and undo line", () => {
  const root = mod({ local: { updates: [half, other], updatesBlocked: true } }).render({});
  assert.equal(buttons(root).length, 0);
  assert.ok(texts(root).includes("update of pi-foreman stopped halfway"));
  assert.ok(texts(root).includes(`Close Pi and run: ${half.undoLine}`));
  assert.ok(texts(root).includes("Update: @acme/tools 1.1.0 (installed 1.0.0)"));
});

test("the button runs the hand-over and then hc run with the printed argv", async () => {
  const m = mod({ local: { updates: [npm] } });
  world.execFn = answer(good);
  await click(buttons(m.render({}))[0]);
  assert.deepEqual(world.execCalls.map((c) => c[1].slice(0, 5)), [["update-check", "--packages", "--hand-over", "pi-foreman", "--json"], ["run", "--json", "--bg", "--no-notify", "--keep"]]);
  assert.deepEqual(world.execCalls[1][1].slice(-5), ["PATH=/x", "PI_CODING_AGENT_DIR=/a", ...START.argv]);
  assert.equal(world.notices.length, 0);
  assert.ok(!m.handing, "free for the next start");
});

test("a second click while a start runs starts nothing", async () => {
  const m = mod({ local: { updates: [npm, other] } });
  let release;
  world.execFn = () => new Promise((r) => { release = () => r({ code: 1, stdout: '{"error":"no"}' }); });
  const [a, b] = buttons(m.render({}));
  const first = click(a);
  await click(a);
  await click(b);
  assert.equal(world.execCalls.length, 1);
  assert.deepEqual(buttons(m.render({})).map((e) => e.kids[0]), ["Starting …", "Hand to agent"]);
  release();
  await first;
});

test("nothing starts while checking() is true or in the sample view", async () => {
  const m = mod({ local: { updates: [npm] } });
  const [b] = buttons(m.render({}));
  world.checking = true;
  await click(b);
  world.checking = false;
  m.sample = true;
  await click(b);
  assert.equal(world.execCalls.length, 0);
});

test("a refused hand-over, a failed hc run and a missing program each raise one notice", async () => {
  for (const [fn, body, calls] of [
    [answer({ code: 1, stdout: '{"error":"an update is running"}' }), /^an update is running$/, 1],
    [answer(good, { code: 1, stdout: "", stderr: "name taken\n" }), /name taken/, 2],
    [() => { throw new Error("no such program"); }, /no such program/, 1],
  ]) {
    const m = mod({ local: { updates: [npm] } });
    world.execFn = fn;
    await click(buttons(m.render({}))[0]);
    assert.equal(world.execCalls.length, calls);
    assert.equal(world.notices.length, 1);
    assert.equal(world.notices[0].title, "Could not start the update of pi-foreman");
    assert.match(world.notices[0].body, body);
    assert.ok(!m.handing);
  }
});

test("on Windows the button shows the printed command in a notice and starts nothing", async () => {
  const m = mod({ local: { updates: [npm] } });
  world.platform = "windows";
  world.execFn = () => ({ code: 0, stdout: 'cd /d "C:\\a" && x\r\n' });
  await click(buttons(m.render({}))[0]);
  assert.deepEqual(world.execCalls.map((c) => c[1]), [["update-check", "--packages", "--hand-over", "pi-foreman"]]);
  assert.equal(world.notices.length, 1);
  assert.equal(world.notices[0].body, 'cd /d "C:\\a" && x');
});

test("the live poll stores both fields in its record, and a change of them redraws", async () => {
  const m = mod({});
  delete m.poll;
  Object.assign(m, { machines: () => [null], pollRecords() {}, pollShows() {}, planBlockNotice() {}, pruneShared() {}, renderNotice() {} });
  let updates = [npm];
  world.execFn = () => ({ code: 0, stdout: JSON.stringify({ v: 1, roots: [], updates, updatesBlocked: updates.length === 0 }) });
  let drawn = 0;
  const poll = async () => {
    const tasks = [];
    const cx = { notify() { drawn++; }, sleep: () => new Promise(() => {}), spawn: (f) => tasks.push(f(cx)) };
    m.radar.delete("local"); // due again
    m.poll(cx);
    await Promise.all(tasks);
  };
  await poll();
  assert.deepEqual(m.radar.get("local").updates, [npm]);
  assert.equal(m.radar.get("local").updatesBlocked, false);
  const before = drawn;
  await poll();
  assert.equal(drawn, before, "same answer: no redraw");
  updates = [];
  await poll();
  assert.equal(m.radar.get("local").updatesBlocked, true);
  assert.ok(drawn > before);
});
