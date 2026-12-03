// scripts/foreman_test_run.mjs: the light lane (`--light`), a small own slot pool for short checks.
import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "foreman_test_run.mjs");
const mod = await import(pathToFileURL(SCRIPT).href);
const { lightSettings, lightSlotPaths, lightSlotWaitLine, slotWaitLine, slotPaths, genericArgs } = mod;

const dirs = [];
function tmp() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-test-light-")));
  dirs.push(d);
  return d;
}

function cleanup(dir) {
  const runs = path.join(dir, "test-runs");
  try {
    for (const n of fs.readdirSync(runs)) {
      if (!n.endsWith(".json") || n.endsWith(".done.json")) continue;
      try {
        process.kill(JSON.parse(fs.readFileSync(path.join(runs, n), "utf8")).pid);
      } catch {}
    }
  } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
}

function env(dir, extra = {}) {
  const e = { ...process.env, FOREMAN_TEST_LOCK_DIR: dir, FOREMAN_TEST_REUSE: "0", FOREMAN_OUT: path.join(dir, "out"), ...extra };
  for (const k of ["CI", "NODE_TEST_CONTEXT", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_TIMEOUT", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_RUN_ID", "FOREMAN_TEST_DETACHED", "FOREMAN_TEST_OUTER_RUN", "FOREMAN_CALL_LIMIT_SECONDS"]) if (!(k in extra)) delete e[k];
  return e;
}

