// `maxOutput` of the process starter: a set cap is an error, never a cut text. Unset keeps the silent 1 MiB cap (step12-child-output.test.ts pins it for stdout).
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { defaultSpawner, type SpawnOptions, type SpawnResult } from "../spawn.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const MIB = 2 ** 20;
const STREAMS = ["stdout", "stderr"] as const;
type Stream = (typeof STREAMS)[number];
const child = (script: string, options: Partial<SpawnOptions> = {}): Promise<SpawnResult> => defaultSpawner(process.execPath, ["-e", script], { timeoutMs: 20_000, ...options });
const write = (stream: Stream, text: string, units: number): string => `process.${stream}.write(${JSON.stringify(text)}.repeat(${units}));`;
const codeOf = (r: SpawnResult): string | undefined => (r.error as NodeJS.ErrnoException | undefined)?.code;
const capped = (r: SpawnResult): void => {
  assert.equal(codeOf(r), "output_cap");
  assert.deepEqual({ code: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut }, { code: null, stdout: "", stderr: "", timedOut: false });
};

for (const stream of STREAMS) {
  test(`${stream}: without maxOutput the text is cut near 1 MiB, exit 0 and no error`, async () => {
    const r = await child(write(stream, "x", 3 * MIB));
    assert.equal(r.code, 0);
    assert.equal(r.error, undefined);
    // The last chunk is kept whole and its size depends on the runtime (above 64 KiB under Bun), so only a cut below the 3 MiB written is certain.
    assert.ok(r[stream].length >= MIB && r[stream].length < 3 * MIB, String(r[stream].length));
  });

  test(`${stream}: below maxOutput everything arrives, also above 1 MiB`, async () => {
    const r = await child(write(stream, "x", 3 * MIB), { maxOutput: 4 * MIB });
    assert.equal(r.code, 0);
    assert.equal(r.error, undefined);
    assert.equal(r[stream].length, 3 * MIB);
  });

  // Three bytes per unit: the cap counts UTF-16 units, and a chunk border can split a character.
  test(`${stream}: exactly maxOutput arrives whole, one more is output_cap without any text`, async () => {
    const r = await child(write(stream, "日", 100_000), { maxOutput: 100_000 });
    assert.equal(r.code, 0);
    assert.equal(r.error, undefined);
    assert.equal(r[stream], "日".repeat(100_000));
    capped(await child(write(stream, "日", 100_001), { maxOutput: 100_000 }));
  });
}

test("an unfinished character at the end counts too", async () => {
  const script = "process.stdout.write(Buffer.from([0x61, 0xe1, 0x80]));";
  capped(await child(script, { maxOutput: 1 }));
  const r = await child(script, { maxOutput: 2 });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.rawStdout, Buffer.from([0x61, 0xe1, 0x80]));
});

for (const [label, ignore] of [["", ""], [" that ignores SIGTERM", "process.on('SIGTERM', () => {});"]] as const) {
  test(`over the cap an endless child${label} is gone when the call returns`, async () => {
    const cwd = mkTestTmp("pf-output-cap-");
    try {
      const script = `${ignore}require("node:fs").writeFileSync("pid", String(process.pid)); setInterval(() => process.stdout.write("x".repeat(1000)), 1);`;
      capped(await child(script, { cwd, maxOutput: 50_000 }));
      const pid = Number(fs.readFileSync(path.join(cwd, "pid"), "utf8"));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    } finally {
      rmTestTmp(cwd);
    }
  });
}

test("a maxOutput above V8's string limit, or no number, is refused before the child starts", async () => {
  const cwd = mkTestTmp("pf-output-cap-");
  try {
    for (const maxOutput of [536_870_889, Infinity, NaN]) {
      const r = await child(`require("node:fs").writeFileSync("started", "")`, { cwd, maxOutput });
      assert.equal(codeOf(r), "ERR_OUT_OF_RANGE", String(maxOutput));
      assert.equal(r.code, null);
    }
    assert.equal(fs.existsSync(path.join(cwd, "started")), false);
    assert.equal((await child("", { cwd, maxOutput: 536_870_888 })).code, 0);
  } finally {
    rmTestTmp(cwd);
  }
});

for (const options of [{ maxOutput: -1 }, { maxOutput: -0.5 }, { maxOutput: -Infinity }, { maxOutput: 1.5 }, { maxOutput: -1, discardOutput: true }]) {
  test(`maxOutput ${options.maxOutput}${options.discardOutput ? " with discardOutput" : ""} is refused before the child starts`, async () => {
    const cwd = mkTestTmp("pf-output-cap-");
    try {
      const r = await child(`require("node:fs").writeFileSync("started", "")`, { cwd, ...options });
      assert.equal(fs.existsSync(path.join(cwd, "started")), false, "the child ran");
      assert.equal(codeOf(r), "ERR_OUT_OF_RANGE");
      assert.equal(r.error?.message, "maxOutput must be a whole number from 0 to 536870888");
      assert.equal(r.code, null);
    } finally {
      rmTestTmp(cwd);
    }
  });
}

test("maxOutput 0 allows an empty output, one character is output_cap", async () => {
  // Not an empty script: `bun -e ""` prints its usage text.
  const r = await child(";", { maxOutput: 0 });
  assert.equal(r.code, 0);
  assert.equal(r.error, undefined);
  capped(await child(write("stdout", "x", 1), { maxOutput: 0 }));
});
