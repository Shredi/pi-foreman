import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { createServer, type Socket } from "node:net";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { agentDirFlag, check, entries, fetchRegistry, FOOTER, harnessId, isStable, main, olderLines, olderSessions, pidAlive, REGISTRY, render, TIMEOUT, vkey } from "../foreman-update-check.ts";
import { GITHUB_API, sourceBudget } from "../forksource.ts";
import { guardedIo } from "../paritykit.ts";
import { type PyDict, pyJsonParse } from "../pyjson.ts";
import { github, PIN, type Fake } from "./_forkrig.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const now = Date.parse("2026-11-20T09:00:00Z");
const current = { version: "2.0.0", commit: "abc1234" };
const model = (value: object): PyDict => pyJsonParse(JSON.stringify(value)) as PyDict;
const spec = `github:me/fork#${PIN}`;
const pkg = { name: "pi-subagents", version: "0.75.0", mode: "install", notes: "https://example.test/v{version}" };
const doc = { "dist-tags": { latest: "0.77.0" }, versions: Object.fromEntries(["0.75.0", "0.76.0", "0.77.0", "0.78.0-beta.1"].map((v) => [v, {}])), time: { "0.76.0": "2026-10-04T10:00:00Z", "0.77.0": "2026-10-06T10:00:00Z" } };
const eol = process.platform === "win32" ? "\r\n" : "\n";

function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(mkTestTmp("pf-update-twins-"));
  t.after(() => rmTestTmp(dir));
  const agent = path.join(dir, "agent");
  const io = guardedIo(dir, {
    packageRoot: dir, now: () => now, env: { HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: agent },
    spawn: async () => ({ code: 0, stdout: "abc1234\n", stderr: "", timedOut: false }),
  });
  io.fs.writeFile("package.json", JSON.stringify({ version: current.version }));
  io.fs.writeFile("packages.lock.json", JSON.stringify({ pi: { name: "pi-missing", version: "1.0.0" }, packages: [pkg, { name: "pi-foreman", mode: "local" }] }));
  const live = path.join(agent, "pi-foreman", "state", "live");
  io.fs.mkdir(live);
  const stamp = (name: string, value: object, heartbeat = now) => io.fs.writeFile(path.join(live, `${name}.json`), JSON.stringify({ heartbeatAt: new Date(heartbeat).toISOString(), state: "idle", ...value }));
  return { dir, io, agent, stamp };
}

test("lock uses Path syntax but keeps the raw spelling in its diagnostic", async (t) => {
  const { io } = fixture(t);
  io.fetch = async () => new Response('{"dist-tags":{"latest":"1.0.0"}}');
  for (const raw of ["packages.lock.json/", "packages.lock.json/.", "./packages.lock.json"]) {
    assert.equal((await main(["--lock", raw], io)).exit, 0, raw);
  }
  if (process.platform !== "win32") {
    const raw = "missing/../packages.lock.json";
    assert.equal((await main(["--lock", raw], io)).stderr, `cannot read ${raw}: No such file or directory${eol}`);
  }
  assert.equal((await main(["--lock", ""], io)).exit, 2);
});

test("agent and home fallback keep missing parent components in live paths", async (t) => {
  const { io, stamp } = fixture(t);
  stamp("old", { sessionId: "old", pid: 1, label: "old", parentIntercom: "fm-parent" });
  io.fetch = async () => new Response('{"dist-tags":{"latest":"1.0.0"}}');
  const probe = t.mock.method(process, "kill", () => true);
  const win = process.platform === "win32";
  try {
    for (const [i, raw] of ["agent/", "agent/.", "./agent", "missing/../agent", ""].entries()) {
      io.env.PI_CODING_AGENT_DIR = raw;
      const output = await main(["--json"], io);
      assert.equal(JSON.parse(output.stdout).olderSessions.length, i < 3 || (win && i === 3) ? 1 : 0, raw);
    }
    delete io.env.PI_CODING_AGENT_DIR;
    const live = ["home", ".pi", "agent", "pi-foreman", "state", "live"].join(path.sep);
    io.fs.mkdir(live);
    io.fs.writeFile(path.join(live, "old.json"), JSON.stringify({ sessionId: "old", pid: 1, heartbeatAt: new Date(now).toISOString() }));
    const original = io.fs.readdir.bind(io.fs);
    for (const [i, raw] of ["home/", "home/.", "./home", "missing/../home", ""].entries()) {
      io.env[win ? "USERPROFILE" : "HOME"] = raw;
      io.fs.readdir = i === 4 ? (p) => { assert.equal(p, `${win ? "" : "/"}${[".pi", "agent", "pi-foreman", "state", "live"].join(path.sep)}`); return []; } : original;
      const output = await main(["--json"], io);
      assert.equal(JSON.parse(output.stdout).olderSessions.length, i < 3 || (win && i === 3) ? 1 : 0, raw);
    }
  } finally { probe.mock.restore(); }
});

