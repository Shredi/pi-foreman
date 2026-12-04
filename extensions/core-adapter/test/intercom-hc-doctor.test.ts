// intercomHcDoctor (intercomhc.ts): one relay start test per connected hc machine, with a fake spawner.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { intercomHcDoctor, remoteArgvProblem } from "../intercomhc.ts";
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

test("no line unless the transport is hc (no file, no crossMachine, herdr)", async () => {
  for (const cfg of [null, {}, { crossMachine: { transport: "herdr" } }]) {
    const r = rig(cfg, () => assert.fail("must not spawn"));
    try {
      assert.deepEqual(await intercomHcDoctor(r.dir, {}, r.spawner), []);
    } finally {
      r.done();
    }
  }
});

test("hc missing or failing: one WARN, no exec", async () => {
  const r = rig(HC, () => res({ code: null, error: new Error("spawn hc ENOENT") }));
  try {
    const out = await intercomHcDoctor(r.dir, {}, r.spawner);
    assert.equal(out.length, 1);
    assert.match(out[0], /^WARN .*hc machine ls --json.* failed \(spawn hc ENOENT\)/);
    assert.equal(r.calls.length, 1);
  } finally {
    r.done();
  }
});

test("an invalid remoteArgv is a FAIL naming the key and the rule, without any exec", async () => {
  const r = rig({ crossMachine: { transport: "hc", remoteArgv: ["-x"] } }, () => assert.fail("must not spawn"));
  try {
    const out = await intercomHcDoctor(r.dir, {}, r.spawner);
    assert.equal(out.length, 1);
    assert.match(out[0], /^FAIL crossMachine\.remoteArgv .*first word must not start with -/);
  } finally {
    r.done();
  }
});

test("spawn_failed from hc is a FAIL with the machine, hc's detail and the fix", async () => {
  const r = rig(HC, ls([up("peer")], () => res({ code: 1, stderr: JSON.stringify({ error: { kind: "spawn_failed", message: "cannot start pi-intercom on peer" } }) })));
  try {
    const out = await intercomHcDoctor(r.dir, {}, r.spawner);
    assert.equal(out.length, 1);
    assert.match(out[0], /^FAIL intercom relay on peer: hc: cannot start pi-intercom on peer; set crossMachine\.machines\.peer\.remoteArgv in .*config\.json to the value `foreman setup --intercom-hc` prints on peer$/);
  } finally {
    r.done();
  }
});

test("a timeout, a spawner timeout and garbage output are FAIL lines", async () => {
  const cases: SpawnResult[] = [envelope("", { timed_out: true, code: null }), res({ code: null, timedOut: true }), envelope("not json at all\n", { code: 1 }), res({ stdout: "garbage" })];
  for (const reply of cases) {
    const r = rig(HC, ls([up("peer")], () => reply));
    try {
      const out = await intercomHcDoctor(r.dir, {}, r.spawner);
      assert.match(out[0], /^FAIL intercom relay on peer: /);
    } finally {
      r.done();
    }
  }
});

test("ok:true is OK; ok:false is OK with the no-broker note", async () => {
  const okRig = rig(HC, ls([up("peer")], () => envelope(`${JSON.stringify({ ok: true, sessions: [] })}\n`)));
  const noBroker = rig(HC, ls([up("peer")], () => envelope(`${JSON.stringify({ ok: false, error: "no broker" })}\n`, { code: 1 })));
  try {
    assert.deepEqual(await intercomHcDoctor(okRig.dir, {}, okRig.spawner), ["OK   intercom relay on peer: started and answered"]);
    const out = await intercomHcDoctor(noBroker.dir, {}, noBroker.spawner);
    assert.match(out[0], /^OK   intercom relay on peer: started, but no Pi broker answered there/);
  } finally {
    okRig.done();
    noBroker.done();
  }
});

test("the exec command uses the configured argv, a 5 s hc timeout and list --json; own and non-up machines are skipped", async () => {
  const argv = ["C:/Program Files/nodejs/node.exe", "C:/x/relay.mjs"];
  const r = rig({ crossMachine: { transport: "hc", machineName: "me", remoteArgv: argv } }, ls([up("peer"), up("me"), { name: "down", state: "down" }], () => envelope('{"ok":true}\n')));
  try {
    await intercomHcDoctor(r.dir, {}, r.spawner);
    const execs = r.calls.filter((c) => c.args[0] === "exec");
    assert.equal(execs.length, 1);
    assert.deepEqual(execs[0].args, ["exec", "--on", "peer", "--timeout", "5", "-i", "--json", "--", ...argv, "list", "--json"]);
  } finally {
    r.done();
  }
});

