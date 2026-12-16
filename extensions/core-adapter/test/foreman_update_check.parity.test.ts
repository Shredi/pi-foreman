import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { request } from "node:http";
import * as path from "node:path";
import { test } from "node:test";
import { main, REGISTRY } from "../foreman-update-check.ts";
import { opOfRecord } from "../parity-ports.ts";
import { pySourceFile } from "./_fuzz-py.ts";
import { pyBatch } from "./_parity-fuzz.ts";
import { emptyRecord, needPython, runLive } from "./_parity.ts";
import { TARGETS } from "./parity-fuzz-targets.ts";

const script = path.resolve(import.meta.dirname, "../../../scripts/foreman_update_check.py");
const flagSets = [["-X", "utf8", "-E", "-s"], ["-E", "-s"]];
const eol = process.platform === "win32" ? "\r\n" : "\n";
const lock = "état/更新.json";
const agent = "agent-日本";
const server = String.raw`
const http = require('node:http');
const hits = {};
const routes = {
  '/@scope%2Fname': [200, JSON.stringify({'dist-tags': {latest: '2.0.0'}, versions: {'2.0.0': {}, '1.2.0': {}, '2.1.0-beta.1': {}}, time: {'2.0.0': null}})],
  '/fallback': [200, JSON.stringify({'dist-tags': {latest: '1.1.0'}, versions: {}, time: {'1.1.0': '2026-10-04T10:00:00Z'}})],
  '/pi-claude-bridge': [200, JSON.stringify({'dist-tags': {latest: '0.5.0'}})],
  '/500': [500, 'failure'],
  '/bad-json': [200, '{bad'],
  '/no-tags': [200, '{}'],
};
const s = http.createServer((req, res) => {
  if (req.url === '/_hits') return res.end(JSON.stringify(hits));
  const side = req.headers['x-parity-side'] || (req.headers['user-agent'] || '').startsWith('Python-urllib') && 'python' || 'unexpected';
  const key = side + ':' + req.headers.accept + ':' + req.url;
  hits[key] = (hits[key] || 0) + 1;
  const [status, body] = routes[req.url] || [404, 'missing'];
  res.writeHead(status, {'content-type': 'application/json'});
  res.end(body);
});
s.listen(0, '127.0.0.1', () => process.send(s.address().port));
`;

function assertParity(results: Awaited<ReturnType<typeof runLive>>, exit: number): void {
  assert.equal(results.length, flagSets.length);
  for (const result of results) {
    assert.equal(result.comparison.equal, true, `${result.flags.join(" ")}: ${JSON.stringify(result.comparison.diffs)}`);
    assert.equal(result.ts.exit, exit, result.ts.stderr);
  }
}

