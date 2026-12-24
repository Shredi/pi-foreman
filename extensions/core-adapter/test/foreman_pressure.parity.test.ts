import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { main } from "../foreman-pressure.ts";
import { defaultSpawner } from "../spawn.ts";
import { pySourceFile } from "./_fuzz-py.ts";
import { pyBatch } from "./_parity-fuzz.ts";
import { TARGETS } from "./parity-fuzz-targets.ts";
import { needPython, runLive, type LiveCase } from "./_parity.ts";

const python = { script: path.resolve(import.meta.dirname, "../../../scripts/foreman_pressure.py") };
const flagSets = [["-X", "utf8", "-E", "-s"], ["-E", "-s"]];
const now = Date.parse("2026-01-01T12:00:00Z");
const at = [{ name: "at", pattern: /(?<="at": ")[0-9T:Z-]+(?=")/, reason: "fresh UTC clock" }];
const state = "état/圧力.json";
const fixture = "hôte/負荷.json";
const limits = '{"maxLoadPerCore":1.5,"minFreeMemMB":1024,"minFreeDiskGB":5}';
const host = (load: number, mem = 8000, disk = 100) => JSON.stringify({ loadPerCore: load, load1PerCore: load, freeMemMB: mem, freeDiskGB: disk, note: "Grüße 日本" });
const prior = (at: string, level = "critical", severe = ["load", "mem", "disk"]) => `{"at":"${at}","level":"${level}","reasons":["load","mem","disk"],"severe":${JSON.stringify(severe)},"host":{"big":9007199254740993,"float":1.0,"text":"é"}}`;
const sampleArgs = ["sample", "--state", state, "--limits", limits, "--fixture", fixture];
const readArgs = ["read", "--state", state];
const future = prior("2099-01-01T00:00:00Z");
const past = prior("2000-01-01T00:00:00Z");
const eol = process.platform === "win32" ? "\r\n" : "\n";

type Case = Pick<LiveCase, "argv" | "files" | "volatile"> & { exit?: number; level?: string; reasons?: string[]; severe?: string[]; error?: string };
const cases: [string, Case][] = [
  ["sample OK, Unicode paths and fixture text", { argv: sampleArgs, files: { [fixture]: host(0.5) }, volatile: at, level: "ok", severe: [] }],
  ["sample high without a previous critical", { argv: sampleArgs, files: { [fixture]: host(2.55, 700, 3.5) }, volatile: at, level: "high", reasons: ["load", "mem", "disk"], severe: [] }],
  ["sample enters critical exactly at load entry", { argv: sampleArgs, files: { [fixture]: host(3, 511, 2.4) }, volatile: at, level: "critical", severe: ["load", "mem", "disk"] }],
  ["sample holds all prior severe tokens", { argv: sampleArgs, files: { [fixture]: host(2.25, 700, 3.5), [state]: future }, volatile: at, level: "critical", severe: ["load", "mem", "disk"] }],
  ["sample clears prior severe tokens at exit", { argv: sampleArgs, files: { [fixture]: host(2.24, 768, 3.75), [state]: future }, volatile: at, level: "high", severe: [] }],
  ["sample does not hold a stale previous state", { argv: sampleArgs, files: { [fixture]: host(2.55), [state]: past }, volatile: at, level: "high", severe: [] }],
  ["bad limits JSON", { argv: ["sample", "--limits", "nope", "--state", state], exit: 2 }],
  ["limits must be a dict", { argv: ["sample", "--limits", "[]", "--state", state], exit: 2, error: "foreman_pressure: limits" }],
  ["bad fixture JSON with universal newlines", { argv: sampleArgs, files: { [fixture]: '{\r\n"é": x}' }, exit: 2, error: "foreman_pressure: Expecting value: line 2 column 6 (char 7)" }],
  ["missing ASCII fixture", { argv: [...sampleArgs.slice(0, -1), "absent.json"], exit: 2, error: "foreman_pressure: [Errno 2] No such file or directory: 'absent.json'" }],
  ["fresh stored timestamp is strict", { argv: readArgs, files: { [state]: future }, volatile: [], level: "critical" }],
  ["strptime accepts lowercase literals and unpadded clock fields", { argv: readArgs, files: { [state]: prior("2099-1-2t1:2:3z") }, volatile: [], level: "critical" }],
  ["stale stored timestamp and fields remain strict", { argv: readArgs, files: { [state]: past }, volatile: [], level: "ok", reasons: ["stale"] }],
  ["missing state uses fresh clock", { argv: readArgs, volatile: at, reasons: ["missing"] }],
  ["invalid JSON state uses fresh clock", { argv: readArgs, files: { [state]: "invalid" }, volatile: at, reasons: ["missing"] }],
  ["missing state bypasses 400-digit sample-seconds", { argv: [...readArgs, `--sample-seconds=${"9".repeat(400)}`], volatile: at, reasons: ["missing"] }],
  ["negative timedelta edge", { argv: [...readArgs, "--sample-seconds", "-28799999971200"], files: { [state]: past }, volatile: [], reasons: ["stale"] }],
  ["positive timedelta edge", { argv: [...readArgs, "--sample-seconds", "28799999999999"], files: { [state]: past }, volatile: [], level: "critical" }],
  ...[
    ["-28799999971201", "days=-1000000000; must have magnitude <= 999999999"],
    ["28800000000000", "days=1000000000; must have magnitude <= 999999999"],
    [(10n ** 30n).toString(), "Python int too large to convert to C int"],
  ].map(([seconds, msg]): [string, Case] => [`timedelta overflow at ${seconds}`, { argv: [...readArgs, "--sample-seconds", seconds!], files: { [state]: past }, exit: 1, error: `OverflowError: ${msg}` }]),
  ...[[], ["--help"], ["sample", "--help"], ["read", "--help"], ["sample"], ["read", "--state=x", "--sample-seconds=one"], ["read", "--unknown"]].map((argv): [string, Case] => [
    `argparse ${JSON.stringify(argv)}`, { argv, exit: argv.includes("--help") ? 0 : 2 },
  ]),
];