test("newer versions, prerelease skip, dates and notes", async () => {
  const row = await check(model(pkg), () => model(doc));
  assert.deepEqual(row.get("newer"), [model({ version: "0.76.0", published: "2026-10-04" }), model({ version: "0.77.0", published: "2026-10-06" })]);
  assert.equal(row.get("notes"), "https://example.test/v0.77.0");
  assert.deepEqual(vkey("١.２.3+4-rc"), [1n, 2n, 3n, 4n, 0n]);
  assert.throws(() => vkey("1.².0"), { type: "ValueError", message: "invalid literal for int() with base 10: '²'" });
  assert.equal(isStable("١.２.3"), true);
  assert.equal(isStable("1.2.3\n"), false);
});

test("text, JSON, HTTP errors, offline exit zero and unreadable lock", async (t) => {
  const { io } = fixture(t);
  io.fetch = async (url) => {
    assert.ok(typeof url === "string");
    return url.endsWith("/pi-subagents") ? Response.json(doc) : new Response("", { status: 404 });
  };
  const text = await main([], io);
  assert.equal(text.exit, 0);
  assert.match(text.stdout, /pi-subagents: pinned 0\.75\.0, latest 0\.77\.0/);
  assert.match(text.stdout, /pi-missing: could not check \(HTTP 404\)/);
  assert.match(text.stdout, /pi-claude-bridge/);
  assert.ok(text.stdout.endsWith(FOOTER + eol));
  const json = await main(["--js"], io);
  assert.equal(json.exit, 0);
  assert.equal(JSON.parse(json.stdout).packages[1].latest, "0.77.0");
  io.fetch = async () => { throw new TypeError("fetch failed"); };
  const offline = await main([], io);
  assert.equal(offline.exit, 0);
  assert.match(offline.stdout, /could not check \(registry unreachable \(URLError\)\)/);
  io.fs.writeFile("packages.lock.json", "{nope");
  assert.equal((await main([], io)).exit, 2);
});

test("published lock has release notes for every pinned registry entry", () => {
  const lock = pyJsonParse(fs.readFileSync(new URL("../../../packages.lock.json", import.meta.url), "utf8")) as PyDict;
  for (const entry of entries(lock)) {
    const notes = entry.get("notes");
    assert.ok(typeof notes === "string");
    assert.match(notes, /\{version\}/);
  }
});

test("all git specs skip the registry and ask GitHub; main still checks other packages", async (t) => {
  const { io } = fixture(t);
  const seen: string[] = [];
  for (const version of [spec, spec.replace("github:", "git+https://github.com/"), spec.replace("github:", "git+ssh://git@github.com/")]) {
    const row = await check(model({ name: "pi-intercom", version }), (name) => { seen.push(name); return null; }, github().get);
    assert.equal(row.get("fork"), true);
    assert.equal(row.get("error"), null);
    assert.equal(render([row]).split("\n")[0], "pi-intercom: fork pin 01234567 of me/fork, source them/source");
  }
  assert.equal(seen.length, 0);
  io.fs.writeFile("packages.lock.json", JSON.stringify({ packages: [{ name: "pi-intercom", version: spec }, { name: "other", version: "1.0.0" }] }));
  const hub = github();
  io.fetch = async (url) => {
    assert.ok(typeof url === "string");
    if (url.startsWith(GITHUB_API)) return new Response((await hub.get(url.slice(GITHUB_API.length), 0)).body);
    seen.push(url);
    return Response.json(doc);
  };
  const result = await main([], io);
  assert.equal(result.exit, 0);
  assert.ok(result.stdout.includes(["pi-intercom: fork pin 01234567 of me/fork, source them/source", "  no new commits on main", "  the source has no GitHub releases", "other: "].join(eol)));
  assert.deepEqual(seen, [`${REGISTRY}other`, `${REGISTRY}pi-claude-bridge`]);
  assert.equal(hub.paths.length, 3);
});

