// One process of the forced-concurrency test (ledger-guards.test.ts): waits for the shared start instant, then runs one TaskCreate through the spawn gate.
// argv: <sandbox dir> <start epoch ms>. Prints the gate's stdout; exit 0. Not a test (the glob matches only *.test.ts).
import { createFileRoot } from "../paritykit.ts";
import * as fs from "node:fs";
import { runSpawnGuard } from "../ledger-guard-spawn.ts";
import { setLockFsForTest } from "../ledgerlockfs.ts";

const [dir, start] = process.argv.slice(2) as [string, string];
const until = Number(start);
while (Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
// diagnosis: a create error of the lock is swallowed by the bump (it runs unlocked); report it on stdout as "LOCKERR <code>"
const lockErrors: string[] = [];
setLockFsForTest({
  openSync: ((p: fs.PathLike, flags: fs.OpenMode) => {
    try {
      return fs.openSync(p, flags);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") lockErrors.push(`LOCKERR ${(e as NodeJS.ErrnoException).code ?? "?"}\n`);
      throw e;
    }
  }) as typeof fs.openSync,
});
const out = runSpawnGuard(
  { fs: createFileRoot(dir, { cwd: dir }), env: { TMPDIR: dir, LEDGER_GUARD_TASKS: "3", FABLE_ORCH_METRICS: "0" }, cwd: dir, now: () => Date.now() },
  JSON.stringify({ tool_name: "TaskCreate", session_id: "race" }),
);
process.stdout.write(out.stdout + lockErrors.join(""));