for (const [name, c] of cases) {
  test(name, async (t) => {
    const py = await needPython(t);
    if (!py) return;
    for (const r of await runLive(py, { python, main, flagSets, clock: now, ...c })) {
      assert.equal(r.comparison.equal, true, `${r.flags.join(" ")}: ${JSON.stringify(r.comparison.diffs)}`);
      assert.equal(r.ts.exit, c.exit ?? 0);
      if (c.error) assert.equal(r.ts.stderr, `${c.error}${eol}`);
      if (c.level || c.reasons || c.severe) {
        const rec = JSON.parse(r.ts.stdout);
        assert.ok(r.ts.stdout.endsWith(eol));
        if (c.level) assert.equal(rec.level, c.level);
        if (c.reasons) assert.deepEqual(rec.reasons, c.reasons);
        if (c.severe) assert.deepEqual(rec.severe, c.severe);
      }
    }
  });
}

test("all three pressure fuzz targets agree with their Python bridges and are JSON-safe", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const inputs = ["", "0", "09", "-١_٢", "[", "true", "NaN", "é\u001f日本", "read", "read\u001f--state=x", state, future, "9".repeat(400), "\r\n"];
  for (const suffix of ["classify", "read_state", "argparse"]) {
    const name = `foreman_pressure_${suffix}`;
    const target = TARGETS.find((entry) => entry.name === name);
    assert.ok(target?.py, name);
    const file = pySourceFile(name, target.py);
    const expected = pyBatch(py, { file, func: target.func, inputs });
    const actual = inputs.map((input) => ({ ok: JSON.parse(JSON.stringify(target.ts(input))) }));
    assert.deepEqual(actual, expected, name);
  }
});