test("real local HTTP parity, request counts and positive/error rows on both flag sets", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const child = spawn(process.execPath, ["-e", server], { stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    const port: unknown = await Promise.race([once(child, "message").then(([port]) => port), closed.then(() => { throw new Error("local registry child closed before readiness"); })]);
    assert.ok(typeof port === "number");
    const base = `http://127.0.0.1:${port}/`;
    const python = { code: `
import os, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(path.dirname(script))})
import foreman_update_check as uc
uc.ROOT = Path.cwd()
uc.REGISTRY = ${JSON.stringify(base)}
os.environ['PI_CODING_AGENT_DIR'] = ${JSON.stringify(agent)}
if os.name == 'nt':
    older = uc.older_sessions
    uc.older_sessions = lambda directory, current: older(directory, current, alive=lambda pid: pid == 1)
sys.argv[0] = 'foreman_update_check.py'
sys.exit(uc.main())
` };
    const pkg = (name: string, version = "1.0.0") => ({ name, version });
    const packages = [{ ...pkg("@scope/name"), notes: "https://example.test/é/v{version}\r\n続き" }, pkg("fallback"), pkg("404"), pkg("500"), pkg("bad-json"), pkg("no-tags"), pkg("fork", "git+ssh://git@example.test/fork"), { ...pkg("local"), mode: "local" }];
    const packageRoot = ".";
    const argv = ["--lo", lock, "--js"];
    const rec = emptyRecord();
    rec.argv = argv;
    assert.equal(opOfRecord("foreman_update_check", rec), "json");
    const fetchRegistry: typeof fetch = (url, opts) => {
      assert.ok(typeof url === "string" && url.startsWith(REGISTRY));
      const headers = new Headers(opts?.headers);
      headers.set("x-parity-side", "ts");
      return fetch(base + url.slice(REGISTRY.length), { ...opts, headers });
    };
    const stamp = { heartbeatAt: "2099-01-01T00:00:00Z", sessionId: "旧セッション", label: "révision", parentIntercom: "fm-parent", pid: true, harness: { version: "0.1.0", commit: null } };
    const files = { [lock]: JSON.stringify({ packages }, null, 2).replace(/\n/g, "\r\n"), "package.json": '{"version":"2.0.0"}', [`${agent}/pi-foreman/state/live/古い.json`]: JSON.stringify(stamp) };
    const spawnGit: NonNullable<Parameters<typeof runLive>[1]["spawn"]> = async (command, args, opts) => {
      assert.equal(command, "git");
      assert.deepEqual(args, ["-C", ".", "rev-parse", "HEAD"]);
      assert.equal(opts.timeoutMs, 3000);
      return { code: 128, stdout: "", stderr: "", timedOut: false };
    };
    const probe = process.platform === "win32" ? t.mock.method(process, "kill", (pid: number, sig?: string | number) => pid === 1 && sig === 0) : undefined;
    const shared = { python, main: (args: string[], io: Parameters<typeof main>[1]) => main(args, { ...io, env: { ...io.env, PI_CODING_AGENT_DIR: agent } }), flagSets, packageRoot, fetch: fetchRegistry, spawn: spawnGit, env: { NO_PROXY: "127.0.0.1" } };
    try {
      const results = await runLive(py, { ...shared, argv, files });
      assertParity(results, 0);
      for (const result of results) {
        assert.ok(result.ts.stdout.endsWith(eol));
        const { packages: rows, olderSessions } = JSON.parse(result.ts.stdout);
        assert.deepEqual(rows[0], { name: "@scope/name", pinned: "1.0.0", latest: "2.0.0", newer: [{ version: "1.2.0", published: null }, { version: "2.0.0", published: "None" }], notes: "https://example.test/é/v2.0.0\r\n続き", error: null });
        assert.deepEqual(rows[1].newer, [{ version: "1.1.0", published: "2026-10-04" }]);
        assert.deepEqual(rows.slice(2, 6).map((row: { error: string }) => row.error), ["HTTP 404", "HTTP 500", "registry unreachable (JSONDecodeError)", "no latest version in the registry answer"]);
        assert.equal(rows[6].fork, true);
        assert.equal(rows[7].name, "pi-claude-bridge");
        assert.equal(rows[7].pinned, null);
        assert.equal(rows[7].latest, "0.5.0");
        assert.deepEqual(olderSessions, [{ sessionId: stamp.sessionId, label: stamp.label, cwd: "", pid: true, restart: "foreman session restart révision" }]);
      }
      // Text renders the note's original CRLF through the stream translator; unlike JSON it is not escaped.
      const ascii = [{ ...packages[0], notes: "https://example.test/v{version}\r\ncontinued" }, ...packages.slice(1)];
      const text = await runLive(py, { ...shared, argv: argv.slice(0, -1), files: { [lock]: JSON.stringify({ packages: ascii }), "package.json": files["package.json"] } });
      assertParity(text, 0);
      for (const r of text) assert.ok(r.ts.stdout.includes(`  notes: https://example.test/v2.0.0\r${eol}continued${eol}`));
    } finally { probe?.mock.restore(); }
    const response = await fetch(`${base}_hits`);
    assert.deepEqual(await response.json(), Object.fromEntries(["python", "ts"].flatMap((side) => ["@scope%2Fname", "fallback", "404", "500", "bad-json", "no-tags", "pi-claude-bridge"].map((name) => [`${side}:application/json:/${name}`, 4]))));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
});

test("direct script help, argparse and lock read errors perform no fetch", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  for (const [argv, exit, expected] of [
    [["--help"], 0, "Report newer versions of the pinned packages"],
    [["--json=oops"], 2, "ignored explicit argument 'oops'"],
    [["--lock"], 2, "expected one argument"],
    [["--wat"], 2, "unrecognized arguments: --wat"],
    [["--lock", "missing.json"], 2, "cannot read missing.json: No such file or directory"],
    [["--lock", "not-object.json"], 2, "cannot read not-object.json: not an object"],
    [["--lock", "bad.json"], 2, "Expecting value: line 2 column 6 (char 7)"],
  ] as const) {
    const results = await runLive(py, { python: { script }, main, flagSets, argv: [...argv], files: { "not-object.json": "[]", "bad.json": '{\r\n"é": x}' } });
    assertParity(results, exit);
    for (const r of results) {
      const output = exit === 0 ? r.ts.stdout : r.ts.stderr;
      assert.ok(output.includes(expected), `${argv.join(" ")}: ${JSON.stringify(output)}`);
    }
  }
});

