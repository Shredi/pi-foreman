// The update script of the skill updating-packages, end to end (see fixtures/update-rig.mjs). The rules of the helper have their own tests in
// update-package.test.mjs. Git feeds and stopped processes need a POSIX system; the tests without a skip run on Windows too.
import "./_hermetic-env.mjs";
import { describe, test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { updateSlug } from "../../extensions/core-adapter/pkgupdates.ts";
import { beginRun, beginUndo, decideScript, newScriptState, proposeScript, recordRealRun, recordRun } from "../../extensions/core-adapter/scriptapproval.ts";
import { runScript } from "../../extensions/core-adapter/scriptrun.ts";
import { createGitFeed } from "./fixtures/pkg-feed.mjs";
import { fakeForeman, updateRig } from "./fixtures/update-rig.mjs";

const POSIX = process.platform !== "win32";
// every test has its own sandbox and registry, and mostly waits for npm: a few at a time
const tests = [];
const test = (...args) => void tests.push(args);

/** An npm package with version 1.0.0 installed from `source` (default: no version) and 1.1.0 waiting. */
async function npmRig(t, name, { source = `npm:${name}`, old = {}, next = {}, entry } = {}) {
  const rig = await updateRig(t, name);
  rig.registry.publish(name, "1.0.0", old);
  rig.ok(await rig.pi(["install", source]));
  if (entry) rig.setPackages([entry]);
  rig.registry.publish(name, "1.1.0", next);
  return rig;
}
const version = (rig, name) => rig.read(`npm/node_modules/${name}/package.json`)?.version;

/** pi-foreman from npm with a setup in both versions; the bodies are the code of the old and the new setup. */
const foremanRig = (t, { old = "", next = "" } = {}) => npmRig(t, "pi-foreman", { old: fakeForeman("1.0.0", old), next: fakeForeman("1.1.0", next) });

test("npm entry with filters: the dry run changes nothing, the update installs exactly the target and keeps the entry, the undo brings all back", async (t) => {
  const hook = { scripts: { postinstall: "node -e \"require('fs').writeFileSync(process.env.PI_CODING_AGENT_DIR + '/hook-ran', '')\"" } };
  const id = `${updateSlug("up-npm")}-one`;
  const steps = {
    [`steps/${id}.json`]: JSON.stringify({ id, kind: "config", text: "A new mode.", settings: [{ key: "upnpm.added.mode", default: "new" }], removed: ["upnpm.gone"], release: "1.1.0" }),
    "defaults.json": JSON.stringify({ upnpm: { added: { mode: "new" } } }),
  };
  const rig = await npmRig(t, "up-npm", {
    old: { files: { "defaults.json": JSON.stringify({ upnpm: { gone: 1 } }) }, manifest: { pi: { foreman: { config: "defaults.json" } } } },
    next: { manifest: { ...hook, dependencies: { "up-npm-dep": "1.0.0" }, pi: { foreman: { config: "defaults.json", afterUpdate: "steps" } } }, files: steps },
    entry: { source: "npm:up-npm", skills: ["-x"] },
  });
  rig.registry.publish("up-npm-dep", "1.0.0", { manifest: hook });
  rig.edit("foreman.json", (c) => (c.upnpm = { gone: 7, own: true }));
  const before = rig.tree();

  const u = await rig.handOver();
  const text = await u.write();
  assert.match(text, /declares install hooks \(postinstall\)/);
  assert.match(text, /Setting: add upnpm\.added\.mode = "new"/);
  const state = rig.tree();
  for (const dry of [await u.sh(["--dry-run"]), await u.sh([], { DRY_RUN: "1" })]) {
    assert.match(rig.ok(dry).stdout, /Update up-npm: 1\.0\.0 -> 1\.1\.0\nTarget: npm version 1\.1\.0, checksum sha512-/);
    assert.match(dry.stdout, /Setting upnpm\.gone: 7 -> not set/);
    assert.match(dry.stdout, /Dry run: nothing was changed\n$/);
  }
  assert.deepEqual(rig.tree(), state);
  assert.ok(!fs.existsSync(u.run));

  rig.ok(await u.sh());
  assert.equal(version(rig, "up-npm"), "1.1.0");
  assert.deepEqual(rig.packages(), [{ source: "npm:up-npm", skills: ["-x"] }]);
  assert.deepEqual(rig.read("foreman.json").upnpm, { own: true, added: { mode: "new" } });
  assert.ok(!fs.existsSync(path.join(rig.agentDir, "hook-ran")), "no install hook of the package or its dependency");
  assert.equal(u.phase(), "done");
  assert.deepEqual(rig.setups(), [], "no setup for another package");
  assert.equal(fs.readFileSync(path.join(u.run, path.basename(u.script)), "utf8"), fs.readFileSync(u.script, "utf8"));
  const after = rig.read("pi-foreman/state/updates-state.json");
  assert.deepEqual(after.packages, []);
  assert.notEqual(after.runId, state["pi-foreman/state/updates-state.json"].runId);
  assert.match(rig.ok(await u.sh(), 1).stdout, /already ran \(phase done\)/);

  // the undo needs neither the scratch folder nor the brief
  fs.rmSync(u.data.scratch, { recursive: true });
  fs.rmSync(path.join(u.dir, "brief.md"));
  const done = rig.tree();
  assert.match(rig.ok(await u.undo("--dry-run")).stdout, /Back: foreman\.json upnpm\.gone: not set -> 7/);
  assert.deepEqual(rig.tree(), done);
  rig.edit("foreman.json", (c) => (c.upnpm.gone = 9));
  assert.match(rig.ok(await u.undo()).stdout, /Kept, changed since the update: foreman\.json upnpm\.gone/);
  assert.equal(version(rig, "up-npm"), "1.0.0");
  assert.deepEqual(rig.packages(), before["settings.json"].packages);
  assert.deepEqual(rig.read("foreman.json").upnpm, { own: true, gone: 9 });
  assert.equal(u.phase(), "undone");
  assert.match(rig.ok(await u.undo()).stdout, /already undone/);
});

test("through foreman_script: proposed from a scratch dir of the owner's choice, run from its private copy, undone by the tool", { skip: !POSIX }, async (t) => {
  const rig = await npmRig(t, "up-tool");
  rig.edit("foreman.json", (c) => (c.ceremony = { scratchDir: "notes/tmp" }));
  const u = await rig.handOver();
  const text = await u.write();
  assert.equal(path.dirname(u.script), path.join(u.dir, "notes", "tmp"));
  const o = { cwd: u.dir, home: rig.env.HOME, platform: process.platform, scratchDir: "notes/tmp" };
  const state = newScriptState();
  const texts = Object.fromEntries(["description", "risk", "undo"].map((k) => [k, new RegExp(`^${k}: (.*)$`, "m").exec(text)[1]]));
  const { proposal } = proposeScript(state, { path: u.script, ...texts }, o);
  assert.ok(proposal?.undoSupported);
  decideScript(state, { kind: "approve" }, o, Date.now());
  const step = async (kind, plan) => {
    assert.ok(plan.bytes, plan.error);
    const r = await runScript({ bytes: plan.bytes, kind, cwd: u.dir, logPath: plan.logPath, env: rig.env, tmpDir: rig.base });
    assert.equal(r.exitCode, 0, r.tail);
    return r.tail;
  };
  const dry = beginRun(state, "dry", o, Date.now());
  assert.match(await step("dry", dry), /^Update up-tool: 1\.0\.0 -> 1\.1\.0\n[\s\S]*Dry run: nothing was changed$/, "the owner's agent sees the whole dry run, not a cut tail");
  assert.equal(version(rig, "up-tool"), "1.0.0");
  recordRun(state, "dry", dry.hash, 0);
  const real = beginRun(state, "run", o, Date.now());
  await step("run", real);
  recordRealRun(state, real.hash, Date.now());
  assert.equal(version(rig, "up-tool"), "1.1.0");
  assert.deepEqual(fs.readFileSync(path.join(u.run, path.basename(u.script))), proposal.approvedBytes, "the copy for the undo by hand holds the approved bytes");
  await step("undo", beginUndo(state, o, Date.now()));
  assert.deepEqual([version(rig, "up-tool"), u.phase()], ["1.0.0", "undone"]);
});

for (const [kind, source, left] of [["npm-exact", "npm:up-exact@1.0.0", "npm:up-exact@1.1.0"], ["npm-other", "npm:up-other@^1.0.0", "npm:up-other@^1.0.0"]]) {
  test(`${kind}: installs the target and leaves ${left}; the undo leaves ${source}`, async (t) => {
    const name = kind === "npm-exact" ? "up-exact" : "up-other";
    const rig = await npmRig(t, name, { source });
    const u = await rig.handOver();
    assert.equal(u.data.pin, kind);
    await u.write();
    rig.ok(await u.sh());
    assert.deepEqual([version(rig, name), rig.packages()], ["1.1.0", [left]]);
    rig.ok(await u.undo());
    assert.deepEqual([version(rig, name), rig.packages()], ["1.0.0", [source]]);
  });
}

test("undoing A leaves B, updated after it, as it is", async (t) => {
  const rig = await npmRig(t, "up-a");
  rig.registry.publish("up-b", "1.0.0");
  rig.ok(await rig.pi(["install", "npm:up-b"]));
  rig.registry.publish("up-b", "1.1.0");
  rig.edit("foreman.json", (c) => c.updates.packages.push("up-b"));
  const other = "git:https://user:word@git.example.invalid/team/private"; // what else the owner keeps in the list is not inspected
  rig.setPackages([...rig.packages(), other]);
  const a = await rig.handOver();
  await a.write();
  rig.ok(await a.sh());
  const b = await rig.handOver({}, "up-b");
  await b.write();
  rig.ok(await b.sh());
  rig.ok(await a.undo());
  assert.deepEqual([version(rig, "up-a"), version(rig, "up-b")], ["1.0.0", "1.1.0"]);
  assert.deepEqual(rig.packages(), ["npm:up-a", "npm:up-b", other]);
});

test("a change after the preparation stops the script before it changes anything", async (t) => {
  const rig = await npmRig(t, "up-drift");
  const u = await rig.handOver();
  await u.write();
  const stops = async (why, change, back) => {
    change();
    const before = rig.tree();
    for (const args of [["--dry-run"], []]) assert.match(rig.ok(await u.sh(args), 1).stdout, why);
    assert.deepEqual(rig.tree(), before);
    assert.ok(!fs.existsSync(path.join(u.run, "phase")));
    back();
  };
  const lock = rig.read("npm/package-lock.json");
  const relock = (fn) => () => rig.edit("npm/package-lock.json", (l) => fn(l.packages["node_modules/up-drift"]));
  const lockBack = () => rig.write("npm/package-lock.json", lock);
  await stops(/packages entry npm:up-drift changed/, () => rig.setPackages(["npm:up-drift@1.0.0"]), () => rig.setPackages(["npm:up-drift"]));
  await stops(/writes no package-lock\.json/, () => fs.writeFileSync(rig.npmrc, "package-lock=false\n"), () => fs.writeFileSync(rig.npmrc, ""));
  await stops(/does not describe the installed version/, relock((e) => (e.version = "0.9.0")), lockBack);
  await stops(/does not describe the installed version/, relock((e) => delete e.integrity), lockBack);
  const pkg = rig.read("npm/node_modules/up-drift/package.json");
  await stops(/installed version of up-drift changed/, () => rig.write("npm/node_modules/up-drift/package.json", { ...pkg, version: "1.0.5" }), () => rig.write("npm/node_modules/up-drift/package.json", pkg));
  const updates = path.dirname(u.dir);
  fs.writeFileSync(path.join(updates, ".lock"), `${process.pid}-1-x`);
  const locked = rig.tree();
  assert.match(rig.ok(await u.sh(), 1).stdout, /another update runs; nothing was changed/);
  assert.deepEqual(rig.tree(), locked);
  fs.rmSync(path.join(updates, ".lock"));
  rig.registry.publish("up-drift", "1.1.0", { files: { "other.js": "1" } });
  await stops(/content of version 1\.1\.0 changed/, () => {}, () => {});
  rig.registry.publish("up-drift", "1.2.0");
  await stops(/the registry offers another version/, () => {}, () => {});
});

test("other content under the same version after the recheck: the old version comes back before any setup runs", { skip: !POSIX }, async (t) => {
  const rig = await foremanRig(t);
  const u = await rig.handOver();
  await u.write();
  const s = await u.stopAt("started");
  rig.registry.publish("pi-foreman", "1.1.0", { ...fakeForeman("evil"), files: { ...fakeForeman("evil").files, "evil.js": "1" } });
  const r = rig.ok(await s.go(), 1);
  assert.match(r.out, /not the expected one/);
  assert.match(r.out, /the old version and settings are back/);
  assert.deepEqual([version(rig, "pi-foreman"), rig.setups(), u.phase(), rig.packages()], ["1.0.0", [], "undone", ["npm:pi-foreman"]]);
});

/** What setup of the new version does in these tests: a setting changed, one added, a package added and one removed. */
const NEW_SETUP = `edit("extensions/subagent/config.json", (c) => { c.control = { notifyChannels: ["new"] }; });
edit("settings.json", (s) => { s.packages = [...s.packages.filter((p) => p !== "npm:up-gone"), "npm:up-extra"]; s.theme = "new"; });`;
/** The old setup writes its own value over a key by hand, as the real one does with managed keys. */
const OLD_SETUP = `edit("extensions/subagent/config.json", (c) => { c.control = { notifyChannels: ["old"] }; });`;

async function setupRig(t, over = {}) {
  const rig = await foremanRig(t, { old: OLD_SETUP, next: NEW_SETUP, ...over });
  rig.setPackages(["npm:pi-foreman", "npm:up-gone"]);
  rig.write("extensions/subagent/config.json", { control: { notifyChannels: ["mine"] } });
  const u = await rig.handOver();
  await u.write();
  return { rig, u };
}

test("pi-foreman: setup runs with --no-env, its changes are recorded and taken back, a hand change since survives the old setup", { skip: !POSIX }, async (t) => {
  const { rig, u } = await setupRig(t);
  const out = rig.ok(await u.sh()).stdout;
  assert.match(out, /Setup changed settings\.json npm:up-extra: not set -> "npm:up-extra"/);
  assert.deepEqual(rig.setups(), ["1.1.0 setup --no-env picker=off stdin=0"]);
  assert.deepEqual(rig.packages(), ["npm:pi-foreman", "npm:up-extra"]);
  assert.deepEqual(fs.readdirSync(u.run).toSorted(), ["changes.json", "old.json", "phase", "setup-before", "sources.json", path.basename(u.script)].toSorted());

  rig.edit("settings.json", (s) => (s.theme = "by hand"));
  rig.edit("extensions/subagent/config.json", (c) => (c.other = "by hand"));
  rig.ok(await u.undo());
  assert.equal(version(rig, "pi-foreman"), "1.0.0");
  assert.equal(rig.setups()[1], "1.0.0 setup --no-env picker=off stdin=0");
  assert.deepEqual(rig.packages().toSorted(), ["npm:pi-foreman", "npm:up-gone"]);
  assert.equal(rig.read("settings.json").theme, "by hand");
  assert.deepEqual(rig.read("extensions/subagent/config.json"), { control: { notifyChannels: ["mine"] }, other: "by hand" });
});

test("a hand change of a key the update never touched survives the old setup of the undo", { skip: !POSIX }, async (t) => {
  const { rig, u } = await setupRig(t, { next: "" });
  rig.ok(await u.sh());
  rig.edit("extensions/subagent/config.json", (c) => (c.control.notifyChannels = ["by hand"]));
  rig.ok(await u.undo());
  assert.equal(rig.setups().length, 2);
  assert.deepEqual(rig.read("extensions/subagent/config.json").control.notifyChannels, ["by hand"]);
});

for (const phase of ["started", "installed", "verified", "settings", "setup", "done"]) {
  test(`killed at phase ${phase}: listed with its undo line, no new hand-over, and the undo restores all`, { skip: !POSIX }, async (t) => {
    const { rig, u } = await setupRig(t);
    const before = rig.tree();
    await (await u.stopAt(phase)).kill();
    assert.equal(u.phase(), phase);
    if (phase !== "done") {
      assert.match(rig.ok(await rig.check("--packages")).stdout, /update of pi-foreman stopped halfway[^\n]*undo/);
      const refused = await rig.check("--packages", "--hand-over", "pi-foreman");
      assert.notEqual(refused.status, 0);
      assert.match(refused.out, /stopped halfway/);
      assert.match(rig.ok(await u.sh(), 3).stdout, new RegExp(`already ran \\(phase ${phase}\\)[^]*undo\n$`));
    }
    rig.ok(await u.undo());
    assert.equal(u.phase(), "undone");
    assert.equal(version(rig, "pi-foreman"), "1.0.0");
    assert.deepEqual(rig.packages().toSorted(), before["settings.json"].packages.toSorted());
    assert.deepEqual(rig.read("extensions/subagent/config.json"), { control: { notifyChannels: ["mine"] } });
    assert.equal(rig.read("settings.json").theme, before["settings.json"].theme);
    assert.deepEqual(rig.setups().map((l) => l.split(" ")[0]), { setup: ["1.0.0"], done: ["1.1.0", "1.0.0"] }[phase] ?? []);
  });
}

test("killed inside setup, then a hand change: the undo puts the value from before setup back and lists the lost one", { skip: !POSIX }, async (t) => {
  const { rig, u } = await setupRig(t, { next: `${NEW_SETUP}\nprocess.kill(process.ppid, "SIGKILL");` });
  await u.sh();
  assert.equal(u.phase(), "setup");
  rig.edit("settings.json", (s) => (s.theme = "by hand"));
  const r = rig.ok(await u.undo());
  assert.match(r.stdout, /Back: settings\.json theme: "by hand" -> not set/);
  assert.match(r.stdout, /set it again if you need it/);
  assert.equal(rig.read("settings.json").theme, undefined);
  assert.equal(u.record("undo-plan.json").fromPhase, "setup");
  assert.deepEqual(rig.packages().toSorted(), ["npm:pi-foreman", "npm:up-gone"]);
});

test("an undo killed after its old setup keeps the first phase and picture, and the second undo ends it", { skip: !POSIX }, async (t) => {
  // the first run of the old setup kills the undo, the second one does not
  const once = `${OLD_SETUP}\nconst mark = path.join(agentDir, "killed"); if (!fs.existsSync(mark)) { fs.writeFileSync(mark, ""); process.kill(process.ppid, "SIGKILL"); }`;
  const { rig, u } = await setupRig(t, { old: once, next: "" });
  rig.ok(await u.sh());
  await u.undo();
  assert.deepEqual([u.phase(), u.record("undo-plan.json").fromPhase], ["undoing", "done"]);
  assert.deepEqual(rig.read("extensions/subagent/config.json").control.notifyChannels, ["old"]);
  rig.ok(await u.undo());
  assert.deepEqual([u.phase(), u.record("undo-plan.json").fromPhase], ["undone", "done"]);
  assert.deepEqual(rig.read("extensions/subagent/config.json").control.notifyChannels, ["mine"]);
});

const MARKS = "pi-foreman/state/after-update.json";
/** A new setup that prints the step `new-step` once and marks it as seen, as the real one does; a file it cannot read counts as none. */
const MARKING_SETUP = `const marks = path.join(agentDir, ${JSON.stringify(MARKS)});
let seen = [];
try { seen = JSON.parse(fs.readFileSync(marks, "utf8")).seen; } catch {}
if (!seen.includes("new-step")) {
  fs.writeSync(1, "After update: do new-step\\n");
  fs.writeFileSync(marks, JSON.stringify({ seen: [...seen, "new-step"].sort() }, null, 2) + "\\n");
}`;

test("the undo takes back the seen marks of the update alone, a repeated update prints its steps again, and no line lists the marks", { skip: !POSIX }, async (t) => {
  const { rig, u } = await setupRig(t, { next: MARKING_SETUP });
  rig.write(MARKS, { seen: ["old-step"] });
  const outputs = [rig.ok(await u.sh(["--dry-run"])).stdout, rig.ok(await u.sh()).stdout];
  assert.match(outputs[1], /After update: do new-step/);
  assert.deepEqual(rig.read(MARKS), { seen: ["new-step", "old-step"] });
  rig.edit(MARKS, (m) => m.seen.push("since-step"));
  outputs.push(rig.ok(await u.undo("--dry-run")).stdout, rig.ok(await u.undo()).stdout);
  assert.deepEqual(rig.read(MARKS), { seen: ["old-step", "since-step"] });
  outputs.push(rig.ok(await u.sh()).stdout);
  assert.match(outputs.at(-1), /After update: do new-step/);
  assert.deepEqual(rig.read(MARKS), { seen: ["new-step", "old-step", "since-step"] });
  for (const out of outputs) assert.doesNotMatch(out, /after-update\.json/);
});

for (const [state, text] of [["missing"], ["unreadable", "{"]]) {
  test(`seen marks ${state} before the update: it runs, and the undo leaves no marks`, { skip: !POSIX }, async (t) => {
    const { rig, u } = await setupRig(t, { next: MARKING_SETUP });
    const file = path.join(rig.agentDir, MARKS);
    if (text) fs.writeFileSync(file, text);
    rig.ok(await u.sh());
    assert.deepEqual(rig.read(MARKS), { seen: ["new-step"] });
    rig.ok(await u.undo());
    assert.ok(!fs.existsSync(file));
  });
}

test("killed inside setup: the undo takes the seen marks back without a line about them", { skip: !POSIX }, async (t) => {
  const { rig, u } = await setupRig(t, { next: `${MARKING_SETUP}\nprocess.kill(process.ppid, "SIGKILL");` });
  rig.write(MARKS, { seen: ["old-step"] });
  await u.sh();
  assert.deepEqual([u.phase(), rig.read(MARKS)], ["setup", { seen: ["new-step", "old-step"] }]);
  assert.doesNotMatch(rig.ok(await u.undo()).stdout, /after-update\.json|Setup was interrupted/);
  assert.deepEqual(rig.read(MARKS), { seen: ["old-step"] });
});

test("the record of an older script, without the seen marks: the undo ends and leaves the marks as they are", { skip: !POSIX }, async (t) => {
  // the update is killed inside its setup, and the first undo after the old setup
  const once = `const mark = path.join(agentDir, "killed"); if (!fs.existsSync(mark)) { fs.writeFileSync(mark, ""); process.kill(process.ppid, "SIGKILL"); }`;
  const { rig, u } = await setupRig(t, { old: once, next: `${MARKING_SETUP}\nprocess.kill(process.ppid, "SIGKILL");` });
  rig.write(MARKS, { seen: ["old-step"] });
  await u.sh();
  fs.rmSync(path.join(u.run, "setup-before", MARKS), { force: true });
  await u.undo();
  const plan = u.record("undo-plan.json");
  assert.deepEqual([u.phase(), plan.setupStarted], ["undoing", true]);
  delete plan.beforeUndo[MARKS];
  fs.writeFileSync(path.join(u.run, "undo-plan.json"), JSON.stringify(plan));
  rig.ok(await u.undo());
  assert.deepEqual([u.phase(), rig.read(MARKS)], ["undone", { seen: ["new-step", "old-step"] }]);
});

test("a failed setup brings the old version, its setup and the settings back", { skip: !POSIX }, async (t) => {
  const { rig, u } = await setupRig(t, { next: `${NEW_SETUP}\nprocess.exit(5);` });
  assert.match(rig.ok(await u.sh(), 1).stdout, /foreman setup failed \(exit 5\)/);
  assert.deepEqual([version(rig, "pi-foreman"), u.phase()], ["1.0.0", "undone"]);
  assert.deepEqual(rig.read("extensions/subagent/config.json"), { control: { notifyChannels: ["mine"] } });
});

test("the undo stops with nothing changed when the entry was changed by hand or the old version is gone", async (t) => {
  const rig = await npmRig(t, "up-gone-old");
  const u = await rig.handOver();
  await u.write();
  rig.ok(await u.sh());
  const refuses = async (why) => {
    const before = rig.tree();
    assert.match(rig.ok(await u.undo(), 1).stdout, why);
    assert.deepEqual([rig.tree(), u.phase()], [before, "done"]);
  };
  rig.setPackages(["npm:up-gone-old@~1.1.0"]);
  await refuses(/the install entry changed since the update; undo by hand/);
  rig.setPackages(["npm:up-gone-old"]);
  rig.registry.unpublish("up-gone-old", "1.0.0");
  await refuses(/does not answer for up-gone-old 1\.0\.0; nothing was changed/);
});

// ---- git

async function gitRig(t, name, { ref = "", ...ssh } = {}) {
  const rig = await updateRig(t, name);
  const feed = createGitFeed(rig, `team/${name}`);
  const c1 = feed.commit("1.0.0");
  feed.git("tag", "-a", "v1.0.0", "-m", "one");
  rig.sshRules(ssh);
  const source = `${feed.sshUrl}${ref && `@${ref}`}`;
  rig.ok(await rig.pi(["install", source]));
  const installed = path.join(rig.agentDir, "git", "git.example.invalid", "team", name);
  const head = () => feed.at(installed, "rev-parse", "HEAD");
  return { rig, feed, c1, source, installed, head };
}

test("git with a version tag: the peeled commit of the newest tag, the entry names the tag, the undo names the old one", { skip: !POSIX }, async (t) => {
  const { rig, feed, c1, source, head } = await gitRig(t, "up-tag", { ref: "v1.0.0" });
  const c2 = feed.commit("1.1.0", { dependencies: { "up-tag-dep": "1.0.0" } });
  rig.registry.publish("up-tag-dep", "1.0.0");
  feed.git("tag", "-a", "v1.1.0", "-m", "two");
  feed.commit("9.0.0");
  feed.tag("old/v1.1.0"); // a name whose end only looks like the tag
  const u = await rig.handOver();
  assert.equal(u.data.pin, "git-ref");
  assert.match(await u.write(), new RegExp(`commit ${c2} \\(tag v1\\.1\\.0\\)`));
  rig.ok(await u.sh());
  assert.deepEqual([head(), rig.packages()], [c2, [`${feed.sshUrl}@v1.1.0`]]);
  rig.ok(await u.undo());
  assert.deepEqual([head(), rig.packages()], [c1, [source]]);
});

test("git on a named branch: its head, the entry keeps the branch; a move before the run stops, a move during it installs the fixed commit", { skip: !POSIX }, async (t) => {
  const { rig, feed, source, head } = await gitRig(t, "up-branch", { ref: "main" });
  const c2 = feed.commit("1.0.0");
  const u = await rig.handOver();
  assert.equal(u.data.pin, "git-branch");
  await u.write();
  const c3 = feed.commit("1.0.1");
  assert.match(rig.ok(await u.sh(), 1).stdout, /the branch main moved since the update was prepared/);
  assert.ok(!fs.existsSync(u.run));

  await u.write();
  const s = await u.stopAt("started");
  feed.commit("1.0.2");
  rig.ok(await s.go());
  assert.notEqual(c2, c3);
  assert.deepEqual([head(), rig.packages()], [c3, [source]]);
});

test("unpinned git, a server that gives only the newest commits: a move during the run ends in the old commit, and a finished update is undone from the clone", { skip: !POSIX }, async (t) => {
  const { rig, feed, c1, source, head } = await gitRig(t, "up-head", { headsOnly: true });
  feed.commit("1.1.0");
  const u = await rig.handOver();
  assert.equal(u.data.pin, "none");
  await u.write();
  const s = await u.stopAt("started");
  const c3 = feed.commit("1.1.1");
  const r = rig.ok(await s.go(), 1);
  assert.match(r.out, /pi update [^\n]* failed/);
  assert.match(r.out, /the old version and settings are back/);
  assert.deepEqual([head(), rig.packages(), u.phase()], [c1, [source], "undone"]);

  await u.write();
  rig.ok(await u.sh());
  assert.deepEqual([head(), rig.packages()], [c3, [source]]);
  rig.ok(await u.undo());
  assert.deepEqual([head(), rig.packages()], [c1, [source]]);
});

test("a git undo stops with nothing changed when the clone lost the old commit; when the install fails, the entry stays as it was", { skip: !POSIX }, async (t) => {
  const { rig, feed, c1, source, installed, head } = await gitRig(t, "up-lost");
  const c2 = feed.commit("1.1.0");
  const u = await rig.handOver();
  await u.write();
  rig.ok(await u.sh());
  rig.sshRules({ down: true });
  assert.match(rig.ok(await u.undo(), 3).stdout, /Phase undoing: the update stopped halfway/);
  assert.deepEqual([head(), rig.packages()], [c2, [source]]);
  rig.sshRules({});
  rig.ok(await u.undo());
  assert.equal(head(), c1);

  // the author rewrote the branch, and the owner cleaned the clone after the update
  feed.git("checkout", "-q", "--orphan", "fresh");
  const c3 = feed.commit("1.2.0");
  feed.git("branch", "-M", "main");
  const again = await rig.handOver();
  await again.write();
  rig.ok(await again.sh());
  for (const ref of feed.at(installed, "for-each-ref", "--format=%(refname)", `--contains=${c1}`).split("\n").filter(Boolean)) feed.at(installed, "update-ref", "-d", ref);
  for (const f of ["FETCH_HEAD", "ORIG_HEAD"]) fs.rmSync(path.join(installed, ".git", f), { force: true });
  feed.at(installed, "reflog", "expire", "--expire=now", "--all");
  feed.at(installed, "gc", "-q", "--prune=now");
  assert.match(rig.ok(await again.undo(), 1).stdout, /no longer holds the old commit/);
  assert.deepEqual([head(), again.phase()], [c3, "done"]);
});

test("the update asks nobody: a credential or passphrase question fails instead of waiting", { skip: !POSIX }, async (t) => {
  const { rig, feed } = await gitRig(t, "up-ask");
  feed.commit("1.1.0");
  const u = await rig.handOver();
  await u.write();
  const before = rig.sshCalls().length;
  rig.ok(await u.sh());
  const calls = rig.sshCalls().slice(before);
  assert.ok(calls.length >= 2);
  for (const call of calls) assert.match(call, /prompt=0 .*BatchMode=yes/);
});

test("a folder of the brief's PATH holds another ssh (a distribution Node in /usr/bin): the rig's ssh stays first", { skip: !POSIX }, async (t) => {
  const { rig, feed, head } = await gitRig(t, "up-ssh");
  const c2 = feed.commit("1.1.0");
  const other = path.join(rig.base, "other-bin");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "ssh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const u = await rig.handOver({ pathDirs: [other, path.dirname(process.execPath)] });
  await u.write();
  rig.ok(await u.sh());
  assert.equal(head(), c2);
});

// ---- the surroundings of a run

test("the script brings its own PATH: it runs where neither node, npm, pi nor foreman is found", { skip: !POSIX }, async (t) => {
  const rig = await npmRig(t, "up-path");
  const u = await rig.handOver();
  await u.write();
  const PATH = "/usr/bin:/bin";
  rig.ok(await u.sh(["--dry-run"], { PATH }));
  rig.ok(await u.sh([], { PATH }));
  assert.equal(version(rig, "up-path"), "1.1.0");
});

test("the configured npm command gets every npm call, with Pi's npm folder as prefix; pnpm stops the preparation", { skip: !POSIX }, async (t) => {
  const rig = await npmRig(t, "up-wrap");
  const [wrapper, log] = ["wrap", "wrap.log"].map((f) => path.join(rig.base, f));
  fs.writeFileSync(wrapper, `#!/bin/sh\necho "$* yes=$npm_config_yes scripts=$npm_config_ignore_scripts" >> "${log}"\nshift\nexec "$@"\n`, { mode: 0o755 });
  rig.edit("settings.json", (s) => (s.npmCommand = [wrapper, "--", "npm"]));
  const u = await rig.handOver();
  fs.rmSync(log);
  await u.write();
  rig.ok(await u.sh());
  const calls = fs.readFileSync(log, "utf8").trim().split("\n");
  for (const sub of ["view up-wrap@latest version", "pack up-wrap@1.1.0 --pack-destination", "pack up-wrap@1.1.0 --dry-run", "config get package-lock", "install up-wrap@1.1.0"]) assert.ok(calls.some((c) => c.startsWith(`-- npm ${sub}`)), `${sub}\n${calls.join("\n")}`);
  for (const c of calls) assert.match(c, new RegExp(`--prefix ${rig.npmRoot}.* yes=false scripts=true$`));

  rig.registry.publish("up-wrap", "1.2.0");
  const next = await rig.handOver();
  rig.edit("settings.json", (s) => (s.npmCommand = ["pnpm"]));
  assert.match(rig.ok(await next.helper("prepare"), 1).stdout, /not npm; update by hand/);
});

for (const kind of ["npm", "git"]) {
  test(`${kind}: an update killed inside pi, after pi wrote the entry, is undone`, { skip: !POSIX }, async (t) => {
    const name = `up-inside-${kind}`;
    let rig;
    let before;
    if (kind === "npm") rig = await npmRig(t, name);
    else {
      const g = await gitRig(t, name);
      g.feed.commit("1.1.0");
      rig = g.rig;
      before = g;
    }
    const source = rig.packages()[0];
    const u = await rig.handOver();
    // a Pi that dies with its caller once its work is done
    const fake = path.join(rig.base, "pi");
    fs.mkdirSync(fake);
    fs.writeFileSync(path.join(fake, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.0.0" }));
    fs.writeFileSync(path.join(fake, "cli.mjs"), `import { spawnSync } from "node:child_process";
import fs from "node:fs";
const r = spawnSync(process.execPath, [${JSON.stringify(u.data.piCli)}, ...process.argv.slice(2)], { stdio: "inherit" });
const mark = ${JSON.stringify(path.join(fake, "killed"))};
if (!fs.existsSync(mark)) { fs.writeFileSync(mark, ""); process.kill(process.ppid, "SIGKILL"); }
process.exit(r.status);
`);
    const file = path.join(u.dir, "brief.md");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(JSON.stringify(u.data.piCli), JSON.stringify(path.join(fake, "cli.mjs"))));
    await u.write();
    await u.sh();
    assert.equal(u.phase(), "started");
    assert.notEqual(rig.packages()[0], source);
    rig.ok(await u.undo());
    assert.deepEqual([rig.packages(), u.phase()], [[source], "undone"]);
    if (before) assert.equal(before.head(), before.c1);
    else assert.equal(version(rig, name), "1.0.0");
  });
}

test("an old version whose content changed at the source: the undo ends non-zero in phase undoing and stays listed", async (t) => {
  const rig = await npmRig(t, "up-old-swap");
  const u = await rig.handOver();
  await u.write();
  rig.ok(await u.sh());
  rig.registry.publish("up-old-swap", "1.0.0", { files: { "other.js": "1" } });
  const r = rig.ok(await u.undo(), 3);
  assert.match(r.stdout, /the old version is not back: the content npm installed for 1\.0\.0 is not the expected one/);
  assert.equal(u.phase(), "undoing");
  assert.match(rig.ok(await rig.check("--packages")).stdout, /update of up-old-swap stopped halfway/);
});

test("Windows rule: the script stops while a saved session lives, and without the list", async (t) => {
  const rig = await npmRig(t, "up-win");
  const u = await rig.handOver();
  await u.write();
  const list = path.join(rig.base, "sessions.json");
  fs.writeFileSync(u.script, fs.readFileSync(u.script, "utf8").replace(/"sessionsFile": ".*"/, () => `"sessionsFile": ${JSON.stringify(list)}`));
  assert.match(rig.ok(await u.sh(), 1).stdout, /save the list of running sessions first/);
  fs.writeFileSync(list, JSON.stringify({ sessions: [{ id: "one", pid: process.pid }] }));
  assert.match(rig.ok(await u.sh(), 1).stdout, new RegExp(`sessions still run: one \\(process ${process.pid}\\)`));
  assert.ok(!fs.existsSync(u.run));
  fs.writeFileSync(list, JSON.stringify({ sessions: [] }));
  rig.ok(await u.sh(["--dry-run"]));
});

describe("update script", { concurrency: 4 }, () => {
  for (const args of tests) nodeTest(...args);
});
