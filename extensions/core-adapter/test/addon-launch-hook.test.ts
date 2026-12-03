// The add-on API through the real adapter hooks: a before-launch refusal records nothing, a failing hook blocks, builder risk reaches the [pre-pr] hook after a reload.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { r11Rig } from "./_r11rig.ts";
import { ADDON_KEY, builderRiskFile, type AddonApi, type BeforeLaunchInfo } from "../addon.ts";

const api = () => (globalThis as unknown as Record<symbol, AddonApi>)[ADDON_KEY];
type Counts = { get?: (id: string) => { builders: number; pendingLaunches: number; launches: number } | undefined };
const composite = { tasks: [{ agent: "builder", task: "a" }, { agent: "builder", task: "b" }] };

test("the add-on object is set by the adapter with api 1 and the four features; the core claim is unchanged", async (t) => {
  await r11Rig(t);
  assert.equal(api().api, 1);
  assert.deepEqual(api().features, ["beforeLaunch", "prHeadChanged", "prLabel", "reviewState"]);
  assert.deepEqual(Object.keys((globalThis as unknown as Record<symbol, object>)[Symbol.for("pi-foreman.core.v1")]), ["version", "pkgRoot", "api"]);
});

test("a composite launch blocked by the hook leaves no builder count, launch record, pending launch or ladder entry", async (t) => {
  const view: Counts = {};
  const rig = await r11Rig(t, {}, { deps: { sessionView: view } });
  const seen: BeforeLaunchInfo[] = [];
  const off = api().onBeforeLaunch((i) => (seen.push(i), { block: "frozen" }));
  const before = rig.trace().length;
  const { res } = await rig.launch(composite);
  const c = view.get!(rig.sessionId);
  assert.ok(!c || (c.builders === 0 && c.pendingLaunches === 0 && c.launches === 0), "no builder count, pending launch or launch record");
  assert.equal(res?.block, true);
  assert.match(res?.reason ?? "", /blocked by an add-on: frozen/);
  assert.deepEqual(seen[0].tasks.map((x) => x.agent), ["builder", "builder"]);
  const added = rig.trace().slice(before).map((r) => r.event);
  for (const e of ["launch_entry", "role_launch", "launch_sizing", "roots_block"]) assert.ok(!added.includes(e), e);
  assert.ok(added.includes("launch_refused"));
  assert.equal(fs.existsSync(builderRiskFile(path.join(rig.agentDir, "pi-foreman", "state"), rig.sessionId)), false);
  off();
  const ok = await rig.launch({ agent: "builder", task: "go" });
  assert.equal(ok.res?.block, undefined, "after the unsubscribe the same kind of launch goes through");
  const live = rig.trace().slice(before).map((r) => r.event);
  assert.ok(live.length > added.length, "an allowed launch is traced, so the blocked one's silence is real");
});

test("a hook that throws blocks the launch with addon_error", async (t) => {
  const rig = await r11Rig(t);
  api().onBeforeLaunch(() => { throw new Error("boom"); });
  const { res } = await rig.launch({ agent: "builder", task: "go" });
  assert.equal(res?.block, true);
  assert.match(res?.reason ?? "", /addon_error.*boom/);
});

test("a misplaced options field is seen at the top level of the hook's payload", async (t) => {
  const rig = await r11Rig(t);
  let got: BeforeLaunchInfo | undefined;
  api().onBeforeLaunch((i) => void (got = i));
  await rig.launch({ agent: "builder", task: "go", options: { risk: ["security"] } });
  assert.equal(got?.agent, "builder");
  assert.deepEqual(got?.risk, ["security"]);
  assert.equal(got?.sessionId, rig.sessionId);
});

test("builder risk is kept per checkout and a [pre-pr] launch after a reload gets the union with its own field", async (t) => {
  const rig = await r11Rig(t);
  await rig.launch({ agent: "builder", task: "go", risk: ["guard"] });
  const file = builderRiskFile(path.join(rig.agentDir, "pi-foreman", "state"), rig.sessionId);
  assert.ok(fs.existsSync(file), "the builder tags are on disk");
  await rig.restart();
  let got: BeforeLaunchInfo | undefined;
  api().onBeforeLaunch((i) => void (got = i));
  await rig.launch({ agent: "reviewer", task: "[pre-pr] check", risk: ["parser"] });
  assert.equal(got?.occasion, "pre-pr");
  assert.deepEqual(got?.risk, ["guard", "parser"]);
});

test("prLabel and reviewState: an unknown session gives no_session and null", async (t) => {
  const rig = await r11Rig(t);
  assert.deepEqual(await api().prLabel({ sessionId: "nope", cwd: rig.project, repo: "a/b", number: 1, label: "x", on: true }), { ok: false, reason: "no_session" });
  assert.equal(await api().reviewState({ sessionId: "nope", cwd: rig.project }), null);
  assert.equal(await api().reviewState({ sessionId: rig.sessionId, cwd: rig.project }), null);
});