test("direct offline refused proxy exits zero and names URLError", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const env = { HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "" };
  const results = await runLive(py, {
    python: { script }, main, flagSets, env, argv: ["--lock", "lock.json", "--json"], files: { "lock.json": "{}" }, packageRoot: ".",
    // Connect to the actual proxy endpoint: fetch() itself blocks port 1 without connecting.
    fetch: (url, opts) => new Promise((_resolve, reject) => {
      assert.ok(typeof url === "string");
      const req = request(env.HTTPS_PROXY, { method: "CONNECT", path: new URL(url).hostname + ":443", signal: opts?.signal ?? undefined });
      req.on("error", reject);
      req.on("connect", (_response, socket) => { socket.destroy(); reject(new Error("expected proxy connection refusal")); });
      req.end();
    }),
    spawn: async () => ({ code: 128, stdout: "", stderr: "", timedOut: false }),
  });
  assertParity(results, 0);
  for (const r of results) assert.equal(JSON.parse(r.ts.stdout).packages[0].error, "registry unreachable (URLError)");
});

test("direct text mode reports a running older session on both flag sets", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const results = await runLive(py, {
    python: { script }, main, flagSets, packageRoot: ".", argv: ["--lock", "lock.json"],
    env: { PATH: "" },
    files: { "lock.json": '{"pi":{"name":"pi-claude-bridge","version":"github:example/fixture"}}' },
    setup({ agentDir }) {
      const live = path.join(agentDir, "pi-foreman", "state", "live");
      fs.mkdirSync(live, { recursive: true });
      fs.writeFileSync(path.join(live, "old.json"), JSON.stringify({
        heartbeatAt: "2099-01-01T00:00:00Z", sessionId: "old", label: "old-worker",
        parentIntercom: "fm-parent", pid: process.pid,
      }));
    },
    spawn: async () => ({ code: 128, stdout: "", stderr: "", timedOut: false }),
  });
  assertParity(results, 0);
  for (const result of results) assert.ok(result.ts.stdout.endsWith(
    `1 running session still runs older pi-foreman code (an update does not reach a running session); restart it:${eol}  old-worker: foreman session restart old-worker${eol}`,
  ));
});

test("direct live scan skips invalid JSON, missing heartbeat and invalid ISO timestamp", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const results = await runLive(py, {
    python: { script }, main, flagSets, packageRoot: ".", argv: ["--lock", "lock.json", "--json"],
    files: { "lock.json": '{"pi":{"name":"pi-claude-bridge","version":"github:example/fixture"}}' },
    setup({ agentDir }) {
      const live = path.join(agentDir, "pi-foreman", "state", "live");
      fs.mkdirSync(live, { recursive: true });
      for (const [name, content] of [["broken", "{broken"], ["missing", "{}"], ["invalid", '{"heartbeatAt":"not a date"}']]) {
        fs.writeFileSync(path.join(live, `${name}.json`), content!);
      }
    },
    spawn: async () => ({ code: 128, stdout: "", stderr: "", timedOut: false }),
  });
  assertParity(results, 0);
  for (const r of results) assert.deepEqual(JSON.parse(r.ts.stdout).olderSessions, []);
});

