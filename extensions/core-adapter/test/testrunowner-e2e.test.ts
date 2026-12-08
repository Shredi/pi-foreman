// stopOwnedRuns against the real wrapper (scripts/foreman_test_run.mjs): a real queued detached run of an owner is found and stopped through
// the exact argv the adapter sends (`--generic --stop-owner <tag> --since <ms> --json`), so a usage error in that argv fails here.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stopOwnedRuns } from "../testrunowner.ts";
import { wrapperScript } from "../testruntool.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const script = wrapperScript(root);

/** The wrapper's env in an isolated lock dir: no outer-run marker, no CI/lock switch, no reuse. */
function wrapperEnv(lockDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, FOREMAN_TEST_LOCK_DIR: lockDir, FOREMAN_TEST_REUSE: "0", ...extra };
  for (const k of ["CI", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_OUTER_RUN", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_TIMEOUT", "FOREMAN_OUT"]) delete e[k];
  return e;
}

const out = (child: ReturnType<typeof spawn>): Promise<{ code: number | null; out: string }> =>
  new Promise((resolve) => {
    let text = "";
    child.stdout?.on("data", (d: Buffer) => (text += d));
    child.on("close", (code) => resolve({ code, out: text }));
  });

async function until<T>(f: () => T | undefined | false, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    assert.ok(Date.now() < end, "condition not reached in time");
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("stopOwnedRuns stops a real queued detached run of its owner and returns its id; another owner's run stays", async (t) => {
  const dir = mkTestTmp("pf-owner-e2e-");
  const cwd = mkTestTmp("pf-owner-e2e-cwd-");
  t.after(() => {
    rmTestTmp(dir);
    rmTestTmp(cwd);
  });
  const runsDir = path.join(dir, "test-runs");
  const record = (id: string): { owner?: string; state?: string } | undefined => {
    try {
      return JSON.parse(fs.readFileSync(path.join(runsDir, `${id}.json`), "utf8"));
    } catch {
      return undefined;
    }
  };
  // a holder of the lock, then two detached runs (two owners) queued behind it
  const holder = spawn(process.execPath, [script, "--exec", "--", process.execPath, "-e", "setTimeout(() => {}, 6000)"], { cwd, env: wrapperEnv(dir), stdio: ["ignore", "pipe", "pipe"] });
  const holderDone = out(holder);
  await until(() => fs.existsSync(path.join(dir, "test-lock")));
  const detach = async (owner: string, tag: string): Promise<string> => {
    const r = await out(spawn(process.execPath, [script, "--detach", "--exec", "--", process.execPath, "-e", `0; // ${tag}`], { cwd, env: wrapperEnv(dir, { FOREMAN_TEST_OWNER: owner }), stdio: ["ignore", "pipe", "pipe"] }));
    assert.equal(r.code, 0, r.out);
    return /run ([a-z0-9-]+) detached/.exec(r.out)![1]!;
  };
  const mine = await detach("launch:E2E-A", "a");
  const other = await detach("launch:E2E-B", "b");
  await until(() => record(mine)?.state === "waiting" && record(other)?.state === "waiting");
  assert.equal(record(mine)?.owner, "launch:E2E-A");

  const r = await stopOwnedRuns("launch:E2E-A", { script, cwd, env: wrapperEnv(dir), since: Date.now() - 60_000 });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.stopped, [mine]);
  assert.deepEqual([r.still, r.before], [[], []]);
  assert.ok(record(other), "the other owner's run is still queued");

  // a second call finds the run in `before` (its done file carries owner and stopped)
  await until(() => fs.existsSync(path.join(dir, "test-history", `${mine}.done.json`)));
  const second = await stopOwnedRuns("launch:E2E-A", { script, cwd, env: wrapperEnv(dir), since: Date.now() - 60_000 });
  assert.deepEqual([second.stopped, second.before], [[], [mine]]);

  const cleanup = await stopOwnedRuns("launch:E2E-B", { script, cwd, env: wrapperEnv(dir) });
  assert.deepEqual(cleanup.stopped, [other]);
  await holderDone;
});
