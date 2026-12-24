// The TypeScript replay driver (tests/replay/driver.ts) end to end on the fake provider, plus pure checks of its helpers.
// The first TypeScript scenario: it proves the runner's `test_*.test.ts` path and the driver twin in CI.
// A missing Pi CLI always throws (driver.piCli names the paths tried), never skips; other missing prerequisites skip unless FOREMAN_REPLAY_REQUIRED=1.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { PROVIDER_A, PiRpc, Rig, bundledCheck, normaliseWake, piCli, piCliCandidates, pyText, shape, toolResults, waitUntil } from "./driver.ts";

const REAL_NODE = process.execPath;

function writeNpmProbe(t: TestContext, bin: string, calls: string, fallbackRoot: string) {
  if (bin.includes(path.delimiter)) {
    throw new Error(`Test shim directory ${JSON.stringify(bin)} contains PATH delimiter ${JSON.stringify(path.delimiter)}; use a temp directory without that character.`);
  }
  const script = path.join(bin, "npm-probe.cjs");
  fs.writeFileSync(script, `const fs = require("node:fs");
fs.writeFileSync(process.env.FOREMAN_TEST_NPM_PROBE_CALLS, process.argv.slice(2).join(" ") + "\\n");
console.log(process.env.FOREMAN_TEST_NPM_PROBE_ROOT);
`);
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(bin, "npm.cmd"), '@"%FOREMAN_TEST_NPM_PROBE_NODE%" "%FOREMAN_TEST_NPM_PROBE_SCRIPT%" %*\r\n');
  } else {
    fs.writeFileSync(path.join(bin, "npm"), '#!/bin/sh\nexec "$FOREMAN_TEST_NPM_PROBE_NODE" "$FOREMAN_TEST_NPM_PROBE_SCRIPT" "$@"\n', { mode: 0o755 });
  }
  // npmRootGlobal inherits process.env, not the env passed to resolvePiCli.
  for (const [key, value] of Object.entries({
    FOREMAN_TEST_NPM_PROBE_NODE: REAL_NODE,
    FOREMAN_TEST_NPM_PROBE_SCRIPT: script,
    FOREMAN_TEST_NPM_PROBE_CALLS: calls,
    FOREMAN_TEST_NPM_PROBE_ROOT: fallbackRoot,
  })) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
}

function managedPiFixture(home: string): string {
  const install = path.join(home, ".pi", "agent", "install");
  const cli = path.join(install, "releases", "1.2.0", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, "");
  fs.writeFileSync(path.join(install, "current-version"), "1.2.0\n");
  return cli;
}

function unavailable(): string | null {
  piCli(); // throws: no Pi CLI fails the run loudly instead of skipping every scenario
  try {
    bundledCheck();
  } catch (err) {
    return (err as Error).message; // any setup failure means "cannot replay here"
  }
  return null;
}

const REASON = unavailable();
if (REASON && process.env.FOREMAN_REPLAY_REQUIRED === "1") throw new Error(`replay prerequisites missing: ${REASON}`);

