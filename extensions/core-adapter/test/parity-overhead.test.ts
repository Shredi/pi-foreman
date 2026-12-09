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
// Owner ruling (2026-12-08): one hook file, no own cache; Python's bytecode cache for the hook is allowed. The median added by recording is at most max(30 ms, 60 % of a plain call) on Linux and macOS (slow runners scale); Windows only logs the number.
export const overheadLimit = (plainMs: number): number => Math.max(30, 0.6 * plainMs);

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

// A consistent regression fails every batch; batches only absorb a transient general slowdown on shared CI runners.
const MAX_BATCHES = 3;

type Batch = { plain: number[]; hooked: number[] };
type Judged = { plainMed: number; hookedMed: number; added: number; limit: number };

// Judged on the median of the paired differences: each pair ran back to back, so the pair difference cancels slow phases.
export const judgeBatch = (b: Batch, limitFn: (plainMs: number) => number): Judged => {
  const plainMed = median(b.plain);
  const hookedMed = median(b.hooked);
  const added = median(b.hooked.map((h, i) => h - b.plain[i]!));
  return { plainMed, hookedMed, added, limit: limitFn(plainMed) };
};

// Index of the first batch whose paired-difference median is within its limit, or -1 when every batch is over.
export const firstPassingBatch = (batches: Batch[], limitFn: (plainMs: number) => number): number =>
  batches.findIndex((b) => {
    const j = judgeBatch(b, limitFn);
    return j.added <= j.limit;
  });

type Side = { agentDir: string; env: Record<string, string> };

async function timedRun({ agentDir, env }: Side): Promise<number> {
  const payload = { tool_name: "Read", tool_input: { file_path: "x" } };
  const t0 = performance.now();
  const r = await runGuard({ python: PY, coreDir: path.join(PKG, "core"), guard: "ledger_guard_write", payload, env, cwd: os.tmpdir(), spawner: defaultSpawner, agentDir });
  assert.equal(r.status, "ran");
  return performance.now() - t0;
}

// Plain and recorded calls alternate, so a load spike hits both sides alike; the order flips each round. The first two rounds warm both sides up and are dropped.
async function interleaved(off: Side, on: Side): Promise<{ plain: number[]; hooked: number[] }> {
  const plain: number[] = [];
  const hooked: number[] = [];
  for (let i = 0; i < RUNS + 2; i++) {
    let p: number;
    let h: number;
    if (i % 2 === 0) {
      p = await timedRun(off);
      h = await timedRun(on);
    } else {
      h = await timedRun(on);
      p = await timedRun(off);
    }
    if (i >= 2) {
      plain.push(p);
      hooked.push(h);
    }
  }
  return { plain, hooked };
}

const baseEnv = (agent: string): Record<string, string> => ({ ...(Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === "string" && !e[0].startsWith("PYTHON"))) as Record<string, string>), PI_FOREMAN_TEST_AGENT_DIR: agent });

test("recording adds at most max(30 ms, 60 % of a plain call) (median) to a guard call and writes a record", async () => {
  const off = tmp("parity-ovh-off-");
  const on = tmp("parity-ovh-on-");
  fs.mkdirSync(parityDir(on), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(parityDir(on), "record.on"), "until=2999-01-01\n");
  const batches: Batch[] = [];
  let pass = -1;
  for (let n = 1; n <= MAX_BATCHES && pass < 0; n++) {
    const b = await interleaved({ agentDir: off, env: baseEnv(off) }, { agentDir: on, env: { ...baseEnv(on), PI_FOREMAN_PARITY_TEST_TIME_MS: "600000" } });
    batches.push(b);
    const j = judgeBatch(b, overheadLimit);
    console.log(`parity overhead batch ${n}: plain ${j.plainMed.toFixed(1)} ms, recorded ${j.hookedMed.toFixed(1)} ms, added ${j.added.toFixed(1)} ms, limit ${j.limit.toFixed(1)} ms`);
    pass = firstPassingBatch(batches, overheadLimit);
  }
  const records = fs.existsSync(path.join(parityDir(on), "corpus")) ? (fs.readdirSync(path.join(parityDir(on), "corpus"), { recursive: true }) as string[]).filter((f) => String(f).endsWith(".json")) : [];
  assert.ok(records.length > 0, "a record was written");
  assert.equal(fs.existsSync(path.join(parityDir(on), "hook-errors.log")), false);
  if (process.platform !== "win32") {
    const detail = batches.map((b, i) => { const j = judgeBatch(b, overheadLimit); return `batch ${i + 1}: added ${j.added.toFixed(1)} ms > limit ${j.limit.toFixed(1)} ms`; }).join("; ");
    assert.ok(pass >= 0, `no batch of ${batches.length} within limit: ${detail}`);
  }
});

test("firstPassingBatch: all batches over the limit fail, one under passes", () => {
  const over = (): Batch => ({ plain: [10, 10, 10], hooked: [50, 50, 50] });
  const under = (): Batch => ({ plain: [10, 10, 10], hooked: [15, 15, 15] });
  const limit = (): number => 30;
  assert.equal(firstPassingBatch([over(), over(), over()], limit), -1);
  assert.equal(firstPassingBatch([over(), under(), over()], limit), 1);
  assert.equal(firstPassingBatch([under(), over()], limit), 0);
});

test("overhead limit is max(30 ms, 60 % of the plain median)", () => {
  assert.equal(overheadLimit(20), 30);
  assert.ok(Math.abs(overheadLimit(58.5) - 35.1) < 1e-9);
  assert.ok(35.5 > overheadLimit(58.5));
  assert.ok(35.0 <= overheadLimit(58.5));
  assert.ok(Math.abs(overheadLimit(100) - 60) < 1e-9);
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
