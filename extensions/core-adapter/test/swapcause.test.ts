import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { pressureLines } from "../doctorlines.ts";
import { PressureSampler, pressurePath } from "../pressure.ts";
import type { Spawner } from "../spawn.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const moduleOf = () => import("../swapcause.ts");
type Top = NonNullable<Awaited<ReturnType<(Awaited<ReturnType<typeof moduleOf>>)["collectSwapUsers"]>>>;
const users = (name = "Clover"): Top => [{ name, count: 1, memMB: 100, residentMB: 80, swappedMB: 20 }];
const time = (sec: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, sec)).toISOString().replace(".000", "");
const text = (swap: number | null, sec: number) => JSON.stringify({ at: time(sec), host: { swapUsedMB: swap, totalMemMB: 10000, freeMemMB: 1000 } });

async function rig(t: TestContext, measure = async (): Promise<Top | null> => users()) {
  const { recordSwapCause, swapCausePath, readSwapCauses } = await moduleOf();
  const dir = mkTestTmp("pf-swap-reasons-");
  t.after(() => rmTestTmp(dir));
  const pressure = pressurePath(dir);
  const file = swapCausePath(pressure);
  return { file, pressure, record: (swap: number | null, sec: number, signal?: AbortSignal) => recordSwapCause(pressure, text(swap, sec), signal, measure),
    read: () => readSwapCauses(pressure), records: () => readSwapCauses(pressure).records };
}

const expectBands = (records: { band: string }[], expected: string[]) => assert.deepEqual(records.map((r) => r.band), expected);

test("one record per rising edge; unknown leaves the band, re-arm strictly below 80%, bound of 20", async (t) => {
  const r = await rig(t);
  for (const [i, swap] of [2400, 2500, 2499, 2500, null, 2500, 5000, 4999, 4000, 5000].entries()) await r.record(swap, i);
  expectBands(r.records(), ["amber", "red"]);
  await r.record(3999, 10);
  await r.record(5000, 11);
  await r.record(2000, 12);
  await r.record(2500, 13);
  expectBands(r.records(), ["amber", "red", "red"]);
  await r.record(1999, 14);
  await r.record(2500, 15);
  expectBands(r.records(), ["amber", "red", "red", "amber"]);
  for (let i = 16; i < 76; i += 2) {
    await r.record(0, i);
    await r.record(2500, i + 1);
  }
  assert.equal(r.records().length, 20);
  assert.equal(r.records()[0]?.at, time(37));
  assert.equal(r.records().at(-1)?.at, time(75));
  if (process.platform !== "win32") assert.equal(fs.statSync(r.file).mode & 0o777, 0o600);
});

test("same shared state records one edge; an older low sample cannot re-arm it", async (t) => {
  let probes = 0;
  const r = await rig(t, async () => { probes++; return users(); });
  await Promise.all([r.record(2600, 2), r.record(2600, 2)]);
  await r.record(1900, 1);
  await r.record(2600, 3);
  assert.equal(r.read().seenAt, time(3));
  assert.equal(probes, 1);
  expectBands(r.records(), ["amber"]);
});

test("a delayed high sample cannot record a missed historical crossing; equal seconds are arrival ordered", async (t) => {
  const r = await rig(t);
  await r.record(1900, 2);
  await r.record(2600, 1);
  assert.equal(r.read().seenAt, time(2));
  expectBands(r.records(), []);
  await r.record(2600, 3);
  await r.record(1900, 3);
  await r.record(2600, 3);
  expectBands(r.records(), ["amber", "amber"]);
});

test("a future seenAt does not discard the current sample; damaged state starts new", async (t) => {
  const r = await rig(t);
  fs.mkdirSync(path.dirname(r.file), { recursive: true });
  fs.writeFileSync(r.file, JSON.stringify({ version: 1, band: "ok", seenAt: "2099-01-01T00:00:00Z", records: [] }));
  await r.record(2600, 1);
  expectBands(r.records(), ["amber"]);
  fs.writeFileSync(r.file, "{damaged");
  await r.record(5000, 2);
  expectBands(r.records(), ["red"]);
});

test("readable cause history with an invalid shape starts new", async (t) => {
  const r = await rig(t);
  fs.mkdirSync(path.dirname(r.file), { recursive: true });
  fs.writeFileSync(r.file, JSON.stringify({ version: 1, band: "amber", seenAt: time(0), records: [null] }));
  await r.record(2600, 1);
  expectBands(r.records(), ["amber"]);
  assert.equal(r.records()[0]?.top?.[0]?.name, "Clover");
});

