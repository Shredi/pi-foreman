// The start line, the detached daily check and `/foreman update-check` on the session side (updatestart.ts), and their wiring in the adapter.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { DAY, pkgRig, plantProgram, refs, sha, T0 } from "./_pkgrig.ts";
import { probeSpawner } from "./_probe-memo.ts";
import { r11Rig } from "./_r11rig.ts";
import { RUN_DIR, RUN_PHASE_FILE, updateDirName, updatesCwd, updatesDir, updatesStateFile } from "../pkgupdates.ts";
import type { SpawnOptions } from "../spawn.ts";
import { updateCheckReport, updatesAtStart, type StartInput } from "../updatestart.ts";

const cfg = (packages: string[], more = {}) => ({ config: { updates: { packages } }, errors: [], safetyFallback: false, ...more });

/** A start with everything the check needs, a day after the last one; `line` and `spawned` hold what it did. */
function starter(t: TestContext) {
  const rig = pkgRig(t);
  const lines: [string, string][] = [];
  const spawned: { cmd: string; args: string[]; cwd: string }[] = [];
  const start = async (more: Partial<StartInput> = {}) => {
    lines.length = spawned.length = 0;
    await updatesAtStart({
      reason: "startup", session: { isChild: false, agentDir: rig.agentDir, config: cfg(["pkg-a", "pkg-b"]) }, entries: [], env: {},
      notify: (text, level) => void lines.push([level, text]), spawn: (cmd, args, cwd) => void spawned.push({ cmd, args, cwd }),
      piRoot: async () => "/opt/pi", reader: { now: rig.now, headOf: rig.headOf, platform: "linux" }, ...more,
    });
  };
  return { rig, lines, spawned, start };
}
async function withUpdates(t: TestContext) {
  const s = starter(t);
  s.rig.install("npm:pkg-a", { name: "pkg-a", version: "0.2.0" });
  s.rig.install("git:github.com/x/pkg-b", { name: "pkg-b", version: "1.0.0" }, { origin: "https://github.com/x/pkg-b" });
  s.rig.feeds.set("pkg-a@latest version", '"0.3.0"');
  s.rig.feeds.set("https://github.com/x/pkg-b refs/heads/main", refs({ "refs/heads/main": sha("b") }));
  await s.rig.check(["pkg-a", "pkg-b"]);
  return s;
}

test("the start line names every waiting update, from the stored result", async (t) => {
  const s = await withUpdates(t);
  await s.start();
  assert.deepEqual(s.lines, [["info", "Update available: pkg-a 0.3.0 (installed 0.2.0); pkg-b: new commits on main (installed 1.0.0). Sidebar or /foreman update-check."]]);
  await s.start({ session: { isChild: false, agentDir: s.rig.agentDir, config: cfg([]) } });
  assert.deepEqual(s.lines, [], "an empty setting shows nothing");
});

test("no line and no check in a child, a session opened by another one, on reload, resume or fork, or in an older session opened again", async (t) => {
  const s = await withUpdates(t);
  s.rig.now = T0 + DAY;
  await s.start({ reason: "new" });
  assert.deepEqual([s.lines.length, s.spawned.length], [1, 1], "a new session has both");
  const quiet: Partial<StartInput>[] = [
    { session: { isChild: true, agentDir: s.rig.agentDir, config: cfg(["pkg-a"]) } },
    { env: { PI_FOREMAN_HANDOFF_DIR: "/tmp/round" } },
    { reason: "reload" }, { reason: "resume" }, { reason: "fork" },
    { entries: [{ type: "model_change" }, { type: "message", message: { role: "user" } }] },
  ];
  for (const more of quiet) {
    await s.start(more);
    assert.deepEqual([s.lines, s.spawned], [[], []], JSON.stringify(more));
  }
});

test("a run that stopped halfway shows alone, with its undo line, also with an empty setting", async (t) => {
  const s = await withUpdates(t);
  const run = path.join(updatesDir(s.rig.agentDir), updateDirName("pkg-a", new Date(T0)), RUN_DIR);
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, RUN_PHASE_FILE), "installed\n");
  for (const names of [["pkg-a", "pkg-b"], []]) {
    await s.start({ session: { isChild: false, agentDir: s.rig.agentDir, config: cfg(names) } });
    assert.equal(s.lines.length, 1);
    assert.equal(s.lines[0]![0], "warning");
    assert.match(s.lines[0]![1], /^Update of pkg-a stopped halfway\. Close Pi and run: sh ".*" undo$/);
  }
});

test("the daily check starts as a process of its own once the last attempt is a day old", async (t) => {
  const s = starter(t);
  await s.start();
  const [{ cmd, args, cwd }] = s.spawned as [(typeof s.spawned)[0]];
  assert.equal(cmd, process.execPath);
  assert.deepEqual(args.slice(-3), ["--daily", "--pi-root", "/opt/pi"]);
  assert.ok(fs.existsSync(args.at(-4)!), "the script exists");
  assert.equal(cwd, s.rig.agentDir);
  assert.deepEqual(s.lines, [], "no result yet");
  await s.rig.check(["pkg-a"]);
  await s.start();
  assert.equal(s.spawned.length, 0, "checked today");
  s.rig.now = T0 + DAY;
  await s.start();
  assert.equal(s.spawned.length, 1);
});