test("the lines of a git pin: new commits and releases, each failed call, no address or commit", async () => {
  const lines = async (fake: Fake, version = spec) => render([await check(model({ name: "x", version }), () => null, github(fake).get, sourceBudget(() => 0))]).split("\n").slice(0, -1);
  const first = "x: fork pin 01234567 of me/fork, source them/source";
  assert.deepEqual(await lines({ ahead: { main: 18, v2: 4 }, releases: [{ tag_name: "v2", published_at: "2026-10-04T10:00:00Z" }, { tag_name: "v1" }] }), [
    first, `  18 new commits on main: https://github.com/me/fork/compare/${PIN}...them:source:main`, "  1 new release: v2 (2026-10-04)", "  to take them, see docs/install.md",
  ]);
  assert.deepEqual(await lines({ ahead: { v2: 1 }, releases: [{ tag_name: "v2" }] }), [first, "  no new commits on main", "  1 new release: v2 (?)", "  to take them, see docs/install.md"]);
  assert.deepEqual(await lines({ fail: { releases: "throw" } }), [first, "  no new commits on main", "  releases not checked (no answer)"]);
  assert.deepEqual(await lines({ fail: { "compare:main": { status: 500 } } }), [first, "  source not checked (HTTP 500)"]);
  assert.deepEqual(await lines({ fail: { repo: { status: 404 } } }), ["x: git pin 01234567 of me/fork", "  source not checked (HTTP 404)"]);
  assert.deepEqual(await lines({}, "github:me/fork"), ["x: git pin", "  source not checked (the pin names no commit)"]);
  assert.deepEqual(await lines({}, `git+ssh://git@example.test/fork#${PIN}`), ["x: git pin", "  source not checked (not a GitHub address)"]);
});

test("the GitHub calls of one run share 20 s; the registry rows still print", async (t) => {
  const { io } = fixture(t);
  io.fs.writeFile("packages.lock.json", JSON.stringify({ packages: [{ name: "one", version: spec }, { name: "two", version: spec }, { name: "other", version: "0.77.0" }] }));
  let clock = now;
  io.now = () => clock;
  const hub = github({ ahead: { main: 1 } });
  io.fetch = async (url) => {
    assert.ok(typeof url === "string");
    if (!url.startsWith(GITHUB_API)) return Response.json(doc);
    clock += 8000;
    return new Response((await hub.get(url.slice(GITHUB_API.length), 0)).body);
  };
  const { stdout } = await main([], io);
  assert.equal(hub.paths.length, 3);
  assert.ok(stdout.includes(["two: git pin 01234567 of me/fork", "  source not checked (no answer)", "other: pinned 0.77.0, latest 0.77.0", ""].join(eol)), stdout);
});

test("same older sessions and restart lines as Python, with current/dead/stale/done/self filtering", async (t) => {
  const { io, agent, stamp } = fixture(t);
  stamp("child", { sessionId: "child", label: "job", cwd: "/w/job", pid: 101, parentIntercom: "fm-parent", harness: { version: "1.0.0", commit: "old1234" } });
  stamp("plain", { sessionId: "plain", cwd: "/w/main", pid: 102 });
  stamp("current", { sessionId: "current", pid: 103, harness: current });
  stamp("dead", { sessionId: "dead", pid: 104 });
  stamp("stale", { sessionId: "stale", pid: 105 }, now - 200_000);
  stamp("done", { sessionId: "done", pid: 106, state: "done" });
  const expected = `quit it (/quit), then in /w/main: pi --session plain --agent-dir '${agent}'`;
  const out = olderSessions(agent, current, io, { me: 999, alive: (pid) => pid !== 104 });
  assert.deepEqual(out.map((s) => s.get("sessionId")), ["child", "plain"]);
  assert.deepEqual(out.map((s) => s.get("restart")), ["foreman session restart job", expected]);
  assert.deepEqual(olderLines(out), ["2 running sessions still run older pi-foreman code (an update does not reach a running session); restart each:", "  job: foreman session restart job", `  plain: ${expected}`]);
  assert.deepEqual(olderLines([]), []);
  assert.ok(!olderSessions(agent, current, io, { me: 101, alive: () => true }).some((s) => s.get("sessionId") === "child"));
  assert.deepEqual(await harnessId(io.packageRoot!, io), current);
});

