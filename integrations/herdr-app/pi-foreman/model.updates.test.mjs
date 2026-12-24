import test from "node:test";
import assert from "node:assert/strict";
import { parseRadarDoc, radarKey, updateGroups, updateText, handOverRun, handOverRefusal } from "./model.js";

const parse = (over) => parseRadarDoc(JSON.stringify({ v: 1, roots: [], ...over }));
const npm = { name: "pi-foreman", installed: "0.2.0", latest: "0.3.0" };
const git = { name: "@acme/tools", installed: "1.0.0", latest: "", branch: "main" };
const half = { name: "pi-foreman", interrupted: true, undoLine: 'sh "/a/run/update-x.sh" undo' };
const rec = (updates, over = {}) => ({ ok: true, updates, updatesBlocked: false, ...over });

test("parseRadarDoc carries updates and updatesBlocked; an older radar has neither", () => {
  const d = parse({ updates: [npm, git, half], updatesBlocked: true });
  assert.deepEqual(d.updates, [npm, git, half]);
  assert.equal(d.updatesBlocked, true);
  const old = parse({});
  assert.ok(!("updates" in old) && !("updatesBlocked" in old));
});

test("parseRadarDoc drops malformed update entries and cleans text", () => {
  assert.equal(parse({ updates: "x", updatesBlocked: "yes" }).updates, undefined);
  assert.equal(parse({ updates: "x", updatesBlocked: "yes" }).updatesBlocked, undefined);
  assert.equal(parse({ updates: [null, 3, {}, { name: "--now", latest: "1.0.0" }, { name: "a b", latest: "1.0.0" }, { name: "ok" }] }).updates, undefined);
  const [u] = parse({ updates: [{ ...npm, latest: `1.0.0\u001b[31m${"9".repeat(200)}` }] }).updates;
  assert.ok(!u.latest.includes("\u001b") && u.latest.length <= 64);
  assert.equal(parse({ updates: Array(50).fill(npm) }).updates.length, 20);
});

test("an undo line with a control character or beyond the cap is not shown as a command", () => {
  for (const undoLine of ["sh a\nrm b", "x".repeat(5000), 7]) assert.equal(parse({ updates: [{ ...half, undoLine }] }).updates[0].undoLine, "");
});

test("radarKey changes with the updates and with updatesBlocked, and a record without the fields equals an empty one", () => {
  const base = radarKey(rec([]));
  assert.notEqual(radarKey(rec([npm])), base);
  assert.notEqual(radarKey(rec([npm])), radarKey(rec([{ ...npm, latest: "0.4.0" }])));
  assert.notEqual(radarKey(rec([npm])), radarKey(rec([npm], { updatesBlocked: true })));
  assert.equal(radarKey({ ok: true }), base);
});

test("updateGroups: a button only for a local waiting update of an unblocked machine; a title once a remote machine reports", () => {
  const only = updateGroups(new Map([["local", rec([npm])], ["box1", rec([])]]));
  assert.deepEqual(only, [{ key: "local", title: "", entries: [{ ...npm, handOver: true }] }]);
  const both = updateGroups(new Map([["local", rec([npm])], ["box1", rec([git])]]));
  assert.deepEqual(both.map((g) => [g.title, g.entries[0].handOver]), [["This computer", true], ["box1", false]]);
  assert.equal(updateGroups(new Map([["local", rec([npm], { updatesBlocked: true })]]))[0].entries[0].handOver, false);
  assert.equal(updateGroups(new Map([["local", rec([half])]]))[0].entries[0].handOver, false);
  assert.deepEqual(updateGroups(new Map([["local", { ok: true }], ["box1", { ok: false, updates: [npm] }]])), []);
});

test("updateText names the version, or the branch of a git package without one", () => {
  assert.equal(updateText(npm), "pi-foreman 0.3.0 (installed 0.2.0)");
  assert.equal(updateText(git), "@acme/tools: new commits on main (installed 1.0.0)");
});

const start = (slug = "pi-foreman-0a1b2c", over = {}) => ({ cwd: `/a b/pi-foreman/updates/${slug}-20270102T030405Z`, argv: ["/n/node", "/p/cli.js", "Read brief.md; go"], env: { PATH: "/x:/y", PI_CODING_AGENT_DIR: "/a b" }, ...over });

test("handOverRun gives the hc run argv, every value its own argument", () => {
  assert.deepEqual(handOverRun(JSON.stringify(start())), ["run", "--json", "--bg", "--no-notify", "--keep", "--no-parent", "--cwd", start().cwd, "--name", "update-pi-foreman-0a1b2c",
    "--", "env", "-u", "HERDR_ENV", "-u", "HERDR_PANE_ID", "PATH=/x:/y", "PI_CODING_AGENT_DIR=/a b", "/n/node", "/p/cli.js", "Read brief.md; go"]);
});

test("handOverRun: the terminal name fits hc's rule for a long and a scoped package", () => {
  for (const slug of [`${"long-name-".repeat(9)}x-0a1b2c`, "-acme-tools-0a1b2c"]) {
    const args = handOverRun(JSON.stringify(start(slug)));
    assert.match(args[args.indexOf("--name") + 1], /^[a-z0-9_-]{1,32}$/);
  }
});

test("handOverRun gives null for anything but a complete start", () => {
  for (const bad of ["", "[]", "null", '{"error":"x"}', JSON.stringify(start("x", { cwd: "/tmp" })), JSON.stringify(start(undefined, { argv: ["/n/node"] })),
    JSON.stringify(start(undefined, { argv: ["/n/node", 3] })), JSON.stringify(start(undefined, { env: { PATH: "/x" } }))]) assert.equal(handOverRun(bad), null, bad);
});

test("handOverRefusal prefers foreman's own reason, else the exit code and first error line", () => {
  assert.equal(handOverRefusal({ code: 1, stdout: '{"error":"an update\\u001b[31m is running"}' }).includes("\u001b"), false);
  assert.match(handOverRefusal({ code: 1, stdout: '{"error":"an update is running"}' }), /^an update is running$/);
  assert.equal(handOverRefusal({ code: 2, stdout: "", stderr: "usage: foreman\n" }), "exit 2: usage: foreman");
  assert.equal(handOverRefusal({ code: 0, stdout: "?" }), "foreman gave no usable answer");
});