test("no check starts offline, with an empty setting, with a config error, or when Pi's folder is unknown; a failed start is silent", async (t) => {
  const s = starter(t);
  const session = (config: StartInput["session"]["config"]) => ({ session: { isChild: false, agentDir: s.rig.agentDir, config } });
  const none: Partial<StartInput>[] = [
    { env: { PI_OFFLINE: "TRUE" } }, session(cfg([])), session(cfg(["pi-foreman"], { errors: ["bad"] })), session(cfg(["pi-foreman"], { safetyFallback: true })), { piRoot: async () => null },
  ];
  for (const more of none) {
    await s.start(more);
    assert.equal(s.spawned.length, 0, JSON.stringify(more));
  }
  await s.start({ env: { PI_OFFLINE: "0" } });
  assert.equal(s.spawned.length, 1);
  await s.start({ spawn: () => { throw new Error("no process"); } });
  assert.deepEqual(s.lines, []);
});

test("update-check shows both parts; --now is the only argument and reaches the package script", async (t) => {
  const rig = pkgRig(t);
  const calls: { args: string[]; options: SpawnOptions }[] = [];
  const report = (args: string[], code = 0) => updateCheckReport({
    args, agentDir: rig.agentDir, bundled: async () => ({ text: "pi 1.0.0", ok: true }), piRoot: async () => "/opt/pi",
    spawner: async (_cmd, a, options) => (calls.push({ args: a, options }), { code, stdout: "pkg-a: nothing newer\n", stderr: "", timedOut: false }),
  });
  assert.deepEqual(await report([]), { text: "Pi and bundled packages\npi 1.0.0\n\nYour packages\npkg-a: nothing newer", ok: true });
  assert.equal((await report(["--now"], 1)).ok, false);
  assert.deepEqual(calls.map((c) => c.args.slice(3)), [["--packages", "--pi-root", "/opt/pi"], ["--packages", "--now", "--pi-root", "/opt/pi"]]);
  assert.equal(calls[0]!.options.env!.PI_CODING_AGENT_DIR, rig.agentDir);
  assert.deepEqual(await report(["--new"]), { text: "Usage: /foreman update-check [--now]", ok: false });
  assert.equal(calls.length, 2);
});

test("in the adapter: a new main session shows the line once and sends no message; the command runs both scripts", async (t) => {
  const shown: string[] = [];
  const sent: unknown[] = [];
  let command: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  const real = probeSpawner();
  const spawner: typeof real = async (cmd, args, options) => {
    const script = args.find((a) => /foreman_(pkg_updates\.mjs|update_check\.py)$/.test(a));
    return script ? { code: 0, stdout: `ran ${path.basename(script)}`, stderr: "", timedOut: false } : real(cmd, args, options);
  };
  const r = await r11Rig(t, {}, {
    config: { updates: { packages: ["pkg-a"] } }, deps: { spawner },
    ctx: { ui: { notify: (m: string) => { shown.push(m); }, confirm: async () => false, select: async () => "approve", setStatus: () => undefined, setWidget: () => undefined } },
    piExtra: { sendMessage: (m: unknown) => void sent.push(m), registerCommand: (name: string, c: { handler: typeof command }) => { if (name === "foreman") command = c.handler; } },
  });
  const updates = () => shown.filter((m) => m.startsWith("Update available"));
  const installedPath = path.join(r.agentDir, "npm", "node_modules", "pkg-a");
  fs.mkdirSync(installedPath, { recursive: true });
  fs.writeFileSync(path.join(installedPath, "package.json"), JSON.stringify({ name: "pkg-a", version: "1.0.0" }));
  fs.writeFileSync(path.join(r.agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pkg-a"] }));
  const now = Date.now();
  fs.mkdirSync(path.dirname(updatesStateFile(r.agentDir)), { recursive: true });
  fs.writeFileSync(updatesStateFile(r.agentDir), JSON.stringify({ attemptedAt: now, runId: "x", piRoot: "", skipped: [], packages: [{ name: "pkg-a", source: "npm:pkg-a", installedPath, installed: "1.0.0", latest: "1.1.0", tag: "", pin: "none", feed: "npm:pkg-a", checkedAt: now }] }));
  assert.deepEqual(updates(), []);
  for (const reason of ["new", "reload"]) {
    for (const h of r.handlersOf("session_start")) await h({ reason }, r.ctx);
    await new Promise((done) => setTimeout(done, 100));
    assert.deepEqual(updates(), ["Update available: pkg-a 1.1.0 (installed 1.0.0). Sidebar or /foreman update-check."], reason);
  }
  assert.ok(!JSON.stringify(sent).includes("Update available"));
  await command!("update-check", r.ctx);
  assert.match(shown.at(-1)!, /^Pi and bundled packages\nran foreman_update_check\.py\n\nYour packages\nran foreman_pkg_updates\.mjs/);
});

test("a git planted in the project folder does not run at session start, and the reader makes no folder", { skip: process.platform === "win32" }, async (t) => {
  const s = await withUpdates(t);
  const clone = s.rig.entries[1]!.installedPath!;
  for (const d of ["objects", "refs"]) fs.mkdirSync(path.join(clone, ".git", d), { recursive: true });
  fs.writeFileSync(path.join(clone, ".git", "HEAD"), `${sha("a")}\n`);
  const planted = plantProgram(t, s.rig.base, "git");
  const reader = { now: s.rig.now }; // the real git
  await s.start({ reader });
  assert.equal(planted(), false);
  assert.match(s.lines[0]![1], /pkg-b: new commits on main/, "the git of PATH answered");
  fs.rmSync(updatesCwd(s.rig.agentDir), { recursive: true });
  for (const names of [["pkg-b"], []]) {
    await s.start({ reader, session: { isChild: false, agentDir: s.rig.agentDir, config: cfg(names) } });
    assert.equal(s.lines.length, names.length, "the row shows without that folder; an empty setting shows nothing");
  }
  assert.equal(planted(), false);
  assert.ok(!fs.existsSync(updatesCwd(s.rig.agentDir)));
});