test("heartbeat freshness uses ISO calendar/week dates, rejects invalid dates and orders filenames by code point", (t) => {
  const { io, agent } = fixture(t);
  const live = path.join(agent, "pi-foreman", "state", "live");
  for (const [file, heartbeatAt] of [
    ["𐀀.json", "2026-W47-5T10:00:00+0100"],
    ["\ue000.json", "20261120T085830Z"],
    ["stale.json", "2026-11-20T08:58:29.999999Z"],
    ["invalid.json", "2026-11-31T09:00:00Z"],
  ]) io.fs.writeFile(path.join(live, file!), JSON.stringify({ sessionId: file, pid: 42, heartbeatAt }));
  const found = olderSessions(agent, current, io, { me: -1, alive: () => true });
  assert.deepEqual(found.map((s) => s.get("sessionId")), ["\ue000.json", "𐀀.json"]);
});

test("uncaught version ValueError is an exit-one Python diagnostic", async (t) => {
  const { io } = fixture(t);
  io.fs.writeFile("packages.lock.json", '{"pi":{"name":"x","version":"²"}}');
  io.fetch = async () => Response.json(doc);
  assert.deepEqual(await main([], io), { exit: 1, stdout: "", stderr: `ValueError: invalid literal for int() with base 10: '²'${eol}` });
});

test("agent-dir flag only for non-default paths, shell-quoted", () => {
  assert.equal(agentDirFlag(path.join("/home/user", ".pi", "agent"), "/home/user"), "");
  assert.equal(agentDirFlag("", "/home/user"), "");
  assert.equal(agentDirFlag("/data/my agent", "/home/user"), " --agent-dir '/data/my agent'");
  assert.equal(agentDirFlag("/data/it's", "/home/user"), " --agent-dir '/data/it'\\''s'");
});

test("main reads env agent dir and includes its own outdated process; direct scan uses its explicit argument", async (t) => {
  const { io, agent, stamp } = fixture(t);
  stamp("mine", { sessionId: "mine", label: "env-job", pid: process.pid, parentIntercom: "fm-parent" });
  assert.deepEqual(olderSessions(agent, current, io), []);
  const json = await main(["--json"], io);
  assert.deepEqual(JSON.parse(json.stdout).olderSessions.map((s: { sessionId: string }) => s.sessionId), ["mine"]);
  io.env.PI_CODING_AGENT_DIR = path.join(agent, "empty");
  assert.equal(olderSessions(agent, current, io, { me: -1 })[0]?.get("sessionId"), "mine");
  assert.deepEqual(JSON.parse((await main(["--json"], io)).stdout).olderSessions, []);
});

test("integer PID checks preserve booleans and exact bigints, and never probe overflows", async (t) => {
  const { io, agent, stamp } = fixture(t);
  stamp("bool", { sessionId: "bool", pid: true });
  stamp("false", { sessionId: "false", pid: false });
  stamp("int", { sessionId: "int", pid: 42 });
  const live = path.join(agent, "pi-foreman", "state", "live");
  const raw = (pid: string) => `{"sessionId":"raw","heartbeatAt":${JSON.stringify(new Date(now).toISOString())},"pid":${pid}}`;
  io.fs.writeFile(path.join(live, "overflow.json"), raw("9007199254740993"));
  io.fs.writeFile(path.join(live, "float.json"), raw("42.0"));
  const probes: number[] = [];
  const found = olderSessions(agent, current, io, { platform: "linux", alive: (pid) => { probes.push(pid); return true; } });
  assert.deepEqual(probes, [1, 42]);
  assert.deepEqual(found.map((s) => s.get("pid")), [true, 42n, 9007199254740993n]);
  assert.deepEqual(olderSessions(agent, current, io, { platform: "win32", alive: () => true }).map((s) => s.get("pid")), [true, 42n]);
  // Model a host on which PID 1 is accessible on either OS, without signaling anything.
  const kill = t.mock.method(process, "kill", (pid: number, signal?: string | number) => { assert.equal(signal, 0); return pid === 1; });
  try {
    const res = await main(["--json"], io);
    assert.equal(JSON.parse(res.stdout).olderSessions[0].pid, true);
  } finally { kill.mock.restore(); }
});

