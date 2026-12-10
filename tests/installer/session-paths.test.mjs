// The wrapper flag --session-paths: a targeted or light command run keeps FOREMAN_OUT and FOREMAN_SCRATCH; everything else of the session list stays stripped.
// The queue marker is written only when PI_SUBAGENT_CHILD=1 is set besides FOREMAN_OUT.
import { test } from "node:test";
import "./_sandbox-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "foreman_test_run.mjs");
const { genericArgs } = await import(pathToFileURL(SCRIPT).href);
const MADE = [];
process.on("exit", () => {
  for (const d of MADE) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-sespaths-")));
  MADE.push(d);
  return d;
};
const PRINT = "process.stdout.write(JSON.stringify(process.env))";

function wrap(flags, extra = {}, cmd = [process.execPath, "-e", PRINT]) {
  const lockDir = tmp();
  const e = { ...process.env, FOREMAN_TEST_LOCK_DIR: lockDir, FOREMAN_OUT: tmp(), FOREMAN_SCRATCH: "/scratch-x", PI_FOREMAN_STATE_DIR: "/state-x", PI_SUBAGENT_CHILD: "1", ...extra };
  for (const k of ["CI", "NODE_TEST_CONTEXT", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_OUTER_RUN", "FOREMAN_TEST_SESSION_PATHS"]) delete e[k];
  Object.assign(e, extra);
  const r = spawnSync(process.execPath, [SCRIPT, "--generic", ...flags, "--", ...cmd], { env: e, encoding: "utf8" });
  return { r, e, seen: r.status === 0 && r.stdout.startsWith("{") ? JSON.parse(r.stdout) : undefined };
}

test("genericArgs takes --session-paths out of the argv and reports it", () => {
  const out = {};
  assert.deepEqual(genericArgs(["--light", "--session-paths", "--", "x", "y"], out), ["--light", "--exec", "--", "x", "y"]);
  assert.equal(out.sessionPaths, true);
  assert.deepEqual(genericArgs(["--targeted", "--", "x"]), ["--targeted", "--exec", "--", "x"]);
});

for (const lane of ["--light", "--targeted"]) {
  test(`${lane} --session-paths: the command sees FOREMAN_OUT and FOREMAN_SCRATCH, the rest of the list stays stripped`, () => {
    const { r, e, seen } = wrap([lane, "--session-paths"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(seen.FOREMAN_OUT, e.FOREMAN_OUT);
    assert.equal(seen.FOREMAN_SCRATCH, "/scratch-x");
    assert.ok(!("PI_FOREMAN_STATE_DIR" in seen));
    assert.ok(!("PI_SUBAGENT_CHILD" in seen));
    assert.ok(!("FOREMAN_TEST_SESSION_PATHS" in seen));
  });

  test(`${lane} without the flag: neither variable reaches the command`, () => {
    const { r, seen } = wrap([lane]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!("FOREMAN_OUT" in seen) && !("FOREMAN_SCRATCH" in seen));
  });
}

test("the exclusive lane ignores --session-paths with one stderr line", () => {
  const { r, seen } = wrap(["--session-paths"]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!("FOREMAN_OUT" in seen) && !("FOREMAN_SCRATCH" in seen));
  assert.equal(r.stderr.match(/--session-paths counts only with --targeted or --light/g)?.length, 1, r.stderr);
});

test("a detached light run with --session-paths keeps both variables too", () => {
  const { r, e } = wrap(["--detach", "--light", "--session-paths"], {}, [process.execPath, "-e", `require("fs").writeFileSync(process.env.FOREMAN_OUT + "/seen.json", JSON.stringify({ o: process.env.FOREMAN_OUT, s: process.env.FOREMAN_SCRATCH }))`]);
  assert.equal(r.status, 0, r.stderr);
  const id = /run (\S+) detached/.exec(r.stdout + r.stderr)?.[1];
  assert.ok(id, r.stdout + r.stderr);
  const w = spawnSync(process.execPath, [SCRIPT, "--wait", id, "--max", "60"], { env: e, encoding: "utf8" });
  assert.equal(w.status, 0, w.stdout + w.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(e.FOREMAN_OUT, "seen.json"), "utf8")), { o: e.FOREMAN_OUT, s: "/scratch-x" });
});

test("the queue marker is written only with PI_SUBAGENT_CHILD=1 besides FOREMAN_OUT", () => {
  const without = wrap(["--session-paths", "--light"], { PI_SUBAGENT_CHILD: "" });
  assert.equal(without.r.status, 0, without.r.stderr);
  assert.ok(!fs.existsSync(path.join(without.e.FOREMAN_OUT, "test-queue")));
  const withBoth = wrap(["--light"]);
  assert.equal(withBoth.r.status, 0, withBoth.r.stderr);
  const names = fs.readdirSync(path.join(withBoth.e.FOREMAN_OUT, "test-queue")).filter((n) => n.endsWith(".json"));
  assert.equal(names.length, 1);
});