test("the default argv is pi-intercom when none is configured", async () => {
  const r = rig(HC, ls([up("peer")], () => envelope('{"ok":true}\n')));
  try {
    await intercomHcDoctor(r.dir, {}, r.spawner);
    assert.deepEqual(r.calls.find((c) => c.args[0] === "exec")!.args.slice(7), ["--", "pi-intercom", "list", "--json"]);
  } finally {
    r.done();
  }
});

test("more than 8 connected machines: 8 are tested and one INFO names the rest", async () => {
  const rows = Array.from({ length: 10 }, (_, n) => up(`m${n}`));
  const r = rig(HC, ls(rows, () => envelope('{"ok":true}\n')));
  try {
    const out = await intercomHcDoctor(r.dir, {}, r.spawner);
    assert.equal(r.calls.filter((c) => c.args[0] === "exec").length, 8);
    assert.equal(out.filter((l) => l.startsWith("OK")).length, 8);
    assert.match(out[out.length - 1], /^INFO .*2 more connected machines not tested/);
  } finally {
    r.done();
  }
});

test("HC_BIN beats crossMachine.hcBin, which beats hc", async () => {
  const cfg = { crossMachine: { transport: "hc", hcBin: "/cfg/hc" } };
  const a = rig(cfg, ls([], () => res()));
  const b = rig(cfg, ls([], () => res()));
  const c = rig(HC, ls([], () => res()));
  try {
    await intercomHcDoctor(a.dir, { HC_BIN: "/env/hc" }, a.spawner);
    await intercomHcDoctor(b.dir, {}, b.spawner);
    await intercomHcDoctor(c.dir, {}, c.spawner);
    assert.equal(a.calls[0].cmd, "/env/hc");
    assert.equal(b.calls[0].cmd, "/cfg/hc");
    assert.equal(c.calls[0].cmd, "hc");
  } finally {
    a.done();
    b.done();
    c.done();
  }
});

test("the machines are tested in parallel", async () => {
  const delay = 150;
  const r = rig(HC, ls([up("a"), up("b"), up("c"), up("d")], () => res()));
  const slow: Spawner = async (cmd, args, o) => {
    if (args[0] === "exec") {
      await new Promise((resolve) => setTimeout(resolve, delay));
      return envelope('{"ok":true}\n');
    }
    return r.spawner(cmd, args, o);
  };
  try {
    const t0 = Date.now();
    const out = await intercomHcDoctor(r.dir, {}, slow);
    assert.equal(out.length, 4);
    assert.ok(Date.now() - t0 < delay * 3, "four 150 ms calls must overlap");
  } finally {
    r.done();
  }
});

test("remoteArgvProblem follows pi-intercom's rule", () => {
  assert.equal(remoteArgvProblem(["C:/Program Files/nodejs/node.exe", "x.mjs"]), undefined);
  assert.ok(remoteArgvProblem([]));
  assert.ok(remoteArgvProblem(Array(9).fill("a")));
  assert.ok(remoteArgvProblem(["a;b"]));
  assert.ok(remoteArgvProblem(["  "]));
  assert.ok(remoteArgvProblem("pi-intercom"));
});

test("a connected machine (hc state connected, as the real hc reports it) is tested", async () => {
  const r = rig(HC, ls([{ name: "peer", state: "connected" }], () => envelope('{"ok":true}\n')));
  try {
    assert.deepEqual(await intercomHcDoctor(r.dir, {}, r.spawner), ["OK   intercom relay on peer: started and answered"]);
    assert.equal(r.calls.filter((c) => c.args[0] === "exec").length, 1);
  } finally {
    r.done();
  }
});

test("a pretty-printed multi-line ok:true reply (what pi-intercom list --json prints) is OK", async () => {
  const pretty = `${JSON.stringify({ ok: true, sessions: [] }, null, 2)}\n`;
  const r = rig(HC, ls([up("peer")], () => envelope(pretty)));
  try {
    assert.deepEqual(await intercomHcDoctor(r.dir, {}, r.spawner), ["OK   intercom relay on peer: started and answered"]);
  } finally {
    r.done();
  }
});

test("a pretty-printed multi-line ok:false reply is OK with the no-broker note", async () => {
  const pretty = `${JSON.stringify({ ok: false, error: "no broker" }, null, 2)}\n`;
  const r = rig(HC, ls([up("peer")], () => envelope(pretty, { code: 1 })));
  try {
    const out = await intercomHcDoctor(r.dir, {}, r.spawner);
    assert.match(out[0], /^OK   intercom relay on peer: started, but no Pi broker answered there/);
  } finally {
    r.done();
  }
});

test("a reply with a non-JSON line before the last JSON line still parses through the last-line fallback", async () => {
  const r = rig(HC, ls([up("peer")], () => envelope("a warning line\n{\"ok\":true}\n")));
  try {
    assert.deepEqual(await intercomHcDoctor(r.dir, {}, r.spawner), ["OK   intercom relay on peer: started and answered"]);
  } finally {
    r.done();
  }
});