test("PID liveness checks current and exited processes, nonpositive PIDs and Windows probe outcomes", async (t) => {
  const child = spawn(process.execPath, ["-e", ""], { windowsHide: true });
  await once(child, "close");
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(child.pid!), false);
  assert.equal(pidAlive(0), false);
  assert.equal(pidAlive(-1), false);
  const probe = t.mock.fn((pid: number, signal: number) => {
    assert.equal(signal, 0);
    if (pid === 2) throw Object.assign(new Error("denied"), { code: "EPERM" });
    if (pid === 3) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    return true;
  });
  assert.deepEqual([1, 2, 3].map((pid) => pidAlive(pid, "win32", probe)), [true, true, false]);
  assert.equal(probe.mock.callCount(), 3);
});

test("registry fetch uses scoped URL quoting, Accept header, timeout and strict Python JSON", async (t) => {
  const { io } = fixture(t);
  io.fetch = async (url, opts) => {
    assert.equal(url, `${REGISTRY}@s%2Fp%21%C3%A9%2B%27`);
    assert.deepEqual(opts?.headers, { Accept: "application/json" });
    assert.ok(opts?.signal instanceof AbortSignal);
    assert.equal(opts.signal.aborted, false);
    return new Response('{"n":9007199254740993}');
  };
  assert.equal(TIMEOUT, 10);
  assert.deepEqual(await fetchRegistry("@s/p!é+'", io), new Map([["n", 9007199254740993n]]));
  for (const [fetch, error] of [
    [async () => new Response("{}", { status: 500 }), "HTTP 500"],
    [async () => new Response("{not JSON"), "registry unreachable (JSONDecodeError)"],
    [async () => { throw new TypeError("fetch failed"); }, "registry unreachable (URLError)"],
  ] as const) {
    io.fetch = fetch;
    assert.equal((await check(model(pkg), (name) => fetchRegistry(name, io))).get("error"), error);
  }
});

test("registry header timeouts differ from refused connections", async (t) => {
  const { io } = fixture(t);
  const errorFor = async () => (await check(model(pkg), (name) => fetchRegistry(name, io))).get("error");
  for (const name of ["TimeoutError", "AbortError"]) {
    io.fetch = async () => { throw new DOMException("timed out", name); };
    assert.equal(await errorFor(), "registry unreachable (TimeoutError)");
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  io.fetch = async (_url, init) => new Promise((_resolve, reject) => {
    assert.ok(init?.signal);
    init.signal.addEventListener("abort", () => reject(new TypeError("fetch failed")), { once: true });
  });
  const timedOut = errorFor();
  t.mock.timers.tick(TIMEOUT * 1000);
  assert.equal(await timedOut, "registry unreachable (TimeoutError)");
  t.mock.timers.reset();
  io.fetch = async () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
  };
  assert.equal(await errorFor(), "registry unreachable (URLError)");
});

for (const scenario of ["progressing body", "stalled body", "stalled headers"] as const) {
  test(`registry inactivity timeout: ${scenario}`, async (t) => {
    const { io } = fixture(t);
    io.fs.writeFile("packages.lock.json", JSON.stringify({ packages: [{ name: "pi-claude-bridge", version: "1.0.0" }] }));
    t.mock.timers.enable({ apis: ["setTimeout"] });
    // Route the old total-deadline implementation through the same virtual clock.
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    const bytes = Buffer.from(JSON.stringify({ "dist-tags": { latest: "1.0.1" }, padding: " ".repeat(24) }));
    let body: ReadableStreamDefaultController<Uint8Array> | undefined;
    let cancelled = false;
    let signal: AbortSignal | undefined;
    io.fetch = async (_url, init) => {
      signal = init?.signal ?? undefined;
      assert.ok(signal);
      if (scenario === "stalled headers") {
        const abort = signal;
        return new Promise((_resolve, reject) => abort.addEventListener("abort", () => {
          const reason: unknown = abort.reason;
          reject(reason instanceof Error ? reason : new Error("aborted"));
        }, { once: true }));
      }
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { body = controller; },
        cancel() { cancelled = true; },
      }));
    };
    const done = main(["--json"], io);
    const advance = async (ms: number) => {
      t.mock.timers.tick(ms);
      await new Promise<void>((resolve) => setImmediate(resolve));
    };
    await advance(0);
    if (scenario === "progressing body") {
      for (let at = 0; at < bytes.length; at += 2) {
        await advance(500);
        assert.equal(signal?.aborted, false, "body progress should refresh the deadline");
        body!.enqueue(bytes.subarray(at, at + 2));
      }
      body!.close();
    } else {
      const deadline = TIMEOUT * 1000;
      if (scenario === "stalled body") {
        await advance(500);
        body!.enqueue(bytes.subarray(0, 2));
        await advance(0);
      }
      await advance(deadline - 1);
      assert.equal(signal?.aborted, false);
      await advance(2);
      assert.equal(signal?.reason?.name, "TimeoutError");
    }
    const result = await done;
    assert.equal(result.exit, 0);
    assert.equal(cancelled, scenario === "stalled body");
    const [{ latest, error }] = JSON.parse(result.stdout).packages;
    assert.deepEqual({ latest, error }, scenario === "progressing body"
      ? { latest: "1.0.1", error: null }
      : { latest: null, error: "registry unreachable (TimeoutError)" });
  });
}