function failCauseReads(t: TestContext, file: string, code: string) {
  const readFile = fs.readFileSync;
  const mock = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFile>) => {
    if (args[0] === file) throw Object.assign(new Error("injected cause read failure"), { code });
    return readFile(...args);
  });
  syncBuiltinESMExports();
  return () => { mock.mock.restore(); syncBuiltinESMExports(); };
}

for (const [label, swap, code] of [["low", 0, "EACCES"], ["high", 5000, "EIO"]] as const) {
  test(`unreadable cause history survives a ${label} sample and the next readable sample keeps it`, async (t) => {
    const measure = t.mock.fn(async () => users());
    const r = await rig(t, measure);
    await r.record(2600, 0);
    const earlier = r.records()[0];
    const bytes = fs.readFileSync(r.file);
    const readFile = fs.readFileSync;
    const restore = failCauseReads(t, r.file, code);
    try {
      await r.record(swap, 1);
      assert.deepEqual({ unchanged: readFile(r.file).equals(bytes), measurements: measure.mock.callCount() },
        { unchanged: true, measurements: 1 });
    } finally {
      restore();
    }
    await r.record(5000, 2);
    expectBands(r.records(), ["amber", "red"]);
    assert.deepEqual(r.records()[0], earlier);
    assert.equal(r.read().seenAt, time(2));
    assert.equal(measure.mock.callCount(), 2);
  });
}

test("a cause read error after measurement leaves the pending edge and earlier history intact", async (t) => {
  let restore = () => {};
  let bytes: Buffer | undefined;
  const r = await rig(t, async () => {
    if (r.read().band === "red") {
      bytes = fs.readFileSync(r.file);
      restore = failCauseReads(t, r.file, "EBUSY");
    }
    return users();
  });
  await r.record(2600, 0);
  const earlier = r.records()[0];
  try {
    await r.record(5000, 1);
  } finally {
    restore();
  }
  assert.deepEqual(fs.readFileSync(r.file), bytes);
  assert.deepEqual(r.records()[0], earlier);
  assert.equal(r.records()[1]?.top, null);
});

test("doctor omits the cause line when history is unreadable", async (t) => {
  const agentDir = mkTestTmp("pf-doctor-swap-");
  t.after(() => rmTestTmp(agentDir));
  const { recordSwapCause, swapCausePath } = await moduleOf();
  const file = pressurePath(agentDir);
  await recordSwapCause(file, text(2600, 0), undefined, async () => users());
  const deps = { agentDir, cwd: agentDir, config: {}, env: {}, now: () => Date.parse(time(0)), run: async () => undefined };
  const [pressure, cause] = await pressureLines(deps);
  assert.match(cause!, /^INFO swap cause:/);
  const restore = failCauseReads(t, swapCausePath(file), "EPERM");
  try {
    assert.deepEqual(await pressureLines(deps), [pressure]);
  } finally {
    restore();
  }
});

test("held lock skips the sample; failure leaves a record with its numbers and no top", async (t) => {
  const r = await rig(t, async () => { throw new Error("probe failed"); });
  fs.mkdirSync(path.dirname(r.file), { recursive: true });
  fs.writeFileSync(`${r.file}.lock`, "held");
  await r.record(2600, 0);
  assert.equal(fs.existsSync(r.file), false);
  fs.unlinkSync(`${r.file}.lock`);
  await r.record(2600, 0);
  assert.deepEqual(r.records().map(({ id, ...rec }) => ({ ...rec, hasId: id.length > 0 })), [
    { hasId: true, at: time(0), band: "amber", swapUsedMB: 2600, totalMemMB: 10000, freeMemMB: 1000, top: null },
  ]);
});

test("abort before the first write or during measurement never writes a completed top", async (t) => {
  const abort = new AbortController();
  const r = await rig(t, async () => { abort.abort(); return users(); });
  await r.record(2600, 0, AbortSignal.abort());
  assert.equal(fs.existsSync(r.file), false);
  await r.record(2600, 1, abort.signal);
  assert.deepEqual(r.records().map((rec) => rec.top), [null]);
});