describe("driver helpers", () => {
  test("pyText prints a string as Python's %s does and anything else as its repr", () => {
    assert.equal(pyText("msg"), "msg");
    assert.equal(pyText(null), "None");
    assert.equal(pyText({ a: "x", b: [true, 1] }), "{'a': 'x', 'b': [True, 1]}");
  });

  test("Pi CLI candidates: a null npmRoot means the default lookup, as undefined does, without npm on a managed-only install", async (t) => {
    const { piCliCandidates } = await import(new URL("./driver.ts?case=null-root", import.meta.url).href) as typeof import("./driver.ts");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ts-driver-"));
    const prevExec = process.execPath;
    const prevPath = process.env.PATH;
    try {
      const bin = path.join(root, "bin");
      fs.mkdirSync(bin);
      const home = path.join(root, "home");
      const calls = path.join(root, "npm-calls");
      writeNpmProbe(t, bin, calls, path.join(root, "fallback"));
      process.execPath = path.join(bin, process.platform === "win32" ? "node.exe" : "node");
      process.env.PATH = bin;
      const managed = managedPiFixture(home);
      const candidates = piCliCandidates({}, null, home);
      assert.deepEqual(candidates, piCliCandidates({}, undefined, home));
      assert.equal(fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim() : null, null, "npm must not run");
      assert.equal(candidates.at(-1), managed);
    } finally {
      process.execPath = prevExec;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("Pi CLI candidates: FOREMAN_PI_CLI alone, else the global npm root, then the managed install", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ts-driver-"));
    try {
      const home = path.join(root, "home");
      const install = path.join(home, ".pi", "agent", "install");
      fs.mkdirSync(install, { recursive: true });
      fs.writeFileSync(path.join(install, "current-version"), "1.2.0\n");
      const pkg = ["@earendil-works", "pi-coding-agent"];
      assert.deepEqual(piCliCandidates({ FOREMAN_PI_CLI: "/x/cli.js" }, "/npm", home), ["/x/cli.js"]);
      assert.deepEqual(piCliCandidates({}, "/npm", home), [
        path.join("/npm", ...pkg, "dist", "bundle", "cli.js"),
        path.join(install, "releases", "1.2.0", "node_modules", ...pkg, "dist", "cli.js"),
      ]);
      const broken = () => {
        throw new Error("npm not found on PATH");
      };
      assert.deepEqual(piCliCandidates({}, broken, home), [path.join(install, "releases", "1.2.0", "node_modules", ...pkg, "dist", "cli.js")]);
      fs.writeFileSync(path.join(install, "current-version"), "../evil\n");
      assert.deepEqual(piCliCandidates({}, "", home), [path.join(install, "current-version")]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("npm probe rejects a PATH delimiter before writing files", (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ts-driver-"));
    try {
      const bin = path.join(root, `bin${path.delimiter}probe`);
      fs.mkdirSync(bin);
      assert.throws(() => writeNpmProbe(t, bin, path.join(bin, "npm-calls"), path.join(bin, "fallback")), {
        message: `Test shim directory ${JSON.stringify(bin)} contains PATH delimiter ${JSON.stringify(path.delimiter)}; use a temp directory without that character.`,
      });
      assert.deepEqual(fs.readdirSync(bin), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("Pi CLI default lookup tries the Node prefix, then the managed install, and only then npm", async (t) => {
    // Use a fresh cache; the scenario above resolves the real Pi CLI.
    const driver = new URL("./driver.ts", import.meta.url);
    driver.searchParams.set("case", "default-lookup");
    const { resolvePiCli } = await import(driver.href) as typeof import("./driver.ts");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ts-driver-"));
    const prevExec = process.execPath;
    const prevPath = process.env.PATH;
    try {
      const bin = path.join(root, "bin");
      fs.mkdirSync(bin);
      const fallbackRoot = path.join(root, "fallback");
      const calls = path.join(root, "npm-calls");
      writeNpmProbe(t, bin, calls, fallbackRoot);
      process.execPath = path.join(bin, process.platform === "win32" ? "node.exe" : "node");
      process.env.PATH = bin;
      const env = { APPDATA: path.join(root, "appdata") };
      const home = path.join(root, "home");
      const pkg = ["@earendil-works", "pi-coding-agent"];
      const bundle = (...dirs: string[]) => path.join(...dirs, ...pkg, "dist", "bundle", "cli.js");
      const prefix = process.platform === "win32" ? [bundle(env.APPDATA, "npm", "node_modules"), bundle(bin, "node_modules")] : [bundle(root, "lib", "node_modules")];
      const managed = managedPiFixture(home);
      const fallback = bundle(fallbackRoot);
      for (const cli of [...prefix, fallback]) {
        fs.mkdirSync(path.dirname(cli), { recursive: true });
        fs.writeFileSync(cli, "");
      }
      for (const cli of [...prefix, managed]) {
        assert.equal(resolvePiCli(env, undefined, home), cli);
        assert.equal(fs.existsSync(calls), false, "npm was not needed");
        fs.unlinkSync(cli);
      }
      assert.equal(resolvePiCli(env, undefined, home), fallback);
      assert.equal(fs.existsSync(calls), true, "npm was the last resort");
      fs.unlinkSync(fallback);
      assert.throws(() => resolvePiCli(env, undefined, home), (err: Error) => [...prefix, managed, fallback].every((cli) => err.message.includes(cli)));
    } finally {
      process.execPath = prevExec;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("Pi CLI default lookup falls back to npm in a quoted temp path", async (t) => {
    const { resolvePiCli } = await import(new URL("./driver.ts?case=quoted-default-lookup", import.meta.url).href) as typeof import("./driver.ts");
    const win = process.platform === "win32";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), win ? "pf-ts-driver with ' &-" : "pf-ts-driver with ' & \" $HOME `tick` \\ quotes-"));
    const prevExec = process.execPath;
    const prevPath = process.env.PATH;
    try {
      const bin = path.join(root, "bin");
      fs.mkdirSync(bin);
      const calls = path.join(root, "npm-calls");
      const fallbackRoot = path.join(root, "fallback");
      writeNpmProbe(t, bin, calls, fallbackRoot);
      process.execPath = path.join(bin, win ? "node.exe" : "node");
      process.env.PATH = bin;
      const fallback = path.join(fallbackRoot, "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
      fs.mkdirSync(path.dirname(fallback), { recursive: true });
      fs.writeFileSync(fallback, "");
      assert.equal(resolvePiCli({}, undefined, path.join(root, "home")), fallback);
      assert.equal(fs.readFileSync(calls, "utf8").trim(), "root -g");
      const launcher = fs.readFileSync(path.join(bin, win ? "npm.cmd" : "npm"), "utf8");
      for (const file of [calls, fallbackRoot]) {
        assert.ok(!launcher.includes(path.sep + path.basename(file)), "npm probe paths must not be shell source");
      }
    } finally {
      process.execPath = prevExec;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("normaliseWake replaces urls, timestamps, paths, ids, PR numbers and durations", () => {
    assert.equal(
      normaliseWake("see https://example.test/x at 2026-01-02T03:04:05Z in /tmp/a/b.txt for w12 PR #34 took 5s"),
      "see <url> at <ts> in <path> for <id> PR #<n> took <dur>",
    );
  });

  test("shape keeps the golden keys and drops readonly_state_diff", () => {
    assert.deepEqual(
      shape([{ event: "a", role: "r", ts: 1, latency: 2 }, { event: "readonly_state_diff", role: "x" }, { event: "b", exit: 0, tokens: 5 }]),
      [{ event: "a", role: "r" }, { event: "b", exit: 0 }],
    );
  });
});

describe("driver end to end", { skip: REASON ? `replay prerequisites missing: ${REASON}` : false }, () => {
  let rig: Rig;
  let pi: PiRpc;

  before(() => {
    const script = { foreman: { ts: [{ tools: [{ name: "read", arguments: { path: "a.txt" } }] }, { text: "done" }] } };
    rig = new Rig("tsdriver", script);
    fs.writeFileSync(path.join(rig.project, "a.txt"), "ts-driver-marker\n");
  });

  after(async () => {
    await rig?.close();
  });

  test("a prompt runs the scripted tool call and settles; the trace records the run", async () => {
    pi = await rig.start(PROVIDER_A);
    assert.match(await pi.sessionId(), /\S/);
    const records = await pi.prompt("go [[replay:ts]]");
    const results = toolResults(records, "read");
    assert.equal(results.length, 1, JSON.stringify(records.map((r) => r.type)));
    assert.equal(results[0]?.[1], false);
    assert.match(results[0]?.[2] ?? "", /ts-driver-marker/);
    const traces = await rig.waitTrace((t) => Object.values(t).some((recs) => recs.some((r) => r.event === "session_start")), { timeout: 30 });
    assert.ok(Object.keys(traces).length > 0);
    await pi.close();
  });

  test("a rig's Pi starts the detached package check only when the case asks for it", async (t) => {
    // a rig of its own: a check that ran in this agent dir today would hide the start
    const own = new Rig("tscheck", { foreman: { ts: [{ text: "done" }] } });
    t.after(() => own.close());
    // Loaded into Pi: notes the start of the check instead of making it, so no process outlives the rig.
    const log = path.join(own.root, "checks.log");
    const hook = path.join(own.root, "note-check.mjs");
    fs.writeFileSync(hook, `import cp from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const spawn = cp.spawn;
cp.spawn = (cmd, args, ...rest) => {
  if (!Array.isArray(args) || !args.some((a) => String(a).endsWith("foreman_pkg_updates.mjs"))) return spawn(cmd, args, ...rest);
  fs.appendFileSync(${JSON.stringify(log)}, "check\\n");
  return Object.assign(new EventEmitter(), { unref() {} });
};
syncBuiltinESMExports();
`);
    const checkStarted = () => fs.existsSync(log);
    const run = async (env: Record<string, string>, settled?: () => Promise<unknown>) => {
      const p = await own.start(PROVIDER_A, { env: { NODE_OPTIONS: `--import ${pathToFileURL(hook)}`, ...env } });
      await p.prompt("go [[replay:ts]]");
      await settled?.();
      await p.close();
    };
    await run({});
    assert.equal(checkStarted(), false, "the default rig environment");
    // the session does not wait for the start of the check, so a settled turn does not prove it: wait for the record before the close
    await run({ PI_OFFLINE: "0" }, () => waitUntil(checkStarted, { timeout: 30, describe: () => "no check started with PI_OFFLINE 0" }));
  });
});
