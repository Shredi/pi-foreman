// D283: after-update steps: the shipped files are valid, the module's rules, and setup/doctor printing and recording.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import "./_sandbox-home.mjs";
import { afterUpdateLines, checkSteps, loadSteps, readSeen, seenFile, stampSteps, stepLines, stepsInRange, unseenSteps, writeSeen } from "../../scripts/foreman_release_steps.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.realpathSync(path.resolve(HERE, "..", ".."));
const FAKE_PI = path.join(HERE, "fixtures", "fake-pi.mjs");

function temp() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-after-update-")));
  process.on("exit", () => fs.rmSync(base, { recursive: true, force: true }));
  return base;
}
function stepsIn(files) {
  const dir = path.join(temp(), "after-update");
  fs.mkdirSync(dir);
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
  return dir;
}
const step = (id, extra = {}) => ({ id, kind: "manual", text: `do ${id}`, ...extra });

test("the shipped step files are valid", () => {
  assert.deepEqual(checkSteps(), []);
});

test("the stable-transition notice keeps its tracking identity and points users to Latest", () => {
  const notice = loadSteps().find((s) => s.id === "release-lines-0-2");
  assert.ok(notice);
  assert.equal(notice.release, "0.2.0-rc.1");
  assert.match(notice.text, /releases\/latest/);
  assert.match(notice.text, /<tag>/);
  assert.match(notice.text, /add `-l` to both commands/);
  assert.match(notice.text, /main/);
  assert.deepEqual(stepsInRange([notice], "0.1.3", "0.2.0-rc.1").map((s) => s.id), ["release-lines-0-2"]);
  assert.deepEqual(stepsInRange([notice], "0.2.0-rc.1", "0.2.0").map((s) => s.id), []);
});

test("check refuses an unknown kind, an id that differs from the stem, a duplicate id and a malformed release", () => {
  assert.match(checkSteps(stepsIn({ "a.json": step("a", { kind: "nope" }) })).join("\n"), /unknown kind/);
  assert.match(checkSteps(stepsIn({ "a.json": step("b") })).join("\n"), /differs from the file name/);
  assert.match(checkSteps(stepsIn({ "a.json": step("a"), "b.json": step("a") })).join("\n"), /duplicate id "a"/);
  assert.match(checkSteps(stepsIn({ "a.json": step("a", { release: "v1" }) })).join("\n"), /malformed release/);
  assert.deepEqual(checkSteps(stepsIn({ "a.json": step("a", { release: "0.2.0" }), "b.json": step("b", { release: "" }) })), []);
});

test("check exits 0 from the command line for the shipped files", () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "foreman_release_steps.mjs"), "check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

test("stamp fills only the empty release", () => {
  const dir = stepsIn({ "a.json": step("a"), "b.json": step("b", { release: "0.1.0" }) });
  assert.deepEqual(stampSteps("0.2.0", dir), ["a"]);
  const got = Object.fromEntries(loadSteps(dir).map((s) => [s.id, s.release]));
  assert.deepEqual(got, { a: "0.2.0", b: "0.1.0" });
  assert.throws(() => stampSteps("v2", dir), /not a version/);
});

test("list range: from exclusive, to inclusive", () => {
  const steps = [step("a", { release: "0.1.0" }), step("b", { release: "0.1.1" }), step("c", { release: "0.2.0" }), step("d")];
  assert.deepEqual(stepsInRange(steps, "0.1.0", "0.2.0").map((s) => s.id), ["b", "c"]);
  assert.deepEqual(stepsInRange(steps, "0.1.1", "0.1.1").map((s) => s.id), []);
  assert.deepEqual(stepsInRange(steps, "0.0.9", "0.1.0").map((s) => s.id), ["a"]);
});

test("list range command prints the steps by release", () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "foreman_release_steps.mjs"), "list", "0.0.0..9.9.9"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

test("stepLines groups by kind and shows setting defaults; a seen step is not listed again", () => {
  const steps = [step("a", { kind: "restart" }), step("b", { kind: "setup", settings: [{ key: "x.y", default: 5 }] })];
  const lines = stepLines(unseenSteps(steps, ["a"])).join("\n");
  assert.match(lines, /setup:\n {4}- do b \(b\)\n {8}new setting x\.y, default 5/);
  assert.doesNotMatch(lines, /do a/);
  assert.deepEqual(stepLines(unseenSteps(steps, ["a", "b"])), []);
  const order = stepLines(steps).filter((l) => /^ {2}\w+:$/.test(l));
  assert.deepEqual(order, ["  setup:", "  restart:"]);
});