test("late amber measurement fills only its own record, and cannot restore a trimmed record", async (t) => {
  let resolve!: (value: Top) => void;
  let next = new Promise<Top>((done) => { resolve = done; });
  let first = true;
  const r = await rig(t, () => first ? (first = false, next) : Promise.resolve(users("Newer")));
  const amber = r.record(2600, 0);
  assert.deepEqual(r.records().map((rec) => rec.top), [null]);
  await r.record(5000, 1);
  resolve(users("Older"));
  await amber;
  expectBands(r.records(), ["amber", "red"]);
  assert.deepEqual(r.records().map((rec) => rec.top?.[0]?.name), ["Older", "Newer"]);
  await r.record(0, 2);
  next = new Promise<Top>((done) => { resolve = done; });
  first = true;
  const evicted = r.record(2600, 3);
  for (let i = 4; i < 44; i += 2) {
    await r.record(0, i);
    await r.record(5000, i + 1);
  }
  resolve(users("Evicted"));
  await evicted;
  assert.equal(r.records().length, 20);
  assert.ok(r.records().every((rec) => rec.band === "red" && rec.top?.[0]?.name === "Newer"));
});

const fixture = (name: string) => fs.readFileSync(new URL(`../../../tests/fixtures/pressure/${name}`, import.meta.url), "utf8");
const out = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false });

test("macOS ranks by MEM, joins RSS by pid, groups by name and keeps overlapping CMPRS", async (t) => {
  const { collectSwapUsers } = await moduleOf();
  const spawn = t.mock.fn<Spawner>(async (cmd) => cmd === "/usr/bin/top" ? out(fixture("mac-top.txt")) : out("45300 655360\n27601 1024\n95593 2048\n99999 10240\n"));
  const got = await collectSwapUsers(undefined, "darwin", spawn);
  assert.deepEqual(got, [
    { name: "Long Meadow", count: 1, memMB: 2326, residentMB: 2, swappedMB: 298 },
    { name: "Quartz", count: 2, memMB: 105, residentMB: 641, swappedMB: 273 },
    { name: "Moss", count: 1, memMB: 1088 / 1024, residentMB: 0, swappedMB: 864 / 1024 },
  ]);
  assert.deepEqual(spawn.mock.calls.map(({ arguments: [cmd, argv, opts] }) => [cmd, argv, opts.timeoutMs]), [
    ["/usr/bin/top", ["-l", "1", "-stats", "pid,command,mem,cmprs"], 10_000], ["/bin/ps", ["-axo", "pid=,rss="], 10_000],
  ]);
});

test("Linux ranks by anonymous and swapped kB, keeps RSS separately, bounds and cleans names without argv", async (t) => {
  const { collectSwapUsers } = await moduleOf();
  const proc = mkTestTmp("pf-swap-proc-");
  t.after(() => rmTestTmp(proc));
  const status = fixture("linux-status.txt");
  const put = (pid: number, data: string): void => {
    fs.mkdirSync(path.join(proc, String(pid)));
    fs.writeFileSync(path.join(proc, String(pid), "status"), data);
    fs.writeFileSync(path.join(proc, String(pid), "cmdline"), "/private/workspace/application\0--secret\0");
  };
  put(100, status);
  put(101, status.replace("14536", "90898"));
  put(102, `Name:\t${"X".repeat(10)}\u001b${"X".repeat(42)}\nVmRSS:\t1024 kB\nRssAnon:\t512 kB\nVmSwap:\t8192 kB\n`);
  for (let i = 0; i < 10; i++) put(103 + i, status.replace("Fern", `Moss ${i}`));
  put(123, "Name:\tThread without user memory\n");
  const r = await rig(t, () => collectSwapUsers(undefined, "linux", undefined, proc));
  await r.record(2600, 0);
  const got = r.records()[0]?.top ?? [];
  assert.equal(got.length, 8);
  assert.deepEqual(got.slice(0, 2), [
    { name: "X".repeat(40), count: 1, memMB: 8.5, residentMB: 1, swappedMB: 8 },
    { name: "Fern", count: 2, memMB: 7760 / 1024, residentMB: 105434 / 1024, swappedMB: 0 },
  ]);
  assert.doesNotMatch(fs.readFileSync(r.file, "utf8"), /private\/workspace|--secret|\\u001b/);
});

