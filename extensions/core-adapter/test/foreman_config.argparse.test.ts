// Argparse behaviour of the foreman_config port against the live script, on explicit and seeded generated argv (unknown options, abbreviations, `--x=y`, `--`,
// missing values and required options, no subcommand, help), and the io-only checks of the port (no direct fs/spawn/fetch; a call to the outside fails the test).
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { runConfigWith, PACKAGE_ROOT } from "../foreman-config-cli.ts";
import { checkPortFile, createFileRoot, needPython, runLive, type PortIo, type PortMain } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SCRIPT = path.join(PACKAGE_ROOT, "scripts", "foreman_config.py");
const FLAGS = [["-X", "utf8", "-E", "-s"], ["-I"]];
const DEFAULTS = fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.defaults.json"), "utf8");
const SCHEMA = fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.schema.json"), "utf8");
const PKG = { "../pkg/config/foreman.defaults.json": DEFAULTS, "../pkg/config/foreman.schema.json": SCHEMA };
const main: PortMain = (argv, io: PortIo) => runConfigWith(argv, io, { root: path.join(path.dirname(io.cwd), "pkg"), platform: process.platform });

const FIXED: string[][] = [
  [], ["-h"], ["--help"], ["merged", "-h"], ["validate", "--help"], ["resolve", "-h"], ["display-name", "-h"], ["generate-subagents", "-h"], ["apply-preset", "-h"],
  ["merged", "--zz"], ["--zz"], ["--json", "merged"], ["merged", "--json", "--json"], ["merged", "--proj", "x"], ["merged", "--project", "x"], ["merged", "--project-d=x"],
  ["merged", "--trusted"], ["merged", "--t"], ["merged", "--s", "{}"], ["merged", "--l", "a.json"], ["merged", "--l3=a.json"], ["merged", "--agent-dir"], ["merged", "--agent-dir", "--json"],
  ["merged", "--user-file"], ["merged", "--user"], ["merged", "--u", "x"], ["merged", "--provider"], ["merged", "--pro", "x"], ["merged", "--p", "x"], ["merged", "--a", "x"], ["merged", "--j"],
  ["merged", "--", "x"], ["merged", "--"], ["merged", "x"], ["validate", "x", "y"], ["merged", "--json=1"], ["merged", "--trusted-project=1"], ["merged", "-x"], ["merged", "-j"],
  ["resolve"], ["resolve", "--role", "x"], ["resolve", "--provider", "x"], ["resolve", "--role"], ["resolve", "--ro", "x", "--pr", "y"], ["resolve", "--role=x", "--provider=y"],
  ["display-name"], ["display-name", "--role"], ["display-name", "--ro", "builder"], ["display-name", "--role", "a", "--role", "b"],
  ["generate-subagents", "--zz"], ["generate-subagents", "x"], ["generate-subagents", "--json"],
  ["apply-preset"], ["apply-preset", "--zz"], ["apply-preset", "a", "b"], ["apply-preset", "--foreman"], ["apply-preset", "--fo", "m", "x"], ["apply-preset", "--dry", "x"],
  ["apply-preset", "--json", "x"], ["apply-preset", "--agent-dir"], ["apply-preset", "--a", "z", "x"],
  ["zap"], ["merg"], ["mer"], ["val"], ["res"], ["display"], ["display-nam"], ["gen"], ["apply"], [""], ["MERGED"], ["it's"], ["--", "merged"], ["--", "--", "merged"],
  ["merged", "--session-json"], ["merged", "--session-json", "-"], ["merged", "--session-json", "--json"], ["merged", "--l3"], ["merged", "--l3", "-x"], ["merged", "--agent-dir", "-x"],
  ["merged", "--agent-dir", "-"], ["merged", "--agent-dir=--json"], ["merged", "--agent-dir", "--"], ["merged", "--", "--agent-dir"],
  ["merged", "ü"], ["merged", "--ünï"], ["merged", "--ünï=1"],
];
const POOL = ["merged", "validate", "resolve", "display-name", "generate-subagents", "apply-preset", "--json", "--role", "builder", "--provider", "x", "--agent-dir", "../agent", "--trusted-project",
  "--project-dir", ".", "--session-json", "{}", "--l3", "a.json", "--user-file", "u.json", "--", "-x", "--zz", "--ro", "--prov", "--proj", "--agent", "--dry-run", "--foreman", "name", "-h", "=", "--role=x", "--json=1", ""];

function seeded(n: number): string[][] {
  let s = 0x2545f491;
  const rnd = (k: number): number => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    return (s >>> 8) % k;
  };
  const out: string[][] = [];
  for (let i = 0; i < n; i++) {
    const argv: string[] = rnd(5) === 0 ? [] : [POOL[rnd(6)]!];
    for (let j = rnd(5); j > 0; j--) argv.push(POOL[rnd(POOL.length)]!);
    out.push(argv);
  }
  return out;
}