test("real registry body failures distinguish TCP reset, early EOF and timeout after headers", async (t) => {
  const { io } = fixture(t);
  for (const [type, finish] of [["ConnectionResetError", (s: Socket) => s.resetAndDestroy()],
    ["IncompleteRead", (s: Socket) => s.end()], ["TimeoutError", () => {}]] as const) await t.test(type, async (t) => {
    let connection: Socket | undefined;
    const server = createServer((socket) => {
      connection = socket;
      socket.on("error", () => {});
      socket.once("data", () => socket.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => { connection?.destroy(); server.close(); await once(server, "close"); });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const controller = new AbortController();
    io.fetch = async (_url, init) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/`, { ...init, signal: controller.signal });
      assert.ok(connection);
      if (type === "TimeoutError") setImmediate(() => controller.abort(new DOMException("timed out", "TimeoutError")));
      else finish(connection);
      return response;
    };
    assert.equal((await check(model(pkg), (name) => fetchRegistry(name, io))).get("error"), `registry unreachable (${type})`);
  });
});

test("real local registry responses distinguish urllib transport, HTTP and decode failures", async (t) => {
  const { io } = fixture(t);
  const reply = (socket: Socket, status: number, body: Buffer | string, length = body.length) => {
    socket.end(Buffer.concat([Buffer.from(`HTTP/1.1 ${status} Result\r\nConnection: close\r\nContent-Length: ${length}\r\n\r\n`), Buffer.from(body)]));
  };
  const cases: [string, ((socket: Socket) => void) | null, string][] = [
    ["refused", null, "registry unreachable (URLError)"],
    ["end before headers", (s) => { s.end(); }, "registry unreachable (RemoteDisconnected)"],
    ["TCP reset", (s) => { s.resetAndDestroy(); }, "registry unreachable (ConnectionResetError)"],
    ["stalled headers", () => {}, "registry unreachable (TimeoutError)"],
    ["bad status line", (s) => { s.end("NOT_HTTP\r\n\r\n"); }, "registry unreachable (BadStatusLine)"],
    ["non-numeric status", (s) => { s.end("HTTP/1.1 xyz Bad\r\n\r\n"); }, "registry unreachable (BadStatusLine)"],
    ["out-of-range status", (s) => { s.end("HTTP/1.1 099 Bad\r\n\r\n"); }, "registry unreachable (BadStatusLine)"],
    ["missing status", (s) => { s.end("HTTP/1.1\r\n\r\n"); }, "registry unreachable (BadStatusLine)"],
    ["short body", (s) => reply(s, 200, "abcde", 100), "registry unreachable (IncompleteRead)"],
    ["bad UTF-8", (s) => reply(s, 200, Buffer.from([255])), "registry unreachable (UnicodeDecodeError)"],
    ["bad JSON", (s) => reply(s, 200, "{"), "registry unreachable (JSONDecodeError)"],
    ["404", (s) => reply(s, 404, ""), "HTTP 404"],
    ["500", (s) => reply(s, 500, ""), "HTTP 500"],
    ["missing tags", (s) => reply(s, 200, "{}"), "no latest version in the registry answer"],
    ["missing latest", (s) => reply(s, 200, '{"dist-tags":{}}'), "no latest version in the registry answer"],
  ];
  for (const [label, serve, error] of cases) await t.test(label, async (t) => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      socket.once("data", () => serve?.(socket));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const close = async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, "close");
    };
    if (serve) t.after(close);
    else await close();
    io.fetch = (_url, init) => fetch(`http://127.0.0.1:${address.port}/`, label === "stalled headers"
      ? { ...init, signal: AbortSignal.timeout(100) } : init);
    assert.equal((await check(model(pkg), (name) => fetchRegistry(name, io))).get("error"), error);
  });
});