test("pressure argparse fuzz adapter retains parse values and exit diagnostics", async (t) => {
  const target = TARGETS.find(({ name }) => name === "foreman_pressure_argparse")!;
  const base = "sample\x1f--state=a\x1f--limits={}";
  const inputs = [base, "9007199254740992", `${base}\x1f--workspace=a\x1f--fixture=ad`, `${base}\x1f--workspace=b\x1f--fixture=bf`, "help", "é", ""];
  const expected = inputs.map((input) => target.ts(input));
  const sample = { ok: true, cmd: "sample", state: "a", sample_seconds: "30", limits: "{}" };
  assert.deepEqual(expected.slice(0, 4), [
    { ...sample, workspace: ".", fixture: null },
    { ok: true, cmd: "read", state: "x", sample_seconds: "9007199254740992", limits: null, workspace: null, fixture: null },
    { ...sample, workspace: "a", fixture: "ad" },
    { ...sample, workspace: "b", fixture: "bf" },
  ]);
  assert.match(JSON.stringify(expected.slice(4)), /usage: foreman_pressure/);
  const py = await needPython(t);
  if (!py) return;
  const file = pySourceFile(target.name, target.py!);
  assert.deepEqual(pyBatch(py, { file, func: target.func, inputs }), expected.map((ok) => ({ ok })));
});

test("live-host sample has the same schema and value types on each entry flag set", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const results = await runLive(py, { python, main, flagSets, argv: sampleArgs.slice(0, -2), spawn: defaultSpawner });
  // The host changes between invocations, and the TS sandbox cannot read /proc/meminfo.
  for (const r of results) for (const observed of [r.python, r.ts]) {
    assert.equal(observed.exit, 0, observed.stderr);
    assert.equal(observed.stderr, "");
    const rec = JSON.parse(observed.stdout);
    assert.deepEqual(Object.keys(rec), ["level", "reasons", "severe", "at", "host"]);
    assert.match(rec.level, /^(ok|high|critical)$/);
    assert.match(rec.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.ok(Array.isArray(rec.reasons) && Array.isArray(rec.severe));
    for (const token of [...rec.reasons, ...rec.severe]) assert.match(token, /^(load|mem|disk|swap)$/);
    assert.deepEqual(Object.keys(rec.host), ["loadPerCore", "load1PerCore", "freeMemMB", "freeDiskGB", "swapUsedMB", "totalMemMB"]);
    for (const v of Object.values(rec.host)) assert.ok(v === null || typeof v === "number");
    if (rec.host.freeMemMB !== null) assert.ok(Number.isInteger(rec.host.freeMemMB));
    for (const key of ["swapUsedMB", "totalMemMB"]) if (rec.host[key] !== null) assert.ok(Number.isInteger(rec.host[key]));
    assert.equal(typeof rec.host.freeDiskGB, "number");
    assert.equal(observed.writes.size, 1);
    assert.equal([...observed.writes.values()][0]!.toString(), observed.stdout.trimEnd());
  }
});

test("sample leaves state mode 0600 in Python and TS", { skip: process.platform === "win32" }, async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const results = await runLive(py, {
    python: { code: `import os, runpy, sys\nsys.argv[0] = ${JSON.stringify(python.script)}\nresult = runpy.run_path(sys.argv[0])['main']()\nassert os.stat('state.json').st_mode & 0o777 == 0o600\nsys.exit(result)` },
    async main(argv, io) {
      const out = await main(argv, io);
      assert.equal(fs.statSync(io.fs.resolve("state.json")).mode & 0o777, 0o600);
      return out;
    },
    flagSets, clock: now, volatile: at,
    argv: ["sample", "--state", "state.json", "--fixture", "host.json", "--limits", "{}"],
    files: { "host.json": "{}" },
  });
  assert.equal(results.length, flagSets.length);
  for (const r of results) {
    assert.equal(r.comparison.equal, true, JSON.stringify(r.comparison.diffs));
    assert.equal(r.python.exit, 0);
    assert.equal(r.ts.exit, 0);
  }
});