const generic = (dir, args, extra = {}) => spawnSync(process.execPath, [SCRIPT, "--generic", ...args], { env: env(dir, extra), encoding: "utf8", timeout: 60_000 });
const light = (dir, code, extra = {}, pre = []) => generic(dir, [...pre, "--light", "--", process.execPath, "-e", code], extra);
const holder = (id) => JSON.stringify({ id, pid: process.pid, started: new Date().toISOString(), cwd: process.cwd(), command: `held ${id}` });
const hold = (dir, name, id) => fs.writeFileSync(path.join(dir, name), holder(id));
/** A live heartbeating holder past its cap and the heartbeat grace: the waiter budget ends at the holder's legal end. */
const holdAged = (dir, name, id) => fs.writeFileSync(path.join(dir, name), JSON.stringify({ ...JSON.parse(holder(id)), started: new Date(Date.now() - 40 * 60_000).toISOString() }));
const histDir = (dir) => path.join(dir, "test-history");
const history = (dir) => fs.readFileSync(path.join(histDir(dir), "history.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const idOf = (out) => /run ([a-z0-9-]+)/.exec(out)[1];

test("lightSettings and lightSlotPaths: defaults, overrides and invalid values", () => {
  assert.deepEqual(lightSettings({ env: {} }), { slots: 2, maxMinutes: 10 });
  assert.deepEqual(lightSettings({ env: { FOREMAN_TEST_LIGHT_SLOTS: "3", FOREMAN_TEST_LIGHT_MAX_MINUTES: "0.5" } }), { slots: 3, maxMinutes: 0.5 });
  for (const bad of ["0", "-1", "x", "1.5", ""]) assert.equal(lightSettings({ env: { FOREMAN_TEST_LIGHT_SLOTS: bad } }).slots, 2, bad);
  for (const bad of ["0", "-1", "x", "", " "]) assert.equal(lightSettings({ env: { FOREMAN_TEST_LIGHT_MAX_MINUTES: bad } }).maxMinutes, 10, bad);
  const env0 = { FOREMAN_TEST_LOCK_DIR: "/x/y" };
  assert.deepEqual(lightSlotPaths(env0), [path.join("/x/y", "test-light-slot-0"), path.join("/x/y", "test-light-slot-1")]);
  assert.equal(lightSlotPaths(env0, 3).length, 3);
  assert.deepEqual(slotPaths(env0), [path.join("/x/y", "test-slot-0"), path.join("/x/y", "test-slot-1")], "the targeted slots are unchanged");
});

test("wait lines: the light line says light test slot, the targeted line is unchanged", () => {
  const h = [{ id: "a", pid: 1, cwd: "/c", started: Date.now(), command: "x" }];
  assert.match(lightSlotWaitLine(h, 2, "queue position 1 of 1"), /^waiting for a light test slot \(1 of 2 busy\), queue position 1 of 1; held by: run a /);
  assert.match(slotWaitLine(h, 2, "queue position 1 of 1"), /^waiting for a targeted test slot \(1 of 2 busy\)/);
});

test("genericArgs: --light is pinned; with --targeted or without a command it is a usage error", () => {
  assert.deepEqual(genericArgs(["--detach", "--timeout", "5", "--light", "--", "x", "y"]), ["--detach", "--timeout", "5", "--light", "--exec", "--", "x", "y"]);
  assert.deepEqual(genericArgs(["--light", "--", "x"]), ["--light", "--exec", "--", "x"]);
  assert.equal(genericArgs(["--light", "--targeted", "--", "x"]), undefined);
  assert.equal(genericArgs(["--light"]), undefined);
  assert.equal(genericArgs(["--light", "--", ]), undefined);
  assert.equal(genericArgs(["--light", "a.test.mjs"]), undefined);
});

test("exit 2: --light with --targeted, without a command, and in the direct node form", () => {
  const dir = tmp();
  try {
    let r = generic(dir, ["--light", "--targeted", "--", "x"]);
    assert.equal(r.status, 2);
    r = generic(dir, ["--light"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--light needs a command after --/);
    r = spawnSync(process.execPath, [SCRIPT, "--light", "a.test.mjs"], { env: env(dir), encoding: "utf8" });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--light needs a command after --/);
    r = spawnSync(process.execPath, [SCRIPT, "--light", "--exec", "--"], { env: env(dir), encoding: "utf8" });
    assert.equal(r.status, 2);
  } finally {
    cleanup(dir);
  }
});

test("acceptance: a heavy holder on the exclusive lock does not delay a light run; foreground exit code and history mode", () => {
  const dir = tmp();
  try {
    hold(dir, "test-lock", "heavy");
    const t = Date.now();
    const r = light(dir, "process.exit(7)");
    assert.equal(r.status, 7, r.stderr);
    assert.ok(Date.now() - t < 20_000, "starts at once");
    assert.doesNotMatch(r.stderr, /waiting for/);
    const [h] = history(dir);
    assert.deepEqual([h.mode, h.kind, h.exit], ["light", "exec", 7]);
    assert.equal(h.reusedFrom, undefined);
  } finally {
    cleanup(dir);
  }
});

test("acceptance: a detached light run behind a heavy holder ends with a done line and the command's exit", () => {
  const dir = tmp();
  try {
    hold(dir, "test-lock", "heavy");
    const t = Date.now();
    const start = generic(dir, ["--detach", "--light", "--", process.execPath, "-e", "console.log('lightok'); process.exit(4)"]);
    assert.equal(start.status, 0, start.stderr);
    const id = idOf(start.stdout);
    const w = generic(dir, ["--wait", id, "--max", "30"]);
    assert.equal(w.status, 4, w.stdout + w.stderr);
    assert.match(w.stdout, new RegExp(`run ${id} done`));
    assert.match(w.stdout, /lightok/);
    assert.ok(Date.now() - t < 60_000);
  } finally {
    cleanup(dir);
  }
});

test("a light run is never reused, also with reuse on", () => {
  const dir = tmp();
  try {
    const x = { FOREMAN_TEST_REUSE: "1" };
    assert.equal(light(dir, "process.exit(0)", x).status, 0);
    const r = light(dir, "process.exit(0)", x);
    assert.equal(r.status, 0);
    assert.doesNotMatch(r.stdout + r.stderr, /reused run/);
    assert.equal(history(dir).filter((e) => e.reusedFrom).length, 0);
    const d = generic(dir, ["--detach", "--light", "--", process.execPath, "-e", "0"], x);
    generic(dir, ["--wait", idOf(d.stdout), "--max", "30"], x);
    assert.equal(history(dir).filter((e) => e.reusedFrom).length, 0);
  } finally {
    cleanup(dir);
  }
});

test("two light holders busy: the third light run waits with the light line, --list and --wait show it, and it runs when one releases", async () => {
  const dir = tmp();
  try {
    hold(dir, "test-light-slot-0", "l0");
    hold(dir, "test-light-slot-1", "l1");
    const child = spawn(process.execPath, [SCRIPT, "--generic", "--light", "--", process.execPath, "-e", "process.exit(0)"], { env: env(dir), stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    const exited = new Promise((res) => child.on("close", res));
    for (let i = 0; i < 100 && !/light test slot/.test(err); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(err, /waiting for a light test slot \(2 of 2 busy\), queue position 1 of 1; held by: run l0 .*; run l1/);
    assert.doesNotMatch(err, /targeted test slot|the test lock/);
    const list = generic(dir, ["--list"]);
    assert.match(list.stdout, /light slot 0: run l0/);
    assert.match(list.stdout, /light slot 1: run l1/);
    assert.match(list.stdout, /, waiting, since \d\d:\d\d: .*process\.exit/);
    const id = idOf(err.match(/run [a-z0-9-]+ \(pid/)[0]);
    const w = generic(dir, ["--wait", id, "--max", "1"]);
    assert.equal(w.status, 3);
    assert.match(w.stdout, /queued, position 1 of 1, light slots held by run l0/);
    fs.rmSync(path.join(dir, "test-light-slot-1"));
    assert.equal(await exited, 0);
  } finally {
    cleanup(dir);
  }
});

test("the light lane is independent of the targeted slots and the lock", () => {
  const dir = tmp();
  try {
    hold(dir, "test-lock", "heavy");
    hold(dir, "test-slot-0", "t0");
    hold(dir, "test-slot-1", "t1");
    const r = light(dir, "process.exit(0)");
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /waiting for/);
  } finally {
    cleanup(dir);
  }
});

test("a light holder does not block a targeted or suite run", () => {
  const dir = tmp();
  try {
    hold(dir, "test-light-slot-0", "l0");
    hold(dir, "test-light-slot-1", "l1");
    const r = generic(dir, ["--targeted", "--", process.execPath, "-e", "0"]);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /waiting for/);
    const s = generic(dir, ["--", process.execPath, "-e", "0"]);
    assert.equal(s.status, 0, s.stderr);
  } finally {
    cleanup(dir);
  }
});

test("FOREMAN_TEST_LIGHT_SLOTS=1 makes the second light run wait", () => {
  const dir = tmp();
  try {
    holdAged(dir, "test-light-slot-0", "l0");
    const r = light(dir, "0", { FOREMAN_TEST_LIGHT_SLOTS: "1", FOREMAN_TEST_LOCK_WAIT_MINUTES: "0.02" });
    assert.equal(r.status, 75);
    assert.match(r.stderr, /waiting for a light test slot \(1 of 1 busy\)/);
    assert.match(r.stderr, /gave up waiting for the light test slot after/);
  } finally {
    cleanup(dir);
  }
});

test("the light cap stops a long command with exit 124 and a line naming the cap and --light", () => {
  const dir = tmp();
  try {
    const t = Date.now();
    const r = light(dir, "setTimeout(() => {}, 60000)", { FOREMAN_TEST_LIGHT_MAX_MINUTES: "0.02", FOREMAN_TEST_LOCK_MAX_MINUTES: "30" });
    assert.equal(r.status, 124, r.stderr);
    assert.match(r.stderr, /passed the light run cap of 0\.02 min; stopped the run; run it without --light/);
    assert.ok(Date.now() - t < 30_000);
    assert.equal(history(dir)[0].exit, 124);
  } finally {
    cleanup(dir);
  }
});

test("the main run cap does not apply to a light run, and the light cap not to a suite run", () => {
  const dir = tmp();
  try {
    const r = light(dir, "setTimeout(() => {}, 1500)", { FOREMAN_TEST_LOCK_MAX_MINUTES: "0.01" });
    assert.equal(r.status, 0, r.stderr);
    const s = generic(dir, ["--", process.execPath, "-e", "setTimeout(() => {}, 1500)"], { FOREMAN_TEST_LIGHT_MAX_MINUTES: "0.01" });
    assert.equal(s.status, 0, s.stderr);
  } finally {
    cleanup(dir);
  }
});

test("a lower --timeout wins over the light cap", () => {
  const dir = tmp();
  try {
    const r = light(dir, "setTimeout(() => {}, 60000)", {}, ["--timeout", "1"]);
    assert.equal(r.status, 124);
    assert.match(r.stderr, /time limit of 1 s reached/);
  } finally {
    cleanup(dir);
  }
});

test("nested: under a live light holder (FOREMAN_TEST_OUTER_RUN) the command runs at once without --light leaking to node", () => {
  const dir = tmp();
  try {
    hold(dir, "test-light-slot-0", "outerl0");
    hold(dir, "test-light-slot-1", "other");
    const marker = path.join(dir, "marker");
    const r = generic(dir, ["--light", "--", process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`], { FOREMAN_TEST_OUTER_RUN: "outerl0" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(marker));
    assert.match(r.stderr, /inside run outerl0/);
    assert.doesNotMatch(r.stderr, /waiting for/);
    assert.equal(fs.existsSync(path.join(histDir(dir), "history.jsonl")), false, "no history line");
  } finally {
    cleanup(dir);
  }
});

test("lock off: a light run runs with no slot and no cap", () => {
  const dir = tmp();
  try {
    hold(dir, "test-light-slot-0", "l0");
    hold(dir, "test-light-slot-1", "l1");
    const r = light(dir, "setTimeout(() => {}, 1500)", { FOREMAN_TEST_LOCK: "0", FOREMAN_TEST_LIGHT_MAX_MINUTES: "0.01" });
    assert.equal(r.status, 0, r.stderr);
  } finally {
    cleanup(dir);
  }
});

test("a light run parked at the call limit says it waits for a light test slot, keeps its place and exits 75", () => {
  const dir = tmp();
  try {
    hold(dir, "test-light-slot-0", "l0");
    hold(dir, "test-light-slot-1", "l1");
    const r = light(dir, "0", { FOREMAN_CALL_LIMIT_SECONDS: "2", FOREMAN_TEST_CALL_MARGIN_SECONDS: "1" });
    assert.equal(r.status, 75, r.stderr);
    assert.match(r.stderr, /foreman_test_run: still waiting for the light test slot \(queue position 1 of 1\); your place is kept, run the same command again\n/);
    assert.doesNotMatch(r.stderr, /still waiting for the test lock/);
  } finally {
    cleanup(dir);
  }
});

test("the direct form with --timeout after --light or --targeted says it goes before the lane flag and exits 2", () => {
  const dir = tmp();
  try {
    for (const lane of ["--light", "--targeted"]) {
      const r = spawnSync(process.execPath, [SCRIPT, lane, "--timeout", "5", "--exec", "--", process.execPath, "-e", "0"], { env: env(dir), encoding: "utf8", timeout: 60_000 });
      assert.equal(r.status, 2, r.stderr);
      assert.match(r.stderr, new RegExp(`--timeout goes before ${lane}\\n`));
      assert.doesNotMatch(r.stderr, /needs a command/);
    }
    const inner = spawnSync(process.execPath, [SCRIPT, "--light", "--timeout", "5", "--exec", "--", process.execPath, "-e", "0"], { env: env(dir, { FOREMAN_TEST_OUTER_RUN: "nope" }), encoding: "utf8", timeout: 60_000 });
    assert.equal(inner.status, 2, inner.stderr);
  } finally {
    cleanup(dir);
  }
});

test("the give-up line names the lane: targeted test slot for a targeted run", () => {
  const dir = tmp();
  try {
    holdAged(dir, "test-slot-0", "t0");
    holdAged(dir, "test-slot-1", "t1");
    const r = generic(dir, ["--targeted", "--", process.execPath, "-e", "0"], { FOREMAN_TEST_LOCK_WAIT_MINUTES: "0.02" });
    assert.equal(r.status, 75, r.stderr);
    assert.match(r.stderr, /gave up waiting for the targeted test slot after/);
  } finally {
    cleanup(dir);
  }
});
