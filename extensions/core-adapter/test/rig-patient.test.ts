// The shared rigs give every spawn at least 60 s. On a saturated machine the config CLI can pass the adapter's 10 s limit; the session then runs
// on the built-in defaults (`launchWait: "detach"`), and a rig configured with `launchWait: "block"` returns a launch at once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { detachedLaunchLine } from "../launchwait.ts";
import type { Spawner } from "../spawn.ts";
import { probeSpawner } from "./_probe-memo.ts";
import { patientSpawner } from "./_light-spawner.ts";
import { r11Rig } from "./_r11rig.ts";
import { world } from "./_r46world.ts";
import { asyncRig } from "./_script-async-rig.ts";

const input = { agent: "builder", task: "build it" };
const textOf = (res: unknown): string => ((res as { content?: { text: string }[] } | undefined)?.content ?? []).map((c) => c.text).join("\n");
const isMerged = (args: readonly string[]): boolean => args.some((a) => a.endsWith("foreman_config.py")) && args.includes("merged");

/** A machine on which the config CLI needs just under 60 s: a `merged` call with a shorter limit times out at once. `limits` collects the limit of each. */
function slowConfig(limits: number[] = []): Spawner {
  const real = probeSpawner();
  return async (command, args, options) => {
    if (!isMerged(args)) return real(command, args, options);
    limits.push(options.timeoutMs);
    return options.timeoutMs < 60_000 ? { code: null, stdout: "", stderr: "", timedOut: true } : real(command, args, options);
  };
}

test("rig patience: a config call that times out turns a held launch into the detach receipt", async (t) => {
  const limits: number[] = [];
  const r = await r11Rig(t, { launchWait: "block" }, { deps: { spawner: slowConfig(limits) } });
  assert.ok(limits.length > 0, "the session loaded its config through the spawner");
  const { id } = await r.launch(input);
  const res = await r.started(id, input, "run-t");
  assert.equal(textOf(res).split("\n").at(-1), detachedLaunchLine({ runId: "run-t", role: "builder", resultPath: null }));
});

test("rig patience: patientSpawner over the same slow config call keeps the launch held", async (t) => {
  const r = await r11Rig(t, { launchWait: "block" }, { deps: { spawner: patientSpawner(60_000, slowConfig()) } });
  const { id } = await r.launch(input);
  const held = r.started(id, input, "run-p");
  r.end({ runId: "run-p", agent: "builder", success: true, summary: "built", asyncDir: "/tmp/x/run-p" });
  assert.match(textOf(await held), /pi-foreman launch-wait: run run-p \(builder\) ended completed/);
  assert.equal(r.events("launch_wait")[0]?.outcome, "done");
});

const patient = (limits: number[]): void => {
  assert.ok(limits.length > 0, "the session loaded its config through the rig's default spawner");
  assert.ok(limits.every((ms) => ms >= 60_000), `config limits ${limits.join(", ")} ms, need at least 60000`);
};

test("rig patience: r11Rig's default spawner gives the config call at least 60 s", async (t) => {
  const limits: number[] = [];
  await r11Rig(t, {}, { baseSpawner: slowConfig(limits) });
  patient(limits);
});

test("rig patience: the r46 world's default spawner gives the config call at least 60 s", async (t) => {
  const limits: number[] = [];
  await world(t, { baseSpawner: slowConfig(limits) }).adapter();
  patient(limits);
});

test("rig patience: asyncRig's spawner gives the config call at least 60 s", async (t) => {
  const limits: number[] = [];
  await asyncRig(t, { baseSpawner: slowConfig(limits) });
  patient(limits);
});