/** True when the port declines the call (NOT_PORTED): the argv parsed as generate-subagents or apply-preset. */
async function declines(argv: string[]): Promise<boolean> {
  const { NOT_PORTED } = await import("../board.ts");
  const d = fs.realpathSync.native(mkTestTmp("cfg-probe-"));
  try {
    const io: PortIo = { spawn: async () => { throw new Error("no spawn"); }, fs: createFileRoot(d, { cwd: d }), now: () => 0, stdin: "", env: {}, cwd: d, fetch: async () => { throw new Error("no fetch"); } };
    return (await main(argv, io)) === NOT_PORTED;
  } finally {
    rmTestTmp(d);
  }
}

describe("foreman_config argparse parity", () => {
  const all = [...FIXED, ...seeded(150)];
  all.forEach((argv, i) => {
    test(`argv ${i}: ${JSON.stringify(argv).slice(0, 120)}`, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      if (await declines(argv)) return; // the writing ops run the Python script for real: the NOT_PORTED test below covers them
      for (const r of await runLive(py, { python: { script: SCRIPT }, main, argv, files: PKG, flagSets: [FLAGS[0]!] })) {
        if (r.comparison.equal) continue;
        // the one accepted exception (see ledger.parity.test.ts "known parity exception: argparse invalid-choice quoting"): the text of an invalid subcommand
        assert.deepEqual(r.comparison.diffs.map((d) => d.kind), ["stderr"], JSON.stringify(r.comparison.diffs).slice(0, 800));
        assert.equal(r.python.exit, 2);
        assert.equal(r.ts.exit, 2);
        assert.match(r.python.stderr, /argument cmd: invalid choice: /);
        assert.match(r.ts.stderr, /argument cmd: invalid choice: .* \(choose from 'merged', 'validate', 'resolve', 'generate-subagents', 'display-name', 'apply-preset'\)/);
        const strip = (x: string): string => x.replace(/, maybe you meant (?:'[^\n']*'|"[^\n"]*")\?/, "").replace(/\(choose from .*\)/, "(choose)");
        assert.equal(strip(r.ts.stderr), strip(r.python.stderr));
      }
    });
  });
  test("-I flag set on a sample", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    for (const argv of [[], ["merged", "--zz"], ["resolve"], ["-h"], ["apply-preset"], ["merged", "--proj", "."]]) {
      for (const r of await runLive(py, { python: { script: SCRIPT }, main, argv, files: PKG, flagSets: [FLAGS[1]!] })) assert.equal(r.comparison.equal, true, JSON.stringify(r.comparison.diffs).slice(0, 600));
    }
  });
  test("generate-subagents and apply-preset parse like Python, then the port declines the call (NOT_PORTED)", async () => {
    const d = fs.realpathSync.native(mkTestTmp("cfg-np-"));
    try {
      const io: PortIo = { spawn: async () => { throw new Error("no spawn"); }, fs: createFileRoot(d, { cwd: d }), now: () => 0, stdin: "", env: {}, cwd: d, fetch: async () => { throw new Error("no fetch"); } };
      const { NOT_PORTED } = await import("../board.ts");
      for (const argv of [["generate-subagents"], ["generate-subagents", "--json", "--agent-dir", "x"], ["apply-preset", "p"], ["apply-preset", "p", "--foreman", "m", "--dry-run"]]) {
        assert.equal(await main(argv, io), NOT_PORTED, JSON.stringify(argv));
      }
      assert.notEqual(await main(["generate-subagents", "--zz"], io), NOT_PORTED);
    } finally {
      rmTestTmp(d);
    }
  });
});

describe("foreman_config port is io-only", () => {
  test("port files hold no direct fs, spawn or fetch access", () => {
    for (const f of ["foreman-config-cli.ts", "configcore.ts", "configignored.ts", "configload.ts", "configvalue.ts", "fsroot-compat.ts", "pytext.ts", "pyjson.ts", "pynorm.ts", "pyshlex.ts", "ledgerargs.ts"]) {
      const hits = checkPortFile(path.join(PACKAGE_ROOT, "extensions", "core-adapter", f));
      // foreman-config-cli.ts names its own location with node:url and node:path (the package root); everything else must be clean
      const bad = hits.filter((h) => !(f === "foreman-config-cli.ts" && /node:(url|path)/.test(JSON.stringify(h))));
      assert.deepEqual(bad, [], f);
    }
  });
  test("a run touches only io.fs: a root with no files and throwing spawn/fetch still answers", async () => {
    const d = fs.realpathSync.native(mkTestTmp("cfg-io-"));
    try {
      const calls: string[] = [];
      const real = createFileRoot(d, { cwd: d });
      const io: PortIo = {
        spawn: async () => { throw new Error("spawn"); },
        fs: { ...real, readFile: (p) => { calls.push(p); return real.readFile(p); } },
        now: () => { throw new Error("clock"); },
        stdin: "", env: { HOME: d }, cwd: d, fetch: async () => { throw new Error("fetch"); },
      };
      const out = await runConfigWith(["merged", "--json"], io, { root: path.join(d, "nopkg"), platform: "linux" });
      assert.equal(out.exit, 2);
      assert.match(out.stderr, /^cannot read L1 defaults or schema: \[Errno 2\] No such file or directory: /);
      assert.ok(calls.length >= 1);
    } finally {
      rmTestTmp(d);
    }
  });
});
