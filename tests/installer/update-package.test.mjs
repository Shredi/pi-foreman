// The helper of the skill updating-packages: its rules on their own, and what `prepare` refuses with the real check, hand-over, npm and git.
// The script it writes runs in update-script.test.mjs.
import "./_hermetic-env.mjs";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { briefText } from "../../extensions/core-adapter/pkghandover.ts";
import { createGitFeed } from "./fixtures/pkg-feed.mjs";
import { fakeForeman, updateRig } from "./fixtures/update-rig.mjs";
import { checkStaged, isLatestRelease, main, otherSessions, piRequirement, proposal, readBrief, restartLines, scriptText, selectSettings, selectSteps, windowsOrder } from "../../skills/updating-packages/scripts/update-package.mjs";

const POSIX = process.platform !== "win32";
const PI = "@earendil-works/pi-coding-agent";
const abs = (...p) => path.resolve(path.sep, "x", ...p);
const COMMIT = "a".repeat(40);
const brief = (over = {}) => ({
  name: "up-pkg", installed: "1.0.0", latest: "1.1.0", tag: "", branch: "", headCommit: "", pin: "none", feed: "npm:up-pkg", source: "npm:up-pkg",
  installedPath: abs("pkg"), foremanBin: abs("foreman"), scratch: abs("scratch"), agentDir: abs("agent"), node: abs("node"), piCli: abs("cli.js"), pathDirs: [abs("bin")], ...over,
});
const tempDir = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-up-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const put = (root, files) => {
  for (const [file, doc] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), typeof doc === "string" ? doc : JSON.stringify(doc));
  }
};

test("the brief: every field is checked again, and one bad field stops", () => {
  assert.deepEqual(readBrief(briefText(brief())), brief());
  const git = { feed: "https://h.example/o/r", source: "https://h.example/o/r@v1.0.0", pin: "git-ref", tag: "v1.1.0" };
  assert.deepEqual(readBrief(briefText(brief(git))), brief(git));
  const bad = { name: "--global", installed: "1.0; rm", latest: "new", tag: "$(id)", branch: "-x", headCommit: "abc", pin: "other", feed: "ext::sh -c id", source: "../local", installedPath: "pkg", foremanBin: "foreman", scratch: "s", agentDir: "", node: `${abs("node")}\n`, piCli: 5, pathDirs: ["bin"] };
  for (const [key, value] of Object.entries(bad)) assert.throws(() => readBrief(briefText(brief({ [key]: value }))), /no valid Data block/, key);
  assert.throws(() => readBrief(briefText(brief({ feed: "https://me:word@h.example/o/r" }))), /no valid Data block/);
  assert.throws(() => readBrief("no data"), /no valid Data block/);
});

test("the staged version must be the target's; a branch may not fall back or bring a prerelease to a stable install", () => {
  const d = (over) => ({ name: "p", tag: "", branch: "", old: { version: "1.0.0" }, ...over });
  assert.equal(checkStaged(d(), { name: "p", version: "1.1.0" }, "1.1.0"), "1.1.0");
  assert.equal(checkStaged(d({ tag: "v1.1.0" }), { name: "p", version: "1.1.0" }, "1.1.0"), "1.1.0");
  assert.throws(() => checkStaged(d({ tag: "v1.1.0" }), { name: "p", version: "1.0.9" }, "1.1.0"), /says it is 1\.0\.9, not 1\.1\.0/);
  assert.throws(() => checkStaged(d(), { name: "q", version: "1.1.0" }, "1.1.0"), /names itself "q", not p/);
  for (const version of ["1.0.0", "1.0.1"]) assert.equal(checkStaged(d({ branch: "main" }), { name: "p", version }, ""), version);
  for (const version of ["0.9.0", "1.1.0-rc.1"]) assert.throws(() => checkStaged(d({ branch: "main" }), { name: "p", version }, ""), /not above the installed 1\.0\.0/);
  assert.equal(checkStaged(d({ branch: "main", old: { version: "1.1.0-rc.1" } }), { name: "p", version: "1.1.0-rc.2" }, ""), "1.1.0-rc.2");
});