test("Path spelling for lock, agent directory, and HOME; malformed live stamps are ignored", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const shapes = (p: string) => [`${p}/`, `${p}/.`, `./${p}`, `missing/../${p}`, ""];
  const win = process.platform === "win32";
  for (const input of ["lock", "agent", "home"]) {
    for (const [i, raw] of shapes(input === "lock" ? "lock.json" : input).entries()) {
      await t.test(`${input}=${JSON.stringify(raw)}`, async () => {
        const live = (input === "home" ? "home/.pi/agent" : "agent") + "/pi-foreman/state/live/";
        const stamp = { heartbeatAt: "2099-01-01T00:00:00Z", sessionId: "valid", label: "keep", parentIntercom: "fm-parent", pid: true };
        const env: Record<string, string> = input === "agent" ? { PI_CODING_AGENT_DIR: raw } : {};
        if (input === "home") env[win ? "USERPROFILE" : "HOME"] = raw;
        // Observe root HOME='' without touching the actual /.pi/agent on the test host.
        const redirectRoot = input === "home" && raw === "" && !win;
        const python = { code: `
import os, sys
sys.path.insert(0, ${JSON.stringify(path.dirname(script))})
import foreman_update_check as uc
from pathlib import Path
${input !== "agent" ? "os.environ.pop('PI_CODING_AGENT_DIR', None)" : ""}
os.environ.update(${JSON.stringify(env)})
uc.ROOT = Path.cwd()
older = uc.older_sessions
uc.older_sessions = lambda directory, current: [] if ${redirectRoot ? "True" : "False"} and directory == '/.pi/agent' else older(directory, current, alive=lambda pid: True)
sys.exit(uc.main())
` };
        const probe = t.mock.method(process, "kill", (pid: number) => pid === 1);
        try {
          const results = await runLive(py, {
            python, flagSets, packageRoot: ".", argv: ["--lock", input === "lock" ? raw : "lock.json", "--json"],
            files: { "lock.json": '{"pi":{"name":"pi-claude-bridge","version":"github:example/fixture"}}', "package.json": '{"version":"2.0.0"}', [live + "a.json"]: "{broken", [live + "b.json"]: JSON.stringify({ ...stamp, heartbeatAt: undefined }), [live + "c.json"]: JSON.stringify({ ...stamp, heartbeatAt: "invalid" }), [live + "d.json"]: JSON.stringify(stamp) },
            spawn: async () => ({ code: 128, stdout: "", stderr: "", timedOut: false }),
            main: (argv, io) => {
              const merged = { ...io.env, ...env };
              if (input !== "agent") delete merged.PI_CODING_AGENT_DIR;
              if (redirectRoot) io.fs.readdir = (p) => { assert.equal(p, "/.pi/agent/pi-foreman/state/live"); return []; };
              return main(argv, { ...io, env: merged });
            },
          });
          assertParity(results, input === "lock" && (i === 4 || i === 3 && !win) ? 2 : 0);
          if (input !== "lock") for (const r of results) {
            const found = i < 3 || (i === 3 && win);
            assert.equal(JSON.parse(r.ts.stdout).olderSessions.length, found ? 1 : 0);
          }
        } finally { probe.mock.restore(); }
      });
    }
  }
});

test("update-check fuzz targets match Python tuple/ValueError and argparse results", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const inputs = ["", "1.2.3", "١.２.3+4-rc", "1.².0", "①", "𐩀", "²".repeat(240), "9".repeat(4301), "--js", "--jso", "--lo\x1f日本", "--json=bad", "--lock", "--help", "-h", "\r\n"];
  for (const suffix of ["vkey", "argparse"]) {
    const name = `foreman_update_check_${suffix}`;
    const target = TARGETS.find((entry) => entry.name === name);
    assert.ok(target?.py, name);
    const file = pySourceFile(name, target.py);
    const expected = pyBatch(py, { file, func: target.func, inputs });
    const actual = inputs.map((input) => ({ ok: JSON.parse(JSON.stringify(target.ts(input))) }));
    assert.deepEqual(actual, expected, name);
  }
});