test("live POSIX reads and fixtures match Python for paths that do not name regular files as written", { skip: process.platform === "win32" }, async (t) => {
  const py = await needPython(t);
  if (!py) return;
  for (const raw of ["host/", "host/.", "missing/../host", "dir/.."]) {
    for (const argv of [["read", "--state", raw], ["sample", "--state", "new", "--fixture", raw, "--limits", "{}"]]) {
      const reading = argv[0] === "read";
      for (const r of await runLive(py, { python, main, flagSets, argv, clock: now, volatile: at, files: { host: future }, setup: ({ cwd }) => fs.mkdirSync(path.join(cwd, "dir")) })) {
        assert.equal(r.comparison.equal, true, `${argv.join(" ")}: ${JSON.stringify(r.comparison.diffs)}`);
        assert.equal(r.ts.exit, reading ? 0 : 2);
        if (reading) assert.deepEqual(JSON.parse(r.ts.stdout).reasons, ["missing"]);
        assert.equal(r.ts.writes.size, 0);
      }
    }
  }
});

test("live POSIX writeState destination class matches Python, including contents and mode", { skip: process.platform === "win32" }, async (t) => {
  const py = await needPython(t);
  if (!py) return;
  for (const dest of ["ordinary/", "ordinary/.", "missing/../ordinary", "state-dir/..", "state-dir", "state-dir/", "missing/", "host/pressure.json", "readonly/pressure.json", "link-to-file", "pressure.json"]) {
    await t.test(dest, { skip: dest.startsWith("readonly/") && process.getuid?.() === 0 }, async () => {
      const ok = dest === "link-to-file" || dest === "pressure.json";
      const results = await runLive(py, {
        python: { code: `import os, runpy, sys\nsys.argv[0] = ${JSON.stringify(python.script)}\nresult = runpy.run_path(sys.argv[0])['main']()\nassert os.stat(sys.argv[3]).st_mode & 0o777 == 0o600\nassert not os.path.islink(sys.argv[3])\nsys.exit(result)` },
        async main(argv, io) {
          const out = await main(argv, io);
          assert.equal(io.fs.readFile("ordinary").toString(), "original");
          assert.equal(io.fs.readdir(".").some((p) => p.endsWith(".tmp")), false);
          if (ok) {
            assert.equal(fs.lstatSync(io.fs.resolve(dest)).mode & 0o777, 0o600);
            assert.equal(io.fs.readlink!(dest), null);
          }
          return out;
        },
        flagSets, clock: now,
        volatile: [...at, { name: "tmp-suffix", pattern: /[a-z0-9_]{8}(?=\.tmp')/, reason: "random tempfile suffix; retain basename and paths" },
          ...(dest === "state-dir/.." ? [{ name: "tmp-dir", pattern: /(?<=(?:Invalid argument|Device or resource busy): ')[^'\n]+(?=\/\.\.\.)/, reason: "the recorder cannot substitute cwd before a basename starting with '..'" }] : [])],
        argv: ["sample", "--state", dest, "--fixture", "host", "--limits", "{}"],
        files: { host: "{}", ordinary: "original", "pressure.json": "old" },
        setup({ cwd }) {
          fs.mkdirSync(path.join(cwd, "state-dir"));
          fs.mkdirSync(path.join(cwd, "readonly"), { mode: 0o500 });
          fs.symlinkSync("ordinary", path.join(cwd, "link-to-file"));
        },
      });
      for (const r of results) {
        assert.equal(r.comparison.equal, true, JSON.stringify(r.comparison.diffs));
        assert.equal(r.ts.exit, ok ? 0 : 1);
      }
    });
  }
});

test("sample exits one with FileExistsError when the state parent is a file", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const results = await runLive(py, {
    python, main, flagSets, clock: now, volatile: [],
    argv: ["sample", "--state", "parent/state.json", "--fixture", "host.json", "--limits", "{}"],
    files: { "host.json": "{}", parent: "regular file" },
  });
  const expected = process.platform === "win32" ? "[WinError 183] Cannot create a file when that file already exists" : "[Errno 17] File exists";
  assert.equal(results.length, flagSets.length);
  for (const r of results) {
    assert.equal(r.comparison.equal, true, JSON.stringify(r.comparison.diffs));
    assert.equal(r.python.exit, 1);
    assert.equal(r.ts.exit, 1);
    assert.ok(r.ts.stderr.startsWith(`FileExistsError: ${expected}: '`), r.ts.stderr);
    assert.ok(r.ts.stderr.endsWith(`parent'${eol}`), r.ts.stderr);
  }
});