test("Pi requirement: pi-foreman by its line, other packages by >=, ^ and exact; any other form is asked", () => {
  const own = (pi, range) => Object.keys(piRequirement("pi-foreman", pi, {}, { pi: { range } }))[0];
  assert.deepEqual([own("1.11.3", "1.11.x"), own("1.10.9", "1.11.x"), own("2.0.0", "1.11.x"), own("1.12.0", "1.11.x"), own("1.11.0", ">=1")], ["note", "stop", "stop", "note", "ask"]);
  assert.match(piRequirement("pi-foreman", "1.12.0", {}, { pi: { range: "1.11.x" } }).note, /newer than the line/);
  const other = (pi, range, field = "peerDependencies") => Object.keys(piRequirement("p", pi, range === undefined ? {} : { [field]: { [PI]: range } }))[0];
  for (const [pi, range, want] of [
    ["1.11.0", ">=1.11.0", "note"], ["1.10.9", ">=1.11.0", "stop"], ["2.0.0", ">= 1.11.0", "note"], ["1.12.0", "^1.11.0", "note"], ["2.0.0", "^1.11.0", "stop"],
    ["0.3.1", "^0.2.0", "stop"], ["0.2.9", "^0.2.0", "note"], ["1.11.0", "1.11.0", "note"], ["1.11.1", "1.11.0", "stop"],
    ["1.11.0", "*", "ask"], ["1.11.0", undefined, "ask"], ["1.11.0", ">=1 <2", "ask"], ["1.11.0", { a: 1 }, "ask"],
  ]) assert.equal(other(pi, range), want, `${pi} ${JSON.stringify(range)}`);
  assert.equal(other("1.0.0", ">=1.11.0", "engines"), "stop");
});

test("the Latest mark comes from the redirect of the releases page; no answer is no proof", async () => {
  const asked = [];
  const ask = (location) => async (url) => (asked.push(url), { headers: new Headers(location ? { location } : {}) });
  assert.equal(await isLatestRelease("https://h.example/o/r.git", "v1.1.0", ask("https://h.example/o/r/releases/tag/v1.1.0")), true);
  assert.equal(await isLatestRelease("git@h.example:o/r.git", "v1.1.0", ask("https://h.example/o/r/releases/tag/v1.0.0")), false);
  assert.equal(await isLatestRelease("ssh://git@h.example:22/o/r", "v1.1.0", ask()), false);
  assert.equal(await isLatestRelease("https://h.example/o/r", "v1.1.0", async () => { throw new Error("offline"); }), false);
  assert.deepEqual(new Set(asked), new Set(["https://h.example/o/r/releases/latest"]));
});

test("steps: a range, none declared, and everything as unclear for a version form the range does not know", (t) => {
  const root = tempDir(t);
  const step = (id, release) => ({ id, kind: "manual", text: `Text of ${id}.`, release });
  const manifest = { name: "pi-foreman", pi: { foreman: { afterUpdate: "./steps" } } };
  put(root, { "package.json": { name: "pi-foreman" } });
  const d = (from, to, branch = "") => ({ name: "pi-foreman", branch, old: { version: from }, target: { version: to } });
  assert.equal(selectSteps(d("1.0.0", "1.1.0"), root), null);
  put(root, { "package.json": manifest, "steps/a.json": step("a", "1.0.0"), "steps/b.json": step("b", "1.1.0"), "steps/c.json": step("c", "") });
  const ids = (s) => [s.sure, s.unclear].map((l) => l.map((x) => x.id));
  assert.deepEqual(ids(selectSteps(d("1.0.0", "1.1.0"), root)), [["b"], []]);
  assert.deepEqual(ids(selectSteps(d("1.0.0", "1.1.0", "main"), root)), [["b"], ["c"]], "a branch may hold steps of the next release");
  assert.deepEqual(ids(selectSteps(d("1.0.0-beta.1", "1.1.0"), root)), [[], ["a", "b", "c"]]);
  put(root, { "steps/bad.json": { id: "bad", kind: "run" } });
  assert.throws(() => selectSteps(d("1.0.0", "1.1.0"), root), /not valid/);
});

