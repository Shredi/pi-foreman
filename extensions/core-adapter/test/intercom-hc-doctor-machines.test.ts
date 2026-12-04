// intercomHcDoctor: crossMachine.machines.<name>.remoteArgv first, then the single remoteArgv, then pi-intercom.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { intercomHcDoctor } from "../intercomhc.ts";
import type { SpawnResult, Spawner } from "../spawn.ts";

const res = (over: Partial<SpawnResult> = {}): SpawnResult => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...over });
const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");
const envelope = (stdout: string, over: Record<string, unknown> = {}): SpawnResult =>
  res({ stdout: JSON.stringify({ code: 0, stdout: b64(stdout), stderr: "", timed_out: false, ...over }) });
const machines = (rows: unknown[]): SpawnResult => res({ stdout: JSON.stringify({ machines: rows }) });
const up = (name: string) => ({ name, state: "up" });

interface Call { cmd: string; args: string[] }

function rig(config: object | null, handler: (c: Call) => SpawnResult | Promise<SpawnResult>) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-hcdoc-")));
  if (config !== null) {
    fs.mkdirSync(path.join(dir, "intercom"), { recursive: true });
    fs.writeFileSync(path.join(dir, "intercom", "config.json"), JSON.stringify(config));
  }
  const calls: Call[] = [];
  const spawner: Spawner = async (cmd, args) => {
    const c = { cmd, args };
    calls.push(c);
    return handler(c);
  };
  return { dir, calls, spawner, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const HC = { crossMachine: { transport: "hc", machineName: "me" } };
const ls = (rows: unknown[], exec: (c: Call) => SpawnResult) => (c: Call) => (c.args[0] === "machine" ? machines(rows) : exec(c));

const ok = () => envelope('{"ok":true}\n');
const execArgs = (r: { calls: Call[] }, on: string) => r.calls.find((c) => c.args[0] === "exec" && c.args[2] === on)!.args;

test("the per-machine entry wins; other machines use the single value, then pi-intercom", async () => {
  const win = ["C:/Program Files/nodejs/node.exe", "C:/x/relay.mjs"];
  const r = rig({ crossMachine: { transport: "hc", machineName: "me", remoteArgv: ["single"], machines: { winbox: { remoteArgv: win } } } }, ls([up("winbox"), up("peer")], ok));
  const plain = rig({ crossMachine: { transport: "hc", machineName: "me", machines: { winbox: { remoteArgv: win } } } }, ls([up("peer")], ok));
  try {
    await intercomHcDoctor(r.dir, {}, r.spawner);
    assert.deepEqual(execArgs(r, "winbox").slice(7), ["--", ...win, "list", "--json"]);
    assert.deepEqual(execArgs(r, "peer").slice(7), ["--", "single", "list", "--json"]);
    await intercomHcDoctor(plain.dir, {}, plain.spawner);
    assert.deepEqual(execArgs(plain, "peer").slice(7), ["--", "pi-intercom", "list", "--json"]);
  } finally {
    r.done();
    plain.done();
  }
});

test("a bad per-machine entry is a FAIL naming the per-machine key, without exec for that machine", async () => {
  const r = rig({ crossMachine: { transport: "hc", machineName: "me", machines: { peer: { remoteArgv: ["-x"] } } } }, ls([up("peer")], () => assert.fail("must not exec")));
  try {
    const out = await intercomHcDoctor(r.dir, {}, r.spawner);
    assert.equal(out.length, 1);
    assert.match(out[0], /^FAIL crossMachine\.machines\.peer\.remoteArgv .*first word must not start with -/);
  } finally {
    r.done();
  }
});

test("a failing start names the per-machine key in the hint", async () => {
  const r = rig(HC, ls([up("peer")], () => envelope("", { code: 1, stderr: b64("hc: cannot start pi-intercom: program not found") })));
  try {
    const out = await intercomHcDoctor(r.dir, {}, r.spawner);
    assert.match(out[0], /^FAIL intercom relay on peer: .*; set crossMachine\.machines\.peer\.remoteArgv in .*config\.json to the value/);
  } finally {
    r.done();
  }
});

for (const [label, machinesValue, key] of [
  ["a reserved name", JSON.parse('{"constructor":{"remoteArgv":["x"]}}'), "constructor"],
  ["an @ in the name", { "a@b": { remoteArgv: ["x"] } }, "a@b"],
  ["an empty name", { "": { remoteArgv: ["x"] } }, '""'],
  ["an entry without remoteArgv", { gone: {} }, "crossMachine.machines.gone.remoteArgv"],
  ["an invalid remoteArgv on a machine that is not connected", { gone: { remoteArgv: ["-x"] } }, "crossMachine.machines.gone.remoteArgv"],
  ["a machines value that is not an object", ["x"], "crossMachine.machines"],
] as const) {
  test(`doctor FAILs naming the key for ${label}`, async () => {
    const r = rig({ crossMachine: { ...HC.crossMachine, machines: machinesValue } }, ls([up("alpha")], ok));
    try {
      const lines = await intercomHcDoctor(r.dir, {}, r.spawner);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /^FAIL /);
      assert.ok(lines[0].includes(key), lines[0]);
      assert.equal(r.calls.length, 0);
    } finally {
      r.done();
    }
  });
}
