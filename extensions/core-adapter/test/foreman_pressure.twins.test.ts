import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test, type TestContext } from "node:test";
import { classify, freeMemMb, loadPerCore, main, memLinux, memMacos, readState, sample, writeState } from "../foreman-pressure.ts";
import { guardedIo } from "../paritykit.ts";
import { pyJsonDumps, pyJsonParse, type PyDict } from "../pyjson.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const now = new Date("2026-01-01T12:00:00Z");
const limits = pyJsonParse('{"maxLoadPerCore":1.5,"minFreeMemMB":1024,"minFreeDiskGB":5,"sampleSeconds":30}') as PyDict;
function host(load = 0.5, mem = 8000n, disk = 100, load1: number | null = load): PyDict {
  return new Map<string, number | bigint | null>([["loadPerCore", load], ["load1PerCore", load1], ["freeMemMB", mem], ["freeDiskGB", disk]]);
}
function ioFor(t: TestContext) {
  const dir = fs.realpathSync.native(mkTestTmp("pf-pressure-"));
  t.after(() => rmTestTmp(dir));
  return guardedIo(dir, { now: () => now.getTime() });
}
const state = "a/b/pressure.json";
const sampled = ["sample", "--state", state, "--limits", pyJsonDumps(limits)];
const read = ["read", "--state", state];
const cols = (rec: PyDict) => [rec.get("level"), rec.get("reasons"), rec.get("severe")];

test("classify OK, each high/critical threshold, ties and mixed reasons", () => {
  const ok = host();
  const rec = classify(ok, limits, now);
  assert.deepEqual(cols(rec), ["ok", [], []]);
  assert.equal(rec.get("at"), "2026-01-01T12:00:00Z");
  assert.equal(rec.get("host"), ok);
  for (const [h, level, reasons, severe] of [
    [host(2), "high", ["load"], []], [host(0.5, 800n), "high", ["mem"], []], [host(0.5, 8000n, 4), "high", ["disk"], []],
    [host(3), "critical", ["load"], ["load"]], [host(0.5, 511n), "critical", ["mem"], ["mem"]], [host(0.5, 8000n, 2.4), "critical", ["disk"], ["disk"]],
    [host(1.5, 1024n, 5), "ok", [], []], [host(0.5, 512n, 2.5), "high", ["mem", "disk"], []],
    [host(2, 8000n, 1), "critical", ["load", "disk"], ["disk"]], [host(3, 400n, 1), "critical", ["load", "mem", "disk"], ["load", "mem", "disk"]],
  ] as const) assert.deepEqual(cols(classify(h, limits, now)), [level, reasons, severe]);
  assert.equal(classify(new Map([["freeMemMB", false]]), new Map([["minFreeMemMB", true]]), now).get("level"), "critical");
});

test("both load windows are needed to cross or enter severe; unknown probes do not count", () => {
  for (const h of [host(3, 8000n, 100, 0.5), host(0.5, 8000n, 100, 99), host(9, 8000n, 100, null), new Map([["loadPerCore", 9]]), new Map([["loadPerCore", null], ["freeMemMB", null], ["freeDiskGB", null]])]) {
    assert.deepEqual(cols(classify(h, limits, now)), ["ok", [], []]);
  }
  for (const load of [2, 3]) assert.deepEqual(cols(classify(host(load, 8000n, 100, 1.6), limits, now)), ["high", ["load"], []]);
});

test("#549 holds only prior critical tokens and clears on their exit lines", () => {
  const prev = classify(host(3.2), limits, now);
  const level = (h: PyDict, p?: PyDict) => classify(h, limits, now, p).get("level");
  assert.equal(level(host(2.55)), "high");
  assert.equal(level(host(2.25), prev), "critical");
  assert.equal(level(host(2.1), prev), "high");
  assert.equal(level(host(2.55, 8000n, 100, 2), prev), "high");
  const mem = classify(host(0.5, 400n), limits, now);
  assert.equal(level(host(0.5, 700n), mem), "critical");
  assert.equal(level(host(0.5, 768n), mem), "high");
  const disk = classify(host(0.5, 8000n, 2), limits, now);
  assert.equal(level(host(0.5, 8000n, 3.5), disk), "critical");
  assert.equal(level(host(0.5, 8000n, 3.75), disk), "high");
  assert.deepEqual(cols(classify(host(2.55, 8000n, 3.5), limits, now, prev)), ["critical", ["load", "disk"], ["load"]]);
  assert.equal(level(host(2.55), classify(host(2), limits, now)), "high");
  const withoutSevere = new Map(prev);
  withoutSevere.delete("severe");
  assert.equal(level(host(2.55), withoutSevere), "high");
  assert.equal(level(host(2.55), new Map(prev).set("level", "ok").set("reasons", ["stale"])), "high");
});