test("Windows groups by ProcessName and ranks by private bytes, not working set", async (t) => {
  const { collectSwapUsers } = await moduleOf();
  const spawn = t.mock.fn<Spawner>(async () => out(fixture("win-process.txt")));
  const got = await collectSwapUsers(undefined, "win32", spawn);
  const mb = 1024 ** 2;
  assert.deepEqual(got, [
    { name: "Tamarack", count: 1, memMB: 15081472 / mb, residentMB: 7262208 / mb, swappedMB: null },
    { name: "Juniper", count: 2, memMB: (8589312 + 8552448) / mb, residentMB: (6860800 + 6234112) / mb, swappedMB: null },
    { name: "Petal", count: 1, memMB: 10182656 / mb, residentMB: 4718592 / mb, swappedMB: null },
  ].sort((a, b) => b.memMB - a.memMB));
  const [cmd, argv, opts] = spawn.mock.calls[0]!.arguments;
  assert.equal(cmd, "powershell.exe");
  assert.match(argv.join(" "), /Get-Process.*PrivateMemorySize64.*WorkingSet64.*ProcessName/);
  assert.equal(opts.timeoutMs, 10_000);
});

for (const [label, raw, expected] of [
  ["space at the cut", `${"A".repeat(39)} Tail`, "A".repeat(39)],
  ["emoji at the cut", `${"B".repeat(39)}🌲Tail`, `${"B".repeat(39)}🌲`],
]) {
  test(`Windows name round trip with ${label} keeps earlier swap records`, async (t) => {
    const { collectSwapUsers } = await moduleOf();
    let name = "Older";
    const spawn: Spawner = async () => out(`1048576\t1048576\t${name}\n`);
    const r = await rig(t, () => collectSwapUsers(undefined, "win32", spawn));
    await r.record(2600, 0);
    const earlier = r.records()[0];
    assert.equal(earlier?.top?.[0]?.name, "Older");
    name = raw;
    await r.record(5000, 1);
    const records = r.records();
    expectBands(records, ["amber", "red"]);
    assert.deepEqual(records[0], earlier);
    assert.equal(records[1]?.top?.[0]?.name, expected);
  });
}

for (const [key, macFootprint, macRSS, macCompressed] of [
  ["memMB", `9${"0".repeat(301)}T`, "1024", "1M"],
  ["residentMB", "1M", `1${"0".repeat(308)}`, "1M"],
  ["swappedMB", "1M", "1024", `9${"0".repeat(301)}T`],
]) {
  test(`an overflowing process group ${key} cannot corrupt the older swap records`, async (t) => {
    const { collectSwapUsers } = await moduleOf();
    let first = true;
    const pids = Array.from({ length: key === "residentMB" ? 2048 : 2 }, (_, i) => i + 1);
    const spawn: Spawner = async (exe) => out(pids.map((pid) => exe === "/usr/bin/top"
      ? `${pid} Huge ${macFootprint} ${macCompressed}\n` : `${pid} ${macRSS}\n`).join(""));
    const r = await rig(t, () => first ? (first = false, Promise.resolve(users())) : collectSwapUsers(undefined, "darwin", spawn));
    await r.record(2600, 0);
    const earlier = r.records()[0];
    assert.equal(earlier?.top?.[0]?.name, "Clover");
    await r.record(5000, 1);
    const records = r.records();
    expectBands(records, ["amber", "red"]);
    assert.deepEqual(records[0], earlier);
    assert.equal(records[1]?.top, null);
  });
}

for (const [label, invalid] of [
  ["too many names", Array.from({ length: 9 }, (_, i) => users(`Name ${i}`)[0]!)],
  ["a zero process count", [{ ...users()[0]!, count: 0 }]],
] as const) {
  test(`an invalid measurement with ${label} keeps earlier swap records`, async (t) => {
    let measured = users();
    const r = await rig(t, async () => measured);
    await r.record(2600, 0);
    const earlier = r.records()[0];
    measured = [...invalid];
    await r.record(5000, 1);
    const records = r.records();
    expectBands(records, ["amber", "red"]);
    assert.deepEqual(records[0], earlier);
    assert.equal(records[1]?.top, null);
  });
}

test("PressureSampler records the successful output within tick and stops before a late sample can write", async (t) => {
  const r = await rig(t);
  let run = async () => ({ ok: true, text: text(2600, 0) });
  const sampler = new PressureSampler({ file: r.pressure, workspace: ".", config: () => ({}), run: () => run(), trace() {} });
  await sampler.tick();
  expectBands(r.records(), ["amber"]);
  let resolve!: (r: { ok: boolean; text: string }) => void;
  run = () => new Promise((done) => { resolve = done; });
  const tick = sampler.tick();
  const stop = sampler.stop();
  resolve({ ok: true, text: text(5000, 1) });
  await Promise.all([tick, stop]);
  expectBands(r.records(), ["amber"]);
});
