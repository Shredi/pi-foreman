// runLive under the cover key (PI_FOREMAN_PARITY_COVER): script cases run through the hook's cover mode, -c cases are noted, no key changes nothing.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { PARITY_HOOK, liveArgv, needPython, runLive, type LiveCase, type PortMain } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const main: PortMain = async (argv) => ({ exit: 0, stdout: `args ${argv.join(" ")}\n`, stderr: "" });
const FLAGS = ["-X", "utf8", "-E", "-s"];

test("liveArgv without the key is byte-identical to the old argv", () => {
  const code: LiveCase = { python: { code: "print(1)" }, main };
  const script: LiveCase = { python: { script: "s.py" }, main };
  assert.deepEqual(liveArgv(FLAGS, code, ["a", "b"], undefined), [...FLAGS, "-c", "print(1)", "a", "b"]);
  assert.deepEqual(liveArgv(FLAGS, script, ["a"], undefined), [...FLAGS, "s.py", "a"]);
  assert.deepEqual(liveArgv([], script, [], ""), ["s.py"]);
});

test("liveArgv with the key sends a script case through the hook and notes a -c case", (t) => {
  const dir = mkTestTmp("pf-livecover-");
  t.after(() => rmTestTmp(dir));
  const key = path.join(dir, "cover");
  const script: LiveCase = { python: { script: "s.py" }, main };
  assert.deepEqual(liveArgv(FLAGS, script, ["a"], key), [...FLAGS, PARITY_HOOK, "cover", "--out", key, "--", "s.py", "a"]);
  assert.equal(fs.existsSync(key), false, "a script case notes nothing");
  const code: LiveCase = { python: { code: "print(1)" }, main };
  assert.deepEqual(liveArgv(FLAGS, code, ["a"], key), [...FLAGS, "-c", "print(1)", "a"]);
  assert.deepEqual(fs.readFileSync(path.join(key, "not-followed-live.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)), [{ kind: "live-c", case: "print(1)" }]);
});

test("runLive with the key: a script case runs through the hook and a -c case is noted", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = mkTestTmp("pf-livecover-run-");
  t.after(() => { rmTestTmp(dir); delete process.env.PI_FOREMAN_PARITY_COVER; });
  const key = path.join(dir, "cover");
  process.env.PI_FOREMAN_PARITY_COVER = key;
  const mainOut: PortMain = async () => ({ exit: 0, stdout: "hi\n", stderr: "" });
  const [rs] = await runLive(py, { python: { script: "s.py" }, files: { "s.py": "print('hi')\n" }, main: mainOut });
  assert.equal(rs!.comparison.equal, true, JSON.stringify(rs!.comparison.diffs));
  assert.ok(fs.readdirSync(key).some((n) => /^\d+-\d+\.json$/.test(n)), "the hook wrote a cover file");
  const [rc] = await runLive(py, { python: { code: "print('hi')" }, main: mainOut });
  assert.equal(rc!.comparison.equal, true);
  assert.equal(fs.readFileSync(path.join(key, "not-followed-live.jsonl"), "utf8").trim().split("\n").length, 1);
});

test("runLive without the key creates no cover dir", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  assert.equal(process.env.PI_FOREMAN_PARITY_COVER, undefined);
  const [r] = await runLive(py, { python: { code: "print('hi')" }, main: async () => ({ exit: 0, stdout: "hi\n", stderr: "" }) });
  assert.equal(r!.comparison.equal, true);
});