test("settings: only named keys the package knows, never a value the user has set; the rest is listed", (t) => {
  const root = tempDir(t);
  const dir = (n) => path.join(root, n);
  put(root, {
    "agent/foreman.json": { have: { a: 1 }, old: { gone: 5, other: 1 }, flat: 3 },
    "stage/package.json": { name: "p", pi: { foreman: { config: "./d.json" } } }, "stage/d.json": { have: { a: 0, b: 0 }, flat: { x: 1 }, fresh: { y: 1 } },
    "installed/package.json": { name: "p", pi: { foreman: { config: "./d.json" } } }, "installed/d.json": { old: { gone: 0, unset: 0 } },
  });
  const d = { name: "p", agentDir: dir("agent"), installedPath: dir("installed") };
  const set = (key) => ({ key, default: 2 });
  const got = selectSettings(d, [
    { settings: ["have.a", "have.b", "flat.x", "fresh.y", "nowhere.z", "__proto__.x"].map(set) },
    { removed: ["old.gone", "old.unset", "old.other"] },
    { text: "Remove `have.a` from your settings and add `fresh.z`." },
  ], dir("stage"));
  assert.deepEqual(got.set, [{ key: "have.b", value: 2 }, { key: "fresh.y", value: 2 }]);
  assert.deepEqual(got.remove, ["old.gone"]);
  assert.deepEqual(got.left.map((l) => l.replace(/:.*/, "")), ["have.a", "flat.x", "nowhere.z", "__proto__.x", "old.other"]);
  fs.rmSync(path.join(dir("stage"), "d.json"));
  if (POSIX) {
    fs.symlinkSync(path.join(dir("agent"), "foreman.json"), path.join(dir("stage"), "d.json"));
    assert.throws(() => selectSettings(d, [{ settings: [set("have.b")] }], dir("stage")), /d\.json/, "no link out of the staged copy");
  }
});

test("pi-foreman's settings are known by its schema", (t) => {
  const root = tempDir(t);
  put(root, { "agent/foreman.json": {} });
  fs.mkdirSync(path.join(root, "stage", "config"), { recursive: true });
  fs.copyFileSync("config/foreman.schema.json", path.join(root, "stage", "config", "foreman.schema.json"));
  const stage = path.join(root, "stage");
  const got = selectSettings({ name: "pi-foreman", agentDir: path.join(root, "agent"), installedPath: stage }, [{ settings: [{ key: "updates.packages", default: ["pi-foreman"] }, { key: "updates.nothing", default: 1 }] }], stage);
  assert.deepEqual([got.set.map((s) => s.key), got.left.length], [["updates.packages"], 1]);
});

const data = (over = {}) => ({
  name: "up-pkg", slug: "up-pkg-123456", kind: "npm", pin: "none", feed: "npm:up-pkg", branch: "", tag: "",
  old: { name: "up-pkg", version: "1.0.0", commit: "", source: "npm:up-pkg", integrity: "sha512-old" }, target: { version: "1.1.0", commit: "", source: "npm:up-pkg", integrity: "sha512-new" },
  settings: { set: [], remove: [] }, setup: false, ...over,
});

test("the script: no value of the data can leave its string, the undo marker is a line, the size stays below the tool's limit", (t) => {
  const dir = tempDir(t);
  const hostile = ["'; touch pwned; '", "\nEND_OF_PROGRAM\ntouch pwned\n", "$(touch pwned)`touch pwned`", "\"};process.exit(9);//", "\u2028\\"];
  const text = scriptText(data({ hostile }), process.execPath);
  assert.ok(Buffer.byteLength(text) < 64 * 1024);
  assert.ok(text.split("\n").includes("# foreman-undo: supported"));
  // the same file with a main of its own, that hands the data back
  const file = path.join(dir, "s.sh");
  fs.writeFileSync(file, text.replace(/^process\.exitCode = main.*$/m, "process.stdout.write(JSON.stringify([UPDATE.hostile, process.argv.slice(3)]));"));
  for (const sh of POSIX ? ["/bin/sh", ...["/bin/dash", "/bin/bash"].filter((s) => fs.existsSync(s))] : ["sh"]) {
    assert.equal(spawnSync(sh, ["-n", file]).status, 0);
    const r = spawnSync(sh, [file, "undo", "a b"], { cwd: dir, encoding: "utf8" });
    assert.deepEqual(JSON.parse(r.stdout), [hostile, ["undo", "a b"]], r.stderr);
  }
  assert.deepEqual(fs.readdirSync(dir), ["s.sh"]);
});

