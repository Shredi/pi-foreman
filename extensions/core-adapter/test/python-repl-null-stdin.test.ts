// Measured on Windows: fixtures/python-repl-windows.json; no control run without the variable, as a later Python may fix the loop.
// Pi starts shell commands with a null stdin; with PYTHON_BASIC_REPL set, a bare `python` there must end at once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { resolvePython } from "../python.ts";
import { defaultSpawner } from "../spawn.ts";

const py = await resolvePython({ envPath: process.env.PI_FOREMAN_PYTHON, platform: process.platform, spawner: defaultSpawner });
const SKIP = !py.ok ? "no Python >= 3.13" : false;

test("python without arguments and a null stdin exits 0 with little output under PYTHON_BASIC_REPL=1", { skip: SKIP }, async () => {
  const child = spawn(py.ok ? py.info.executable : "python", [], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env, PYTHON_BASIC_REPL: "1" },
  });
  const limit = 10 * 1024;
  let bytes = 0;
  const count = (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes >= limit) child.kill("SIGKILL");
  };
  child.stdout.on("data", count);
  child.stderr.on("data", count);
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  try {
    const end = await new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code, signal) => resolve({ code, signal }));
    });
    assert.ok(bytes < limit, `printed ${bytes} bytes or more`);
    assert.deepEqual(end, { code: 0, signal: null });
  } finally {
    clearTimeout(timer);
  }
});