test("state atomic replace and cleanup on rename failure", (t) => {
  const io = ioFor(t);
  const rec = classify(host(2), limits, now);
  writeState(state, rec, io);
  writeState(state, rec, io);
  assert.deepEqual(io.fs.readdir("a/b"), ["pressure.json"]);
  assert.deepEqual(pyJsonParse(io.fs.readFile(state).toString()), rec);
  io.fs.remove(state);
  io.fs.rename = () => { throw new Error("boom"); };
  assert.throws(() => writeState(state, rec, io), /boom/);
  assert.deepEqual(io.fs.readdir("a/b"), []);
});

test("sample reports a write phase path or a two-path rename diagnosis, without replacing slash targets", { skip: process.platform === "win32" }, async (t) => {
  const io = ioFor(t);
  io.fs.writeFile("host", "{}");
  io.fs.writeFile("ordinary", "original");
  io.fs.mkdir("state-dir");
  const run = (p: string) => main(["sample", "--fixture", "host", "--limits", "{}", "--state", p], io);
  const expected = [["ordinary/", "NotADirectoryError"], ["state-dir", "IsADirectoryError"],
    ["state-dir/", process.platform === "darwin" ? "IsADirectoryError" : "NotADirectoryError"],
    ["missing/", process.platform === "darwin" ? "FileNotFoundError" : "NotADirectoryError"]] as const;
  for (const [p, type] of expected) await t.test(p, async () => {
    const out = await run(p);
    assert.equal(out.exit, 1);
    assert.equal(out.stdout, "");
    assert.ok(out.stderr.startsWith(`${type}: [Errno `), out.stderr);
    assert.ok(out.stderr.endsWith(`.tmp' -> '${p}'\n`), out.stderr);
    if (p.endsWith("/")) assert.match(out.stderr, /\/\.[a-z0-9_]{8}\.tmp'/);
    assert.deepEqual(io.fs.readdir(".").sort(), ["host", "ordinary", "state-dir"]);
    assert.equal(io.fs.readFile("ordinary").toString(), "original");
  });
  const parentError = await run("host/pressure.json");
  assert.equal(parentError.exit, 1);
  assert.match(parentError.stderr, /^FileExistsError: \[Errno 17\] File exists: '.*\/host'\n$/);
  const writeFile = io.fs.writeFile.bind(io.fs);
  io.fs.mkdir("readonly");
  io.fs.writeFile = () => { throw Object.assign(new Error(), { code: "EACCES" }); };
  const writeError = await run("readonly/pressure.json");
  assert.equal(writeError.exit, 1);
  assert.match(writeError.stderr, /^PermissionError: \[Errno 13\] Permission denied: '.*\/readonly\/pressure\.json\.[a-z0-9_]{8}\.tmp'\n$/);
  io.fs.writeFile = writeFile;
  io.fs.symlink!("ordinary", "link-to-file");
  for (const p of ["link-to-file", "pressure.json"]) {
    if (p === "pressure.json") io.fs.writeFile(p, "old", { mode: 0o644 });
    const out = await run(p);
    assert.equal(out.exit, 0, out.stderr);
    assert.equal(fs.lstatSync(io.fs.resolve(p)).mode & 0o777, 0o600);
    assert.equal(io.fs.readlink!(p), null);
    assert.equal(io.fs.readFile(p).toString(), out.stdout.trimEnd());
  }
  assert.equal(io.fs.readFile("ordinary").toString(), "original");
});

test("POSIX sample and read preserve required components in the state and fixture paths", { skip: process.platform === "win32" }, async (t) => {
  const io = ioFor(t);
  const original = '{"level":"critical","at":"2099-01-01T00:00:00Z"}';
  io.fs.writeFile("ordinary", original);
  io.fs.writeFile("host", "{}");
  for (const [prefix, suffix, type, message] of [["", "/", "NotADirectoryError", "[Errno 20] Not a directory"],
    ["", "/.", "NotADirectoryError", "[Errno 20] Not a directory"], ["missing/../", "", "FileNotFoundError", "[Errno 2] No such file or directory"]]) {
    const dest = `${prefix}ordinary${suffix}`;
    const fixture = `${prefix}host${suffix}`;
    const write = await main(["sample", "--state", dest, "--fixture", "host", "--limits", "{}"], io);
    assert.equal(write.exit, 1, dest);
    assert.ok(write.stderr.startsWith(`${type}: ${message}: `), write.stderr);
    assert.ok(write.stderr.endsWith(`.tmp' -> '${dest}'\n`), write.stderr);
    const stored = await main(["read", "--state", dest], io);
    assert.equal(stored.exit, 0, dest);
    assert.equal(JSON.parse(stored.stdout).level, "ok");
    assert.deepEqual(JSON.parse(stored.stdout).reasons, ["missing"]);
    assert.deepEqual(await main(["sample", "--state", "new", "--fixture", fixture, "--limits", "{}"], io),
      { exit: 2, stdout: "", stderr: `foreman_pressure: ${message}: '${fixture}'\n` });
    assert.equal(io.fs.readFile("ordinary").toString(), original);
    assert.deepEqual(io.fs.readdir(".").sort(), ["host", "ordinary"]);
  }
});

test("Windows fixture open uses CRT permission and missing-path errno", async (t) => {
  const io = ioFor(t);
  for (const [code, expected] of [["EISDIR", "[Errno 13] Permission denied"], ["ENOTDIR", "[Errno 2] No such file or directory"]]) {
    io.fs.readFile = () => { throw Object.assign(new Error(), { code }); };
    const out = await main(["sample", "--state", state, "--limits", "{}", "--fixture", "fixture"], io, { platform: "win32" });
    assert.deepEqual(out, { exit: 2, stdout: "", stderr: `foreman_pressure: ${expected}: 'fixture'\r\n` });
  }
});

test("fresh at cutoff, stale preserves types/timestamp, missing or garbage degrades", (t) => {
  const io = ioFor(t);
  const rec = classify(host(0.5, 800n), limits, now).set("extra", [9007199254740993n, 1.0, true]);
  assert.deepEqual(readState(state, 30, io, now).get("reasons"), ["missing"]);
  writeState(state, rec, io);
  const after = (seconds: number) => new Date(+now + seconds * 1000);
  for (const seconds of [89, 90]) assert.deepEqual(readState(state, 30, io, after(seconds)), rec);
  assert.deepEqual(readState(state, 30, io, after(91)), new Map(rec).set("level", "ok").set("reasons", ["stale"]));
  for (const garbage of ["not json", "[]", '{"level":"bogus","at":"2026-01-01T12:00:00Z"}', '{"level":"high"}', '{"level":"high","at":"2026-02-31T12:00:00Z"}']) {
    io.fs.writeFile(state, garbage);
    assert.deepEqual(readState(state, 30, io, now).get("reasons"), ["missing"], garbage);
  }
});

const probeFixture = (name: string) => fs.readFileSync(new URL(`../../../tests/fixtures/pressure/${name}`, import.meta.url), "utf8");
const childOutput = (stdout: string, code = 0) => ({ code, stdout, stderr: "", timedOut: false });

test("swap enters red with low free memory only; releases on either exit, stale or unknown", (t) => {
  const io = ioFor(t);
  const take = (swap: number | null, free: number | null, total: number | null = 32000, prev?: PyDict) => classify(
    host().set("swapUsedMB", swap).set("freeMemMB", free).set("totalMemMB", total), limits, now, prev);
  const entry = take(16000, 3999);
  assert.deepEqual(cols(entry), ["critical", ["swap"], ["swap"]]);
  for (const [swap, free, ram, prev] of [
    [8000, 3999], [15999, 3999], [16000, 4000], [32000, 6400], [32000, 6400, 32000, entry],
    [12799, 5999, 32000, entry], [12800, 6000, 32000, entry], [null, 3999, 32000, entry],
    [16000, null, 32000, entry], [16000, 3999, null, entry],
  ] as const) assert.deepEqual(cols(take(swap, free, ram, prev)), ["ok", [], []]);
  assert.deepEqual(cols(take(12800, 5999, 32000, entry)), ["critical", ["swap"], ["swap"]]);
  writeState(state, new Map(entry).set("at", "2026-01-01T11:58:29Z"), io);
  assert.deepEqual(cols(take(12800, 5999, 32000, readState(state, 30, io, now))), ["ok", [], []]);
});

test("macOS swap probe follows vm_stat, pins its environment, parses both decimal marks and fails alone", async (t) => {
  const io = ioFor(t);
  io.env = { PATH: "./tools", LC_ALL: "C.UTF-8" };
  const lines = probeFixture("mac-sysctl.txt").trimEnd().split(/\r?\n/);
  for (const [stdout, code, swap, total] of [
    [lines.slice(0, 2).join("\n"), 0, 9052n, 32768n], [lines.slice(2).join("\n"), 0, 9052n, 32768n],
    [`${lines[0]}\nforeign`, 0, null, 32768n], [lines.slice(0, 2).join("\n"), 1, null, null],
  ] as const) {
    const spawn = t.mock.fn<typeof io.spawn>(async (cmd) => cmd === "vm_stat" ? childOutput("Pages free: 256.\n") : childOutput(stdout, code));
    io.spawn = spawn;
    const got = await sample(".", io, { platform: "darwin" });
    assert.deepEqual([got.get("swapUsedMB"), got.get("totalMemMB"), got.get("freeMemMB")], [swap, total, 1n]);
    const opts = { cwd: io.cwd, env: io.env, timeoutMs: 5000, signal: io.signal };
    assert.deepEqual(spawn.mock.calls.map((c) => c.arguments), [["vm_stat", [], opts],
      ["/usr/sbin/sysctl", ["-n", "hw.memsize", "vm.swapusage"], { ...opts, env: { ...io.env, LC_ALL: "C" } }]]);
  }
});

test("macOS unusable vm_stat never enters mem critical but valid zero still does", async (t) => {
  const io = ioFor(t);
  io.fs.statfs = () => ({ bavail: 100, bsize: 1024 ** 3 });
  for (const [out, free, severe] of [
    [childOutput("Pages free: 0.\n", 1), null, []], [childOutput(""), null, []], [childOutput("Pages inactive: 1.\n"), null, []],
    [childOutput("Pages free: 0.\n"), 0n, ["mem"]],
  ] as const) {
    io.spawn = async (cmd) => cmd === "vm_stat" ? out : childOutput("", 1);
    const got = await sample(".", io, { platform: "darwin", loadavg: () => [0.5, 0.5, 0.5], cpus: () => [0] });
    assert.deepEqual([got.get("freeMemMB"), got.get("swapUsedMB"), got.get("totalMemMB")], [free, null, null]);
    assert.deepEqual(classify(got, limits, now).get("severe"), severe);
  }
});

test("Linux zero and used swap and Windows page-file readings fail independently of other fields", async (t) => {
  const io = ioFor(t);
  const data = probeFixture("linux-meminfo.txt");
  for (const [text, swap] of [[data, 0n], [data.replace(/SwapTotal: +0/, "SwapTotal: 3000").replace(/SwapFree: +0/, "SwapFree: 952"), 2n],
    [data.replace("SwapFree:", "Missing:"), null]] as const) {
    io.fs.readFile = () => Buffer.from(text);
    const got = await sample(".", io, { platform: "linux" });
    assert.deepEqual([got.get("swapUsedMB"), got.get("totalMemMB"), got.get("freeMemMB")], [swap, 48274n, 47348n]);
  }
  const [used, total] = probeFixture("win-pagefile.txt").split(/\r?\n/);
  for (const [text, code, swap] of [[used!, 0, BigInt(used!)], ["", 0, 0n], [used!, 1, null], ["not a number", 0, null]] as const) {
    const spawn = t.mock.fn<typeof io.spawn>(async () => childOutput(text, code));
    io.spawn = spawn;
    const got = await sample(".", io, { platform: "win32", totalmem: () => Number(total), freemem: () => 4096 * 1048576 });
    assert.deepEqual([got.get("swapUsedMB"), got.get("totalMemMB"), got.get("freeMemMB")], [swap, BigInt(total!) / 1048576n, 4096n]);
    assert.equal(spawn.mock.calls[0]?.arguments[0], "powershell.exe");
    assert.match(spawn.mock.calls[0]?.arguments[1].join(" ") ?? "", /Win32_PageFileUsage.*CurrentUsage/);
  }
});

test("sample probe shape, failures, Windows, vm_stat and meminfo parsing", async (t) => {
  const io = ioFor(t);
  assert.deepEqual([...(await sample(".", io)).keys()], [...host().keys(), "swapUsedMB", "totalMemMB"]);
  const fail = (): never => { throw new Error("probe failed"); };
  io.fs.statfs = fail;
  io.fs.readFile = fail;
  io.spawn = fail;
  for (const platform of ["linux", "darwin", "win32"]) {
    const failed = await sample("no-dir", io, { platform, loadavg: fail, freemem: fail, totalmem: fail });
    assert.deepEqual([...failed.values()], [null, null, null, null, null, null]);
  }
  assert.equal(loadPerCore(1, { platform: "linux", cpus: () => [] }), null);
  assert.equal(loadPerCore(1, { platform: "linux", loadavg: fail }), null);
  io.fs.statfs = () => ({ bavail: 20, bsize: 1024 ** 3 });
  assert.deepEqual([...(await sample("C:\\work", io, { platform: "win32", freemem: () => 4096 * 1048576, totalmem: () => 8192 * 1048576 })).values()], [null, null, 4096n, 20, null, 8192n]);
  assert.equal(await freeMemMb(io, { platform: "win32", freemem: () => 0 }), null);
  io.spawn = async () => ({ code: 0, stdout: "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 1000.\nPages active: 5000.\nPages inactive: 2000.\nPages speculative: 500.\n", stderr: "", timedOut: false });
  assert.equal(await memMacos(io), 54n);
  io.fs.readFile = () => Buffer.from("MemTotal: 16000000 kB\nMemFree: 100 kB\nMemAvailable: 2097152 kB\n");
  assert.equal(memLinux(io), 2048n);
});

test("sample five-minute load gate observes bursts and sustained load", async (t) => {
  const io = ioFor(t);
  io.fs.statfs = () => ({ bavail: 100, bsize: 1024 ** 3 });
  io.fs.readFile = () => Buffer.from("MemAvailable: 8192000 kB\n");
  for (const [loadavg, level] of [[[12, 2, 1], "ok"], [[8, 8, 8], "high"]] as const) {
    const got = await sample(".", io, { platform: "linux", loadavg: () => [...loadavg], cpus: () => [0, 0, 0, 0] });
    assert.equal(got.get("loadPerCore"), loadavg[1] / 4);
    assert.equal(got.get("load1PerCore"), loadavg[0] / 4);
    assert.equal(got.get("freeMemMB"), 8000n);
    assert.equal(got.get("freeDiskGB"), 100);
    assert.equal(classify(got, limits, now).get("level"), level);
  }
});

test("CLI samples fixture and host probes; reads written or missing state and rejects bad limits", async (t) => {
  const io = ioFor(t);
  assert.deepEqual(JSON.parse((await main(read, io)).stdout).reasons, ["missing"]);
  io.fs.writeFile("host.json", pyJsonDumps(host(0.5, 8000n, 1)));
  const got = await main([...sampled, "--fixture", "host.json"], io);
  assert.equal(got.exit, 0);
  assert.deepEqual(JSON.parse(got.stdout).reasons, ["disk"]);
  assert.equal(io.fs.readFile(state).toString(), got.stdout.trimEnd());
  assert.deepEqual(await main(read, io), got);
  assert.equal((await main(["sample", "--state", state, "--limits", "nope"], io)).exit, 2);
  io.fs.statfs = () => ({ bavail: 100, bsize: 1024 ** 3 });
  io.spawn = async (cmd) => cmd === "vm_stat" ? childOutput("Pages free: 2097152.\n") : childOutput("", 1);
  const probed = await main(sampled, io, { platform: "darwin", loadavg: () => [0.5, 0.5, 0.5], cpus: () => [0] });
  assert.equal(probed.exit, 0);
  assert.equal(JSON.parse(probed.stdout).level, "ok");
});

test("CLI holds on consecutive samples but does not hold a stale record", async (t) => {
  const io = ioFor(t);
  const take = async (load: number, seconds = "30") => {
    io.fs.writeFile("host.json", pyJsonDumps(host(load)));
    return JSON.parse((await main([...sampled, "--fixture", "host.json", "--sample-seconds", seconds], io)).stdout).level;
  };
  for (const [load, expected] of [[3.2, "critical"], [2.55, "critical"], [2.1, "high"], [2.55, "high"]] as const) assert.equal(await take(load), expected);
  const old = classify(host(3.2), limits, new Date(+now - 200_000));
  for (const [seconds, expected] of [["30", "high"], ["100", "critical"]] as const) {
    writeState(state, old, io);
    assert.equal(await take(2.55, seconds), expected);
  }
});

test("vm_stat searches the supplied PATH from the caller cwd", async (t) => {
  const io = ioFor(t);
  io.env = { PATH: "./tools" };
  const spawn = t.mock.fn<typeof io.spawn>(async () => ({ code: 0, stdout: "Pages free: 256.\n", stderr: "", timedOut: false }));
  io.spawn = spawn;
  assert.equal(await memMacos(io), 1n);
  assert.deepEqual(spawn.mock.calls[0]?.arguments, ["vm_stat", [], { cwd: io.cwd, env: io.env, timeoutMs: 5000, signal: io.signal }]);
});

test("abort during pending vm_stat does not write state after probe settles", async (t) => {
  const io = ioFor(t);
  const controller = new AbortController();
  io.signal = controller.signal;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let finishChild!: (result: Awaited<ReturnType<typeof io.spawn>>) => void;
  const child = new Promise<Awaited<ReturnType<typeof io.spawn>>>((resolve) => { finishChild = resolve; });
  let calls = 0;
  io.spawn = (cmd, argv, options) => {
    calls++;
    assert.equal(cmd, "vm_stat");
    assert.deepEqual(argv, []);
    assert.deepEqual(options, { cwd: io.cwd, env: io.env, timeoutMs: 5000, signal: io.signal });
    markStarted();
    return child;
  };
  const running = main(sampled, io, { platform: "darwin" });
  await Promise.race([started, running.then(() => assert.fail("returned before spawning vm_stat"))]);
  controller.abort();
  finishChild({ code: null, timedOut: false, stdout: "", stderr: "", error: new Error("aborted") });
  assert.equal((await running).stdout, "");
  assert.equal(io.fs.exists("a"), false);
  assert.equal(calls, 1);
});

test("Windows wire output uses CRLF for JSON, argparse and uncaught exceptions", async (t) => {
  const io = ioFor(t);
  const win = { platform: "win32" };
  writeState(state, classify(host(2), limits, now), io);
  const fresh = await main(read, io, win);
  assert.equal(fresh.stdout, io.fs.readFile(state).toString() + "\r\n");
  const help = await main(["--help"], io, win);
  assert.ok(help.stdout.includes("\r\n"));
  assert.doesNotMatch(help.stdout, /(?<!\r)\n|\r\r\n/);
  const error = await main([...read, "--sample-seconds=28800000000000"], io, win);
  assert.equal(error.stderr, "OverflowError: days=1000000000; must have magnitude <= 999999999\r\n");
});

test("huge sample-seconds checks valid state first; timedelta has asymmetric bounds", async (t) => {
  const io = ioFor(t);
  const args = (s: string) => [...read, "--sample-seconds", s];
  for (const text of [null, "invalid JSON"]) {
    if (text) { io.fs.mkdir("a/b"); io.fs.writeFile(state, text); }
    const res = await main(args("9".repeat(400)), io);
    assert.equal(res.exit, 0);
    assert.deepEqual(JSON.parse(res.stdout).reasons, ["missing"]);
  }
  writeState(state, classify(host(2), limits, now), io);
  for (const [seconds, reason] of [["-28799999971200", "stale"], ["28799999999999", "load"]] as const) {
    const res = await main(args(seconds), io);
    assert.equal(res.exit, 0);
    assert.deepEqual(JSON.parse(res.stdout).reasons, [reason]);
  }
  for (const [seconds, message] of [["-28799999971201", "days=-1000000000; must have magnitude <= 999999999"], ["28800000000000", "days=1000000000; must have magnitude <= 999999999"], [(10n ** 30n).toString(), "Python int too large to convert to C int"]] as const) {
    const res = await main(args(seconds), io);
    assert.equal(res.exit, 1);
    assert.equal(res.stdout, "");
    assert.equal(res.stderr.trimEnd(), `OverflowError: ${message}`);
  }
});

test("writeState creates and replaces state with mode 0600 on POSIX", { skip: process.platform === "win32" }, (t) => {
  const io = ioFor(t);
  for (let i = 0; i < 2; i++) {
    writeState(state, host(), io);
    assert.equal(fs.statSync(io.fs.resolve(state)).mode & 0o777, 0o600);
    fs.chmodSync(io.fs.resolve(state), 0o644);
  }
});
