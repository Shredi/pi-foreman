import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runGuard } from "../runguard.ts";
import { parityDir } from "../parityflag.mjs";
import { defaultSpawner } from "../spawn.ts";

const PKG = path.resolve(import.meta.dirname, "..", "..", "..");
const PY = process.env.PI_FOREMAN_PYTHON || "python3";
const RUNS = 15;
const made: string[] = [];
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (prefix: string): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
};
// Owner ruling: one hook file, no cache, so 30 ms median on Linux and macOS; Windows only logs the number.
const LIMIT_MS = 30;

async function median(agentDir: string, env: Record<string, string>): Promise<number> {
  const ms: number[] = [];
  const payload = { tool_name: "Read", tool_input: { file_path: "x" } };
  for (let i = 0; i < RUNS + 2; i++) {
    const t0 = performance.now();
    const r = await runGuard({ python: PY, coreDir: path.join(PKG, "core"), guard: "ledger_guard_write", payload, env, cwd: os.tmpdir(), spawner: defaultSpawner, agentDir });
    assert.equal(r.status, "ran");
    if (i >= 2) ms.push(performance.now() - t0);
  }
  return ms.sort((a, b) => a - b)[Math.floor(ms.length / 2)]!;
}

const baseEnv = (agent: string): Record<string, string> => ({ ...(Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === "string" && !e[0].startsWith("PYTHON"))) as Record<string, string>), PI_FOREMAN_TEST_AGENT_DIR: agent });

test("recording adds at most 30 ms (median) to a guard call and writes a record", async () => {
  const off = tmp("parity-ovh-off-");
  const on = tmp("parity-ovh-on-");
  fs.mkdirSync(parityDir(on), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(parityDir(on), "record.on"), "until=2999-01-01\n");
  const plain = await median(off, baseEnv(off));
  const hooked = await median(on, baseEnv(on));
  const records = fs.existsSync(path.join(parityDir(on), "corpus")) ? (fs.readdirSync(path.join(parityDir(on), "corpus"), { recursive: true }) as string[]).filter((f) => String(f).endsWith(".json")) : [];
  assert.ok(records.length > 0, "a record was written");
  assert.equal(fs.existsSync(path.join(parityDir(on), "hook-errors.log")), false);
  console.log(`parity overhead: plain ${plain.toFixed(1)} ms, recorded ${hooked.toFixed(1)} ms, added ${(hooked - plain).toFixed(1)} ms`);
  if (process.platform !== "win32") assert.ok(hooked - plain <= LIMIT_MS, `added ${(hooked - plain).toFixed(1)} ms > ${LIMIT_MS} ms`);
});

test("a slow write past the 200 ms limit never slows the script's answer by more than the limit and logs once", async () => {
  const agent = tmp("parity-ovh-slow-");
  fs.mkdirSync(parityDir(agent), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(parityDir(agent), "record.on"), "until=2999-01-01\n");
  const env = { ...baseEnv(agent), PI_FOREMAN_PARITY_TEST_SLEEP_MS: "1000" };
  const t0 = performance.now();
  const r = await runGuard({ python: PY, coreDir: path.join(PKG, "core"), guard: "ledger_guard_write", payload: { tool_name: "Read", tool_input: { file_path: "x" } }, env, cwd: os.tmpdir(), spawner: defaultSpawner, agentDir: agent });
  assert.equal(r.status, "ran");
  const log = path.join(parityDir(agent), "hook-errors.log");
  assert.equal(fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length, 1);
  assert.ok(performance.now() - t0 < 900, "the injected 1000 ms sleep is cut at the limit");
});
