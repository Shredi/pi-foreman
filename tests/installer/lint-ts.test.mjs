// scripts/lint_ts.mjs: run stub tools as real processes and check the exit code and the message of each way they end.
import { test } from "node:test";
import "./_sandbox-home.mjs";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../../scripts/lint_ts.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const message = "the lint tool cannot run on this CPU; CI checks it";
const win = process.platform === "win32";

/** Runs `source` as the lint tool; `null` runs a tool file that does not exist. */
function lint(t, source, args = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-lint-ts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tool = path.join(dir, "tool.cjs");
  if (source !== null) fs.writeFileSync(tool, source);
  const errors = t.mock.method(console, "error", () => {}).mock;
  const code = run(args, tool);
  return { code, err: errors.calls.map((c) => c.arguments.join(" ")).join("\n") };
}

test("a tool that exits 132 gives 132 and the CPU message", (t) => {
  assert.deepEqual(lint(t, "process.exit(132)"), { code: 132, err: message });
});

test("a tool that exits 1 stays a failure without the CPU message", (t) => {
  assert.deepEqual(lint(t, "process.exit(1)"), { code: 1, err: "" });
});

test("a tool that exits 0 passes, with the arguments passed through and the repo root as cwd", (t) => {
  const source = `const ok = process.argv.slice(2).join(" ") === "--a b" && require("node:fs").realpathSync(process.cwd()) === ${JSON.stringify(fs.realpathSync(root))};
process.exit(ok ? 0 : 5);`;
  assert.deepEqual(lint(t, source, ["--a", "b"]), { code: 0, err: "" });
});

test("a missing tool file says to run npm ci and exits 1", (t) => {
  const { code, err } = lint(t, null);
  assert.equal(code, 1);
  assert.match(err, /run `npm ci`/);
});

test("a tool killed by SIGILL gives 132 and the CPU message", { skip: win && "POSIX signals" }, (t) => {
  assert.deepEqual(lint(t, 'process.kill(process.pid, "SIGILL"); setInterval(() => {}, 1000)'), { code: 132, err: message });
});

test("a tool killed by another signal gives 128 + its number without the CPU message", { skip: win && "POSIX signals" }, (t) => {
  assert.deepEqual(lint(t, 'process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000)'), { code: 128 + os.constants.signals.SIGTERM, err: "" });
});

test("Windows: a process that exits with 0xC000001D (illegal instruction) gives 132 and the CPU message", { skip: !win && "only Windows has this exit code" }, (t) => {
  assert.deepEqual(lint(t, "process.exit(0xC000001D)"), { code: 132, err: message });
});