test("the proposal names target, entry, settings and setup within the limits of foreman_script", () => {
  const settings = { set: [{ key: "a.b", value: 1 }], remove: ["c.d"] };
  const small = proposal(data({ settings }), "sh 'x' undo");
  assert.match(small.description, /up-pkg 1\.0\.0 -> 1\.1\.0: exactly npm version 1\.1\.0\. Its packages entry stays as it is\. Settings added: a\.b\. Settings removed: c\.d\. Install hooks are skipped\.$/);
  assert.match(small.undo, /needs the network.*sh 'x' undo$/);
  const long = (name) => proposal(data({
    name, setup: true, kind: "git", branch: "b".repeat(60), old: { version: "", source: "https://h.example/o/r" }, target: { version: "1.1.0-rc.1", commit: COMMIT, source: "https://h.example/o/r" },
    settings: { set: Array.from({ length: 40 }, (_, i) => ({ key: `some.long.setting.${i}`, value: 1 })), remove: [] },
  }), `sh '${"/long".repeat(80)}' undo`);
  const big = long("p".repeat(100));
  assert.match(big.description, /40 settings change \(named in the dry run\).*foreman setup --no-env/);
  assert.ok(big.description.length <= 600 && big.risk.length <= 300 && big.undo.length <= 300, JSON.stringify(big));
  assert.throws(() => long("p".repeat(214)), /too long for a proposal/);
});

// ---- sessions

const live = (n, over = {}) => ({ sessionId: `session-${n}`, intercomId: `ic-${n}`, pid: 1000 + n, cwd: abs(`folder ${n}`), label: "", parentIntercom: "", ...over });
const facts = (over = {}) => ({
  defaultAgentDir: true, registry: [{ child: "ic-3", label: "my-round", liveJsonSessionId: null }],
  sessions: [
    { running: true, live: live(1) }, { running: true, live: live(2) }, { running: true, live: live(3) }, { running: false, live: live(4) }, { running: true, live: live(5, { label: "it's", parentIntercom: "x" }) },
  ], ...over,
});

