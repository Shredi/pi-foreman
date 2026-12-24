import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const wrapper = fileURLToPath(new URL("../../../scripts/foreman_test_run.mjs", import.meta.url));

function fixture(t: { after(f: () => void | Promise<void>): void }) {
  const dir = mkTestTmp("pf-stop-own-");
  const ids: string[] = [];
  const call = (args: string[], owner?: string, lock = true, mode = "--generic"): Promise<{ code: number | string; out: string; err: string }> => {
    const env: NodeJS.ProcessEnv = { ...process.env, FOREMAN_OUT: dir, FOREMAN_TEST_LOCK_DIR: dir, FOREMAN_TEST_REUSE: "0" };
    for (const k of ["CI", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_OUTER_RUN", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_TIMEOUT", "FOREMAN_TEST_OWNER"]) delete env[k];
    if (!lock) env.FOREMAN_TEST_LOCK = "0";
    if (owner !== undefined) env.FOREMAN_TEST_OWNER = owner;
    return new Promise((resolve) => {
      execFile(process.execPath, [wrapper, mode, ...args], { cwd: dir, env, windowsHide: true }, (error, out, err) => resolve({ code: error?.code ?? 0, out, err }));
    });
  };
  const read = <T>(...parts: string[]): T | undefined => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, ...parts), "utf8")) as T; } catch { return undefined; }
  };
  const record = (id: string) => read<{ state: string; owner?: string }>("test-runs", `${id}.json`);
  const done = (id: string) => read<{ exit: number }>("test-history", `${id}.done.json`);
  async function waitForState(id: string, state: string): Promise<void> {
    const end = Date.now() + 15_000;
    while (record(id)?.state !== state) {
      assert.ok(Date.now() < end, `${id} did not reach ${state}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  async function start(owner: string | undefined, lock: boolean, state: string) {
    // Finite fallback so a failed assertion cannot leave a permanent detached worker.
    const r = await call(["--detach", "--", process.execPath, "-e", "setTimeout(() => {}, 60000)"], owner, lock);
    assert.equal(r.code, 0, r.out + r.err);
    const id = /run (\S+) detached/.exec(r.out)?.[1];
    assert.ok(id, r.out);
    ids.push(id);
    await waitForState(id, state);
    return { id, start: r.out };
  }
  t.after(async () => {
    for (const id of ids) if (record(id)) await call(["--stop", id]);
    rmTestTmp(dir);
  });
  return { call, record, done, start };
}

for (const mode of ["--generic", "--exec"]) {
  const generic = mode === "--generic";
  test(`${mode} foreground start ${generic ? "names" : "does not name"} stop-own`, async (t) => {
    const f = fixture(t);
    const r = await f.call(["--", process.execPath, "-e", "process.stdout.write(process.version)"], "launch:own", false, mode);
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.out.trim(), process.version);
    const line = r.err.split("\n")[0];
    if (generic) {
      assert.match(line, /^foreman_test_run: run (\S+) \(pid \d+, cwd .+\); stop it with: foreman test-run --stop \1 .*foreman test-run --stop-own/);
    } else {
      assert.match(line, /^foreman_test_run: run (\S+) \(pid \d+, cwd .+\); stop it with: node scripts\/foreman_test_run\.mjs --stop \1 \(agents: the test_run tool, action stop\)$/);
    }
  });
}

test("stop-own uses only the environment tag and stops its running and queued records", async (t) => {
  const f = fixture(t);
  const tag = "launch:own";
  const other = (await f.start("launch:other", true, "running")).id;
  const unowned = (await f.start(undefined, false, "running")).id;
  const prefix = (await f.start(`${tag}-extra`, false, "running")).id;
  const own = await f.start(tag, false, "running");
  const queued = (await f.start(tag, true, "waiting")).id;
  for (const [args, owner] of [[[], undefined], [[], ""], [["launch:other"], tag], [["--help"], tag]] as const) {
    const r = await f.call(["--stop-own", ...args], owner);
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.err, /usage:.*--stop-own/);
    for (const id of [other, unowned, prefix, own.id, queued]) assert.ok(f.record(id), id);
  }
  const r = await f.call(["--stop-own"], tag);
  assert.equal(r.code, 0, r.out + r.err);
  for (const id of [own.id, queued]) {
    assert.ok(r.out.includes(`run ${id} stopped`), r.out);
    assert.equal(f.done(id)?.exit, 130, id);
  }
  for (const id of [other, unowned, prefix]) assert.equal(f.record(id)?.state, "running", id);
  assert.match(own.start, /foreman test-run --stop-own/);
});

test("stop-own succeeds with no runs and applies the record's owner length cut", async (t) => {
  const f = fixture(t);
  const tag = `launch:${"x".repeat(200)}`;
  const none = await f.call(["--stop-own"], tag);
  assert.equal(none.code, 0, none.out + none.err);
  assert.match(none.out, /no runs/);
  const own = (await f.start(tag, false, "running")).id;
  assert.equal(f.record(own)?.owner, tag.slice(0, 200));
  const stopped = await f.call(["--stop-own"], tag);
  assert.equal(stopped.code, 0, stopped.out + stopped.err);
  assert.equal(f.done(own)?.exit, 130);
});
