// One process of the forced-concurrency test (ledger-guards.test.ts): waits for the shared start instant, then runs one TaskCreate through the spawn gate.
// argv: <sandbox dir> <start epoch ms>. Prints the gate's stdout; exit 0. Not a test (the glob matches only *.test.ts).
import { createFileRoot } from "../paritykit.ts";
import { runSpawnGuard } from "../ledger-guard-spawn.ts";

const [dir, start] = process.argv.slice(2) as [string, string];
const until = Number(start);
while (Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
const out = runSpawnGuard(
  { fs: createFileRoot(dir, { cwd: dir }), env: { TMPDIR: dir, LEDGER_GUARD_TASKS: "3", FABLE_ORCH_METRICS: "0" }, cwd: dir, now: () => Date.now() },
  JSON.stringify({ tool_name: "TaskCreate", session_id: "race" }),
);
process.stdout.write(out.stdout);