test("the other sessions: running ones only, never the own one, each with a line of its kind", () => {
  const b = brief();
  const list = otherSessions(facts(), "session-1", b, "linux");
  assert.deepEqual(list.map((s) => [s.id, s.pid, s.round, s.label]), [["session-2", 1002, false, ""], ["session-3", 1003, true, "my-round"], ["session-5", 1005, true, ""]]);
  assert.match(list[0].line, /^cd '.*folder 2' && pi --session session-2$/);
  assert.match(list[1].line, /foreman'? session restart my-round$/);
  assert.equal(list[2].line, "", "no line from an unsafe label");
  const custom = otherSessions(facts({ defaultAgentDir: false }), "session-1", b, "linux");
  assert.match(custom[1].line, /^PI_CODING_AGENT_DIR=\S+ \S+ session restart my-round --agent-dir \S+$/);
  const win = otherSessions(facts({ defaultAgentDir: false }), "session-1", { ...b, foremanBin: "C:\\pf\\bin\\foreman", agentDir: "C:\\my agent" }, "win32");
  assert.equal(win[1].line, 'set "PI_CODING_AGENT_DIR=C:\\my agent"&& "C:\\pf\\bin\\foreman.cmd" session restart my-round --agent-dir "C:\\my agent"');
  assert.ok(win[0].line.endsWith(`folder 2" && set "PI_CODING_AGENT_DIR=C:\\my agent"&& "${b.node}" "${b.piCli}" --session session-2`), win[0].line);
  assert.match(win[0].line, /^cd \/d "/, "after this cd a bare pi would be searched in the project folder first");
  assert.equal(otherSessions(facts({ defaultAgentDir: false }), "session-1", { ...b, agentDir: "C:\\100%x" }, "win32")[0].line, "", "a folder cmd.exe would change gets no line");
});

test("a line for a custom settings folder gives the restarted program that folder", (t) => {
  const dir = tempDir(t);
  const agentDir = path.join(dir, "my agent");
  const bin = path.join(dir, "foreman");
  fs.writeFileSync(bin, '#!/bin/sh\necho "[$PI_CODING_AGENT_DIR] $*"\n', { mode: 0o755 });
  fs.writeFileSync(`${bin}.cmd`, "@echo [%PI_CODING_AGENT_DIR%] %*\r\n");
  const { line } = otherSessions(facts({ defaultAgentDir: false }), "session-1", { ...brief(), foremanBin: bin, agentDir }).find((s) => s.label);
  const r = POSIX ? spawnSync("/bin/sh", ["-c", line], { encoding: "utf8" }) : spawnSync("cmd.exe", ["/d", "/s", "/c", `"${line}"`], { encoding: "utf8", windowsVerbatimArguments: true });
  assert.equal(r.stdout.trim().replaceAll('"', ""), `[${agentDir}] session restart my-round --agent-dir ${agentDir}`);
});

test("restart calls: all for pi-foreman, ids in fifties for another package, none without another session", () => {
  const list = Array.from({ length: 51 }, (_, i) => ({ id: `session-${i}`, label: "", line: `line ${i}` }));
  assert.deepEqual(restartLines("pi-foreman", list, false), ['foreman_session_restart {"all":true}']);
  const calls = restartLines("p", list, false).map((l) => JSON.parse(l.slice("foreman_session_restart ".length)).sessions);
  assert.deepEqual(calls.map((c) => c.length), [50, 1]);
  assert.deepEqual(calls.flat(), list.map((s) => s.id));
  assert.deepEqual(restartLines("p", list.slice(0, 1), true).slice(1), ["By hand when the tool leaves session-0 to the owner: line 0"]);
  for (const name of ["pi-foreman", "p"]) assert.deepEqual(restartLines(name, [], false), ["No other session runs: make no restart call"]);
});

test("the Windows order: quit and probe, quit this session, dry run and run in Git Bash, resume with a line for each session", () => {
  const list = otherSessions(facts(), "session-1", { ...brief(), foremanBin: "C:\\pf\\foreman" }, "win32");
  const text = windowsOrder(list, "C:\\my scratch\\update-x.sh", true).join("\n");
  const at = ["1. ", '{"mode":"quit","sessions":["session-2","session-3","session-5"]}', "run the command gone", "no proof", "2. The owner quits this session", "3. The owner opens Git Bash", "sh 'C:/my scratch/update-x.sh' --dry-run\n", "sh 'C:/my scratch/update-x.sh'\n", "4. The owner starts one Pi session with the same PI_CODING_AGENT_DIR", '{"mode":"resume","sessions":["session-2","session-3","session-5"]}', "my-round: ", "session-5: start it again from its own terminal"].map((s) => text.indexOf(s));
  assert.ok(at.every((n, i) => n >= 0 && (!i || n > at[i - 1])), `${at}\n${text}`);
  assert.doesNotMatch(text, /session-1\b/);
  assert.match(windowsOrder([], "s.sh", false).join("\n"), /^1\. No other session runs: nothing to quit\.\n2\. (?:(?!resume)[^])*$/);
});

test("the commands sessions, windows and gone, with the real state of a sandbox", async (t) => {
  const rig = await updateRig(t, "up-ses");
  rig.registry.publish("up-ses", "1.0.0");
  rig.ok(await rig.pi(["install", "npm:up-ses"]));
  rig.registry.publish("up-ses", "1.1.0");
  const state = path.join(rig.base, "state.json");
  const foreman = path.join(rig.base, "foreman");
  fs.writeFileSync(foreman, `#!/bin/sh\n[ "$*" = "session-ops state --json" ] && exec cat "${state.replaceAll("\\", "/")}"\nexit 1\n`, { mode: 0o755 });
  // the living one is this test, although the state's own list of living processes does not name it
  const dead = 2147483647; // a pid no system hands out; the pid of an ended process can be in use again
  const say = (sessions) => fs.writeFileSync(state, JSON.stringify(facts({ defaultAgentDir: false, sessions, alive: [] })));
  say([{ running: true, live: live(1) }, { running: true, live: live(2, { pid: process.pid }) }, { running: true, live: live(3, { pid: dead }) }]);
  const u = await rig.handOver({ foremanBin: foreman });
  rig.env.PI_SESSION_ID = "session-1";
  assert.match(rig.ok(await u.helper("sessions")).stdout, /^foreman_session_restart \{"sessions":\["session-2","session-3"\]\}\nBy hand/);
  assert.match(rig.ok(await u.helper("gone"), 1).stdout, /run the command windows first/);
  fs.mkdirSync(u.data.scratch, { recursive: true });
  assert.match(rig.ok(await u.helper("windows")).stdout, /"mode":"quit","sessions":\["session-2","session-3"\]/);
  const saved = JSON.parse(fs.readFileSync(path.join(u.data.scratch, "sessions.json"), "utf8")).sessions;
  assert.deepEqual(saved.map((s) => [s.id, s.pid, s.round, s.agentDir]), [["session-2", process.pid, false, rig.agentDir], ["session-3", dead, true, rig.agentDir]]);
  assert.match(rig.ok(await u.helper("gone"), 1).stdout, new RegExp(`still running: session-2 \\(process ${process.pid}\\)\\.`));
  say([{ running: true, live: live(1) }, { running: true, live: live(3, { pid: dead }) }]);
  rig.ok(await u.helper("windows"));
  assert.match(rig.ok(await u.helper("gone")).stdout, /All saved sessions are gone/);
  delete rig.env.PI_SESSION_ID;
  assert.match(rig.ok(await u.helper("sessions"), 1).stdout, /must know its own session id/);
});

test("a wrong command is a usage error", async () => {
  for (const args of [[], ["other"], ["prepare", "more"], ["prepare", "--steps", "a"], ["--nope"]]) assert.equal(await main(args), 2, args.join(" "));
});

// ---- prepare

describe("prepare", { concurrency: 4 }, () => {
  const installed = async (t, name, source = `npm:${name}`, opts = {}) => {
    const rig = await updateRig(t, name);
    rig.registry.publish(name, "1.0.0", opts);
    rig.ok(await rig.pi(["install", source]));
    rig.registry.publish(name, "1.1.0", opts);
    return rig;
  };
  const stopped = async (rig, u, why) => {
    const before = rig.tree();
    assert.match(rig.ok(await u.helper("prepare"), 1).stdout, why);
    assert.deepEqual(rig.tree(), before);
    assert.ok(!fs.existsSync(u.data.scratch), "stopped before staging");
  };

  test("a changed install stops before the new version is fetched; an interrupted run comes first", async (t) => {
    const rig = await installed(t, "pre-changed");
    const u = await rig.handOver();
    rig.setPackages([]);
    await stopped(rig, u, /packages entry npm:pre-changed changed/);
    rig.setPackages(["npm:pre-changed"]);
    const file = "npm/node_modules/pre-changed/package.json";
    const pkg = rig.read(file);
    rig.write(file, { ...pkg, version: "1.0.1" });
    await stopped(rig, u, /installed version of pre-changed changed/);
    rig.write(file, pkg);
    rig.edit("npm/package-lock.json", (l) => delete l.packages["node_modules/pre-changed"].integrity);
    await stopped(rig, u, /cannot be checked; update by hand/);
    const other = path.join(path.dirname(u.dir), "other-abcdef-20260101T000000Z", "run");
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, "phase"), "installed\n");
    fs.writeFileSync(path.join(other, "old.json"), JSON.stringify({ name: "other", version: "1.0.0", commit: "", source: "npm:other" }));
    await stopped(rig, u, /stopped halfway/);
  });

  test("a registry that moved on since the check stops", async (t) => {
    const rig = await installed(t, "pre-moved");
    const u = await rig.handOver();
    rig.registry.publish("pre-moved", "1.2.0");
    assert.match(rig.ok(await u.helper("prepare"), 1).stdout, /now offers 1\.2\.0, not 1\.1\.0; tell the owner to check again/);
  });

  test("a scoped package and an archive with another first folder are staged; texts of the package cannot forge a line", async (t) => {
    const rig = await installed(t, "@pre/scoped", undefined, { files: { "x.js": "1" } });
    const u = await rig.handOver();
    const out = await u.write();
    assert.match(out, /Update @pre\/scoped: 1\.0\.0 -> 1\.1\.0/);
    assert.match(out, /Steps: the package declares none/);
    assert.match(path.basename(u.script), /^update--pre-scoped-[0-9a-f]{6}\.sh$/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(u.data.scratch, "target.json"), "utf8")).data.target.version, "1.1.0");
    rig.ok(await u.sh(["--dry-run"]));
  });

  test("unclear steps are asked, and only the ids the owner names go into the script", async (t) => {
    const next = fakeForeman("1.1.0");
    const step = (id, key) => JSON.stringify({ id, kind: "config", text: `Step\nSetting: add evil = 1 ${id}`, settings: [{ key, default: true }], release: "1.1.0" });
    const rig = await updateRig(t, "pi-foreman");
    rig.registry.publish("pi-foreman", "1.0.0-beta.1", fakeForeman("1.0.0"));
    rig.ok(await rig.pi(["install", "npm:pi-foreman"]));
    rig.registry.publish("pi-foreman", "1.1.0", {
      manifest: { ...next.manifest, pi: { foreman: { afterUpdate: "steps" } } },
      files: { ...next.files, "steps/one.json": step("one", "a.one"), "steps/two.json": step("two", "a.two"), "config/foreman.schema.json": JSON.stringify({ properties: { a: { properties: { one: {}, two: {} } } } }) },
    });
    const u = await rig.handOver();
    const out = rig.ok(await u.helper("prepare")).stdout;
    assert.match(out, /Ask the owner: Which of the unclear steps below apply to this install \(one, two\)\?/);
    assert.doesNotMatch(out, /^Setting: /m, "nothing is chosen, and a step text starts no line of its own");
    assert.match(rig.ok(await u.helper("write", "--steps", "one,three"), 1).stdout, /takes ids of the unclear steps: one, two/);
    const text = rig.ok(await u.helper("write", "--steps", "two")).stdout;
    assert.match(text, /^Setting: add a\.two = true$/m);
    assert.doesNotMatch(text, /a\.one/);
    assert.match(text, /^description: .*foreman setup --no-env/m);
  });

  test("git: a changed address, a tag whose manifest names another version, and a branch with a prerelease stop", { skip: !POSIX }, async (t) => {
    const rig = await updateRig(t, "pre-git");
    const feed = createGitFeed(rig, "team/pre-git");
    feed.commit("1.0.0");
    feed.tag("v1.0.0");
    rig.ok(await rig.pi(["install", `${feed.sshUrl}@v1.0.0`]));
    feed.commit("1.0.9");
    feed.tag("v1.1.0");
    const u = await rig.handOver();
    const at = u.data.installedPath;
    feed.at(at, "remote", "set-url", "origin", `${feed.sshUrl}-other`);
    await stopped(rig, u, /git address of pre-git changed/);
    feed.at(at, "remote", "set-url", "origin", feed.sshUrl);
    assert.match(rig.ok(await u.helper("prepare"), 1).stdout, /says it is 1\.0\.9, not 1\.1\.0/);

    rig.setPackages([`${feed.sshUrl}@main`]);
    feed.commit("2.0.0-rc.1");
    const b = await rig.handOver();
    assert.match(rig.ok(await b.helper("prepare"), 1).stdout, /branch main now holds 2\.0\.0-rc\.1, which is not above the installed 1\.0\.0/);
  });
});
