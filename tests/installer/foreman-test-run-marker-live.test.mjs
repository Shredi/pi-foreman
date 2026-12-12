// scripts/foreman_test_run.mjs: the child's test marker keeps being touched while the run itself executes (not only while it waits),
// so the harness's active-time clock can tell a live run from a dead one.
import { test, after } from "node:test";
import "./_sandbox-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "foreman_test_run.mjs");
const MADE = [];
after(() => {
  for (const d of MADE) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-mark-")));
  MADE.push(d);
  return d;
};

test("the marker mtime moves after acquired was written, and the exit handler closes it", async () => {
  const dir = tmp();
  const out = tmp();
  const e = { ...process.env, FOREMAN_TEST_LOCK_DIR: dir, FOREMAN_TEST_REUSE: "0", FOREMAN_OUT: out, PI_SUBAGENT_CHILD: "1", FOREMAN_TEST_MARKER_TOUCH_MS: "100" };
  for (const k of ["CI", "NODE_TEST_CONTEXT", "FOREMAN_TEST_LOCK", "FOREMAN_TEST_DETACH", "FOREMAN_TEST_OUTER_RUN", "FOREMAN_CALL_LIMIT_SECONDS"]) delete e[k];
  const child = spawn(process.execPath, [SCRIPT, "--exec", "--", process.execPath, "-e", "setTimeout(() => {}, 2000)"], { env: e, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const closed = new Promise((resolve) => child.on("close", resolve));
  const file = () => {
    const dd = path.join(out, "test-queue");
    const n = fs.existsSync(dd) ? fs.readdirSync(dd).filter((x) => x.endsWith(".json")) : [];
    return n.length === 1 ? path.join(dd, n[0]) : undefined;
  };
  const read = () => {
    try {
      const f = file();
      return f ? { m: JSON.parse(fs.readFileSync(f, "utf8")), mtime: fs.statSync(f).mtimeMs } : undefined;
    } catch {
      return undefined;
    }
  };
  const until = async (cond) => {
    const end = Date.now() + 8000;
    while (!cond()) {
      assert.ok(Date.now() < end, `condition not reached in time: ${err}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  await until(() => typeof read()?.m.acquired === "number");
  const first = read();
  assert.equal(first.m.ended, null);
  await until(() => (read()?.mtime ?? 0) > first.mtime && read()?.m.ended === null);
  assert.equal(await closed, 0, err);
  assert.equal(typeof read().m.ended, "number");
});
