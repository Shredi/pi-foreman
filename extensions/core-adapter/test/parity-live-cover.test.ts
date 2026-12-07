// runLive under the cover key (PI_FOREMAN_PARITY_COVER): script cases run through the hook's cover mode, -c cases are noted, no key changes nothing.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { PARITY_HOOK, liveArgv, needPython, runLive, type LiveCase, type PortMain } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const main: PortMain = async (argv) => ({ exit: 0, stdout: `args ${argv.join(" ")}\n`, stderr: "" });
const FLAGS = ["-X", "utf8", "-E", "-s"];
const KEY = "PI_FOREMAN_PARITY_COVER";

/** Runs `fn` with the cover key set to `value` (undefined: removed), then puts the outside value back. */
async function withKey<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const outside = process.env[KEY];
  if (value === undefined) delete process.env[KEY];
  else process.env[KEY] = value;
  try {
    return await fn();
  } finally {
    if (outside === undefined) delete process.env[KEY];
    else process.env[KEY] = outside;
  }
}

test("liveArgv without the key is byte-identical to the old argv", () => {
  const code: LiveCase = { python: { code: "print(1)" }, main };
  const script: LiveCase = { python: { script: "s.py" }, main };
  assert.deepEqual(liveArgv(FLAGS, code, ["a", "b"], ""), [...FLAGS, "-c", "print(1)", "a", "b"]);
  assert.deepEqual(liveArgv(FLAGS, script, ["a"], ""), [...FLAGS, "s.py", "a"]);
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
  t.after(() => rmTestTmp(dir));
  const key = path.join(dir, "cover");
  // No newline in the Python output: text-mode print() writes \r\n on Windows, so the fake port must match bytes, not lines.
  const mainOut: PortMain = async () => ({ exit: 0, stdout: "hi", stderr: "" });
  await withKey(key, async () => {
    const [rs] = await runLive(py, { python: { script: "s.py" }, files: { "s.py": "import sys; sys.stdout.write('hi')\n" }, main: mainOut });
    assert.equal(rs!.comparison.equal, true, JSON.stringify(rs!.comparison.diffs));
    assert.ok(fs.readdirSync(key).some((n) => /^\d+-\d+\.json$/.test(n)), "the hook wrote a cover file");
    const [rc] = await runLive(py, { python: { code: "import sys; sys.stdout.write('hi')" }, main: mainOut });
    assert.equal(rc!.comparison.equal, true);
    assert.equal(fs.readFileSync(path.join(key, "not-followed-live.jsonl"), "utf8").trim().split("\n").length, 1);
  });
});

test("runLive without the key creates no cover dir", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = mkTestTmp("pf-livecover-none-");
  t.after(() => rmTestTmp(dir));
  const wouldBe = path.join(dir, "cover");
  await withKey(undefined, async () => {
    const [r] = await runLive(py, { python: { code: "import sys; sys.stdout.write('hi')" }, main: async () => ({ exit: 0, stdout: "hi", stderr: "" }) });
    assert.equal(r!.comparison.equal, true);
  });
  assert.equal(fs.existsSync(wouldBe), false, "no cover dir is made");
  assert.deepEqual(fs.readdirSync(dir), [], "nothing is written where a key would point");
});
