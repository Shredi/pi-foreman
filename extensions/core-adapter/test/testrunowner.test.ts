// testrunowner.ts (ledger test-run-stop): the owner tag rule, the stop call's JSON answer and the detached stop.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTestTmp } from "./_tmpbase.ts";
import { OWNER_ENV, RunStartTimes, ownerTagFor, parseStopLine, setOwnerEnv, stopOwnedRuns, stopOwnedRunsDetached } from "../testrunowner.ts";

const made: string[] = [];
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const tmp = (): string => {
  const d = mkTestTmp("pf-owner-");
  made.push(d);
  return d;
};

const fixed = () => "abc123";

test("tag: a child with a launch id gets launch:<id>, also over a stale value", () => {
  assert.equal(ownerTagFor({ pid: 5, child: true, launchId: "L1" }), "launch:L1");
  assert.equal(ownerTagFor({ existing: "session:9:x", pid: 5, child: true, launchId: "L1" }), "launch:L1");
});

test("tag: a child without a readable binding keeps its launch tag; without one it gets its own session tag", () => {
  assert.equal(ownerTagFor({ existing: "launch:L1", pid: 5, child: true }), "launch:L1");
  assert.equal(ownerTagFor({ existing: "launch:L1", pid: 5, child: false, random: fixed }), "session:5:abc123");
  assert.equal(ownerTagFor({ pid: 5, child: true, random: fixed }), "session:5:abc123");
});

test("tag: a main session keeps a same-pid value and replaces another pid's value", () => {
  assert.equal(ownerTagFor({ existing: "session:5:keep", pid: 5, child: false, random: fixed }), "session:5:keep");
  assert.equal(ownerTagFor({ existing: "session:50:other", pid: 5, child: false, random: fixed }), "session:5:abc123");
  assert.equal(ownerTagFor({ existing: "session:6:other", pid: 5, child: false, random: fixed }), "session:5:abc123");
  assert.equal(ownerTagFor({ pid: 5, child: false, random: fixed }), "session:5:abc123");
});

test("setOwnerEnv writes the tag and a second call keeps it", () => {
  const env: NodeJS.ProcessEnv = {};
  const a = setOwnerEnv(env, { pid: 7, child: false });
  assert.match(a, /^session:7:[0-9a-f]+$/);
  assert.equal(env[OWNER_ENV], a);
  assert.equal(setOwnerEnv(env, { pid: 7, child: false }), a);
});

test("parseStopLine reads the last JSON line and refuses garbage and wrong shapes", () => {
  assert.deepEqual(parseStopLine('noise\n{"stopped":["a"],"still":[],"before":["b"]}\n'), { stopped: ["a"], still: [], before: ["b"] });
  assert.deepEqual(parseStopLine('{"stopped":[],"still":["c"]}'), { stopped: [], still: ["c"], before: [] });
  assert.equal(parseStopLine("not json"), undefined);
  assert.equal(parseStopLine(""), undefined);
  assert.equal(parseStopLine('{"stopped":"a","still":[]}'), undefined);
  assert.equal(parseStopLine('{"stopped":[1],"still":[]}'), undefined);
});

/** A fake wrapper script: `args` is its argv after the script, `fs` is node:fs. */
function fakeScript(dir: string, body: string): string {
  const f = path.join(dir, "fake-wrapper.mjs");
  fs.writeFileSync(f, `import * as fs from "node:fs";\nconst args = process.argv.slice(2);\n${body}\n`);
  return f;
}

test("stopOwnedRuns returns the wrapper's JSON answer; exit 1 with a valid line is a result, not an error", async () => {
  const dir = tmp();
  const script = fakeScript(dir, `console.log(JSON.stringify({ stopped: ["r1"], still: ["r2"], before: [] })); process.exit(1);`);
  const r = await stopOwnedRuns("launch:A", { script, cwd: dir, since: 1234.9 });
  assert.deepEqual(r, { stopped: ["r1"], still: ["r2"], before: [] });
});

test("stopOwnedRuns sends --generic --stop-owner <tag> --since <ms> --json", async () => {
  const dir = tmp();
  const out = path.join(dir, "args.json");
  const script = fakeScript(dir, `fs.writeFileSync(process.env.ARGS_OUT, JSON.stringify(args)); console.log('{"stopped":[],"still":[],"before":[]}');`);
  await stopOwnedRuns("launch:A", { script, cwd: dir, since: 1234, env: { ...process.env, ARGS_OUT: out } });
  assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), ["--generic", "--stop-owner", "launch:A", "--since", "1234", "--json"]);
});

test("stopOwnedRuns: garbage output, a usage error and a missing script are errors with empty lists, never a throw", async () => {
  const dir = tmp();
  const garbage = await stopOwnedRuns("t", { script: fakeScript(dir, `console.log("hello");`), cwd: dir });
  assert.deepEqual([garbage.stopped, garbage.still, garbage.before], [[], [], []]);
  assert.match(garbage.error ?? "", /without an answer/);
  const usage = await stopOwnedRuns("t", { script: fakeScript(dir, `console.error("usage: x"); process.exit(2);`), cwd: dir });
  assert.match(usage.error ?? "", /exited 2 without an answer: usage: x/);
  const missing = await stopOwnedRuns("t", { script: path.join(dir, "nope.mjs"), cwd: dir });
  assert.ok(missing.error);
  assert.deepEqual(missing.stopped, []);
  const badCwd = await stopOwnedRuns("t", { script: fakeScript(dir, `console.log("{}")`), cwd: path.join(dir, "no-such-dir") });
  assert.ok(badCwd.error);
});

test("stopOwnedRuns ends with an error at the time limit", async () => {
  const dir = tmp();
  const t0 = Date.now();
  const r = await stopOwnedRuns("t", { script: fakeScript(dir, `setInterval(() => {}, 1000);`), cwd: dir, timeoutMs: 300 });
  assert.match(r.error ?? "", /did not answer/);
  assert.ok(Date.now() - t0 < 5000);
});

test("stopOwnedRunsDetached returns at once and the call goes on in the background", async () => {
  const dir = tmp();
  const marker = path.join(dir, "ran");
  const script = fakeScript(dir, `setTimeout(() => fs.writeFileSync(process.env.MARKER, args.join(" ")), 700);`);
  const t0 = Date.now();
  stopOwnedRunsDetached("launch:Z", { script, cwd: dir, env: { ...process.env, MARKER: marker } });
  assert.ok(Date.now() - t0 < 500, "returned without waiting");
  assert.ok(!fs.existsSync(marker));
  const end = Date.now() + 10_000;
  while (!fs.existsSync(marker) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  assert.equal(fs.readFileSync(marker, "utf8"), "--generic --stop-owner launch:Z --json");
});

test("RunStartTimes keeps a time per run and drops the oldest over its cap", () => {
  const t = new RunStartTimes(2);
  t.set("a", 1);
  t.set("b", 2);
  t.set("c", 3);
  assert.equal(t.get("a"), undefined);
  assert.deepEqual([t.get("b"), t.get("c")], [2, 3]);
});