test("a blocked launch leaves the builder budget and pending launches untouched: the next allowed launch is the first one", async (t) => {
  const rig = await r11Rig(t);
  const off = api().onBeforeLaunch(() => ({ block: "no" }));
  for (let i = 0; i < 5; i++) assert.equal((await rig.launch(composite)).res?.block, true);
  off();
  const b = rig.trace().length;
  const ok = await rig.launch({ agent: "builder", task: "go" });
  assert.equal(ok.res?.block, undefined);
  assert.equal(rig.trace().slice(b).filter((r) => r.event === "launch_refused").length, 0);
});

test("a resume of a builder run goes through the hooks with the stored role; blocked, it leaves no builder count, pending launch or launch record", async (t) => {
  const view: Counts = {};
  const rig = await r11Rig(t, {}, { deps: { sessionView: view } });
  const first = { agent: "builder", task: "go" };
  const l = await rig.launch(first);
  await rig.started(l.id, first, "run-b1");
  const read = () => view.get!(rig.sessionId)!;
  const base = read();
  const seen: BeforeLaunchInfo[] = [];
  let answer: { block: string } | undefined = { block: "frozen" };
  const off = api().onBeforeLaunch((i) => (seen.push(i), answer));
  const resume = { action: "resume", id: "run-b1", message: "again" };
  const blocked = await rig.launch(resume);
  assert.equal(blocked.res?.block, true);
  assert.match(blocked.res?.reason ?? "", /blocked by an add-on: frozen/);
  assert.equal(seen.at(-1)?.agent, "builder");
  assert.equal(seen.at(-1)?.resume, true);
  assert.equal(seen.at(-1)?.runId, "run-b1");
  assert.deepEqual(read(), base, "a blocked resume records nothing");
  answer = undefined;
  const ok = await rig.launch(resume);
  assert.equal(ok.res?.block, undefined, String(ok.res?.reason));
  assert.equal(read().builders, base.builders + 1, "an allowed resume counts as a builder");
  const n = seen.length;
  assert.equal((await rig.launch({ action: "status" })).res?.block, undefined);
  assert.equal(seen.length, n, "a status call is not hooked");
  off();
});

test("a resume whose run is unknown still calls the hooks, with no agent", async (t) => {
  const rig = await r11Rig(t);
  const seen: BeforeLaunchInfo[] = [];
  api().onBeforeLaunch((i) => (seen.push(i), { block: "no" }));
  const { res } = await rig.launch({ action: "resume", id: "run-nope" });
  assert.equal(res?.block, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].agent, undefined);
  assert.equal(seen[0].runId, "run-nope");
});

test("a hook answering an empty block refuses the launch through the adapter", async (t) => {
  const rig = await r11Rig(t);
  const off = api().onBeforeLaunch(() => ({ block: "" }));
  const { res } = await rig.launch({ agent: "builder", task: "go" });
  assert.equal(res?.block, true);
  assert.match(res?.reason ?? "", /addon refused the launch/);
  off();
});

test("a steer is hooked with the stored role and a blocked one records nothing", async (t) => {
  const view: Counts = {};
  const rig = await r11Rig(t, {}, { deps: { sessionView: view } });
  const first = { agent: "builder", task: "go" };
  const l = await rig.launch(first);
  await rig.started(l.id, first, "run-s1");
  const base = { ...view.get!(rig.sessionId)! };
  const seen: BeforeLaunchInfo[] = [];
  api().onBeforeLaunch((i) => (seen.push(i), { block: "frozen" }));
  const r = await rig.launch({ action: "steer", id: "run-s1", message: "x" });
  assert.equal(r.res?.block, true);
  assert.equal(seen.at(-1)?.action, "steer");
  assert.equal(seen.at(-1)?.runId, "run-s1");
  assert.equal(seen.at(-1)?.agent, "builder");
  assert.deepEqual(view.get!(rig.sessionId), base, "a blocked steer records nothing");
});

test("an empty tasks or chain list, or tasks: [{}], with or without agent still goes through the hooks", async (t) => {
  const rig = await r11Rig(t);
  const seen: BeforeLaunchInfo[] = [];
  api().onBeforeLaunch((i) => (seen.push(i), { block: "no" }));
  for (const input of [{ agent: "builder", task: "x", tasks: [] }, { chain: [] }, { tasks: [{}] }, { tasks: [] }]) {
    assert.equal((await rig.launch(input)).res?.block, true, JSON.stringify(input));
  }
  assert.equal(seen.length, 4);
});

test("a launch with parts blocked by the hook writes no parts.json; the same launch allowed writes it", async (t) => {
  const rig = await r11Rig(t);
  const partsFiles = (): string[] => {
    const out: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(d, e.name));
        else if (e.name === "parts.json") out.push(path.join(d, e.name));
      }
    };
    walk(rig.agentDir);
    return out;
  };
  const off = api().onBeforeLaunch(() => ({ block: "frozen" }));
  const { res } = await rig.launch({ agent: "builder", task: "part 1, part 2", parts: 2 });
  assert.equal(res?.block, true);
  assert.deepEqual(partsFiles(), [], "a blocked launch leaves no parts.json (and no tool_result, so no parts route entry)");
  off();
  const ok = await rig.launch({ agent: "builder", task: "part 1, part 2", parts: 2 });
  assert.equal(ok.res?.block, undefined, String(ok.res?.reason));
  assert.equal(partsFiles().length, 1, "the allowed launch writes parts.json");
});