// Setup in a copy of the checkout, with its own after-update steps.
function checkoutWithSteps(base, files) {
  const checkout = path.join(base, "checkout");
  fs.mkdirSync(checkout, { recursive: true });
  for (const f of ["packages.lock.json", "package.json"]) fs.copyFileSync(path.join(ROOT, f), path.join(checkout, f));
  for (const d of ["scripts", "setup", "config"]) fs.cpSync(path.join(ROOT, d), path.join(checkout, d), { recursive: true });
  fs.rmSync(path.join(checkout, "config", "after-update"), { recursive: true, force: true });
  fs.mkdirSync(path.join(checkout, "config", "after-update"));
  for (const [n, b] of Object.entries(files)) fs.writeFileSync(path.join(checkout, "config", "after-update", n), JSON.stringify(b));
  const source = fs.readFileSync(path.join(ROOT, "setup.mjs"), "utf8");
  fs.writeFileSync(path.join(checkout, "setup.mjs"), source);
  for (const m of source.matchAll(/^(?:import|\}) .*?from\s+"(\.\/[^"]+\.mjs)";?\s*$/gm)) {
    const rel = m[1].slice(2);
    fs.mkdirSync(path.dirname(path.join(checkout, rel)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), path.join(checkout, rel));
  }
  return checkout;
}
function runSetup(checkout, base, agentDir, extra = []) {
  const r = spawnSync(process.execPath, [path.join(checkout, "setup.mjs"), "--develop", "--agent-dir", agentDir, ...extra], {
    cwd: base, encoding: "utf8",
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_FOREMAN_PI_BIN: FAKE_PI, FAKE_PI_LOG: path.join(base, "pi.jsonl") },
  });
  return { out: `${r.stdout}${r.stderr}`, status: r.status };
}
const FILES = { "one.json": step("one", { kind: "setup", settings: [{ key: "k.v", default: true }] }), "two.json": step("two", { kind: "restart" }) };

test("setup: no state file and a fresh install prints nothing and records every id", () => {
  const base = temp();
  const checkout = checkoutWithSteps(base, FILES);
  const agentDir = path.join(base, "agent");
  const r = runSetup(checkout, base, agentDir);
  assert.doesNotMatch(r.out, /After update/, r.out);
  assert.deepEqual(readSeen(agentDir), ["one", "two"]);
});

test("setup: no state file and an existing install prints every step and records them; a second run prints none", () => {
  const base = temp();
  const checkout = checkoutWithSteps(base, FILES);
  const agentDir = path.join(base, "agent");
  fs.mkdirSync(path.join(agentDir, "pi-foreman", "state", "migration"), { recursive: true });
  const r = runSetup(checkout, base, agentDir);
  assert.match(r.out, /After update: 2 steps/, r.out);
  assert.match(r.out, /new setting k\.v, default true/, r.out);
  assert.deepEqual(readSeen(agentDir), ["one", "two"]);
  assert.doesNotMatch(runSetup(checkout, base, agentDir).out, /After update/);
});

test("setup: only the unseen step is printed and recorded", () => {
  const base = temp();
  const checkout = checkoutWithSteps(base, FILES);
  const agentDir = path.join(base, "agent");
  writeSeen(agentDir, ["one"]);
  const r = runSetup(checkout, base, agentDir);
  assert.match(r.out, /After update: 1 step /, r.out);
  assert.match(r.out, /do two/);
  assert.doesNotMatch(r.out, /do one/);
  assert.deepEqual(readSeen(agentDir), ["one", "two"]);
});

test("the actual stable-transition notice is silent on fresh setup, shown when unseen, and suppressed after recording", () => {
  const notice = loadSteps().find((s) => s.id === "release-lines-0-2");
  const base = temp();
  const checkout = checkoutWithSteps(base, { "release-lines-0-2.json": notice });
  const agentDir = path.join(base, "agent");
  const fresh = runSetup(checkout, base, agentDir);
  assert.doesNotMatch(fresh.out, /After update/);
  assert.deepEqual(readSeen(agentDir), ["release-lines-0-2"]);

  const upgradeAgent = path.join(base, "upgrade-agent");
  fs.mkdirSync(path.join(upgradeAgent, "pi-foreman", "state", "migration"), { recursive: true });
  assert.match(afterUpdateLines(upgradeAgent).join("\n"), /Latest/);
  assert.equal(fs.existsSync(seenFile(upgradeAgent)), false, "doctor must not record the notice");
  const dryRun = runSetup(checkout, base, upgradeAgent, ["--dry-run"]);
  assert.match(dryRun.out, /Latest/);
  assert.equal(fs.existsSync(seenFile(upgradeAgent)), false, "setup dry run must not record the notice");
  const upgrade = runSetup(checkout, base, upgradeAgent);
  assert.match(upgrade.out, /Latest/);
  assert.deepEqual(readSeen(upgradeAgent), ["release-lines-0-2"]);
  const repeat = runSetup(checkout, base, upgradeAgent);
  assert.doesNotMatch(repeat.out, /After update/);
});

test("the shipped notice is neither shown nor recorded on fresh setup dry run", () => {
  const notice = loadSteps().find((s) => s.id === "release-lines-0-2");
  const base = temp();
  const checkout = checkoutWithSteps(base, { "release-lines-0-2.json": notice });
  const agentDir = path.join(base, "agent");
  const r = runSetup(checkout, base, agentDir, ["--dry-run"]);
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /After update|release-lines-0-2|releases\/latest/, r.out);
  assert.equal(fs.existsSync(seenFile(agentDir)), false);
});

test("the shipped revised notice is suppressed when its original ID was already recorded", () => {
  const notice = loadSteps().find((s) => s.id === "release-lines-0-2");
  const base = temp();
  const checkout = checkoutWithSteps(base, { "release-lines-0-2.json": notice });
  const agentDir = path.join(base, "agent");
  writeSeen(agentDir, ["release-lines-0-2"]);
  const r = runSetup(checkout, base, agentDir);
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /After update|releases\/latest/, r.out);
  assert.deepEqual(readSeen(agentDir), ["release-lines-0-2"]);
});

test("setup --dry-run prints the unseen steps and records nothing", () => {
  const base = temp();
  const checkout = checkoutWithSteps(base, FILES);
  const agentDir = path.join(base, "agent");
  writeSeen(agentDir, ["one"]);
  const r = runSetup(checkout, base, agentDir, ["--dry-run"]);
  assert.match(r.out, /do two/, r.out);
  assert.deepEqual(readSeen(agentDir), ["one"]);
});

test("doctor lines: unseen steps are printed, nothing is recorded; no state file gives the INFO line", () => {
  const agentDir = path.join(temp(), "agent");
  const none = afterUpdateLines(agentDir);
  assert.equal(none[0], "INFO after-update: no record yet, run foreman setup");
  assert.equal(fs.existsSync(seenFile(agentDir)), false);
  writeSeen(agentDir, loadSteps().map((s) => s.id));
  assert.deepEqual(afterUpdateLines(agentDir), []);
  assert.equal(fs.existsSync(seenFile(agentDir)), true);
});

test("rc versions: stamp accepts x.y.z-rc.N, check accepts it as a release, 0.2.0-beta is refused", () => {
  const dir = stepsIn({ "a.json": step("a") });
  assert.deepEqual(stampSteps("0.2.0-rc.1", dir), ["a"]);
  assert.equal(loadSteps(dir)[0].release, "0.2.0-rc.1");
  assert.deepEqual(checkSteps(dir), []);
  assert.throws(() => stampSteps("0.2.0-beta", stepsIn({ "a.json": step("a") })), /x\.y\.z-rc\.N/);
  assert.throws(() => stepsInRange([], "0.1.3", "0.2.0-beta"), /x\.y\.z-rc\.N/);
  assert.match(checkSteps(stepsIn({ "a.json": step("a", { release: "0.2.0-beta" }) })).join("\n"), /malformed release/);
});

test("rc ordering: rc.1 < rc.2 < rc.9 < rc.10 < final; list ranges across rc releases", () => {
  const steps = [step("a", { release: "0.1.3" }), step("b", { release: "0.2.0-rc.1" }), step("c", { release: "0.2.0-rc.2" }), step("d", { release: "0.2.0-rc.10" }), step("e", { release: "0.2.0-rc.9" }), step("f", { release: "0.2.0" })];
  const ids = (a, b) => stepsInRange(steps, a, b).map((s) => s.id).sort();
  assert.deepEqual(ids("0.1.3", "0.2.0-rc.1"), ["b"]);
  assert.deepEqual(ids("0.2.0-rc.1", "0.2.0"), ["c", "d", "e", "f"]);
  assert.deepEqual(ids("0.2.0-rc.2", "0.2.0-rc.9"), ["e"]);
  assert.deepEqual(ids("0.2.0-rc.9", "0.2.0-rc.10"), ["d"]);
});
