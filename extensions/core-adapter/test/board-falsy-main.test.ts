// A board main that returns a falsy non-NOT_PORTED value is a failed run in both launchers (Python never runs after a main), and an abort during the module load stops the main.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { boardRun, injectBoard } from "../board.ts";
import type { Spawner } from "../spawn.ts";

const PKG = path.resolve(import.meta.dirname, "..", "..", "..");
const POSIX = process.platform !== "win32";
const made: string[] = [];
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

const VALUES: Record<string, string> = { undef: "undefined", nul: "null", zero: "0", empty: '""' };

function setup(): { dir: string; env: NodeJS.ProcessEnv; log: string } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-falsy-")));
  made.push(dir);
  const log = path.join(dir, "ran.log");
  fs.writeFileSync(log, "");
  fs.mkdirSync(path.join(dir, "bin"));
  for (const f of ["foreman", "board-run.mjs", "ledger-run.mjs"]) fs.copyFileSync(path.join(PKG, "bin", f), path.join(dir, "bin", f));
  fs.chmodSync(path.join(dir, "bin", "foreman"), 0o755);
  const adapter = path.join(dir, "extensions", "core-adapter");
  fs.mkdirSync(adapter, { recursive: true });
  for (const e of fs.readdirSync(path.join(PKG, "extensions", "core-adapter"))) {
    if (e === "board-keys.txt" || e === "test") continue;
    fs.symlinkSync(path.join(PKG, "extensions", "core-adapter", e), path.join(adapter, e));
  }
  fs.writeFileSync(path.join(adapter, "board-keys.txt"), "foreman_config\n");
  fs.mkdirSync(path.join(dir, "scripts"));
  fs.writeFileSync(path.join(dir, "scripts", "foreman_config.py"), "");
  const py = path.join(dir, "fakepy");
  fs.writeFileSync(py, '#!/bin/sh\nprintf "PY\\n"\n', { mode: 0o755 });
  const entries = Object.entries(VALUES)
    .map(([k, v]) => `  ${k}: async () => async () => { fs.appendFileSync(process.env.FALSY_LOG, "ran\\n"); return ${v}; },`)
    .join("\n");
  const file = path.join(dir, "entries.mjs");
  fs.writeFileSync(file, `import * as fs from "node:fs";\nconst e = {\n${entries}\n};\nexport default { foreman_config: e[process.env.FALSY_CASE], ledger: e[process.env.FALSY_CASE] };\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, PI_FOREMAN_PYTHON: py, PI_CODING_AGENT_DIR: path.join(dir, "agent"), PI_FOREMAN_TEST: "1", PI_FOREMAN_BOARD_ENTRIES: file, FALSY_LOG: log };
  delete env.PI_FOREMAN_LEGACY_PYTHON;
  return { dir, env, log };
}
const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv) => {
  const r = spawnSync(cmd, args, { env, encoding: "utf8", input: "" });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

for (const name of Object.keys(VALUES)) {
  test(`bin/foreman: a main returning ${VALUES[name]} is a failed run, Python does not run`, { skip: !POSIX }, () => {
    const t = setup();
    const r = run(path.join(t.dir, "bin", "foreman"), ["config"], { ...t.env, FALSY_CASE: name });
    assert.equal(r.code, 1);
    assert.match(r.err, /no integer exit code/);
    assert.doesNotMatch(r.out, /PY/);
    assert.equal(fs.readFileSync(t.log, "utf8"), "ran\n");
  });
  test(`ledger-run.mjs: a main returning ${VALUES[name]} is a failed run, Python does not run`, { skip: !POSIX }, () => {
    const t = setup();
    const keys = path.join(t.dir, "ledger-keys.txt");
    fs.writeFileSync(keys, "ledger\n");
    const r = run(process.execPath, ["--no-warnings", "--experimental-strip-types", path.join(t.dir, "bin", "ledger-run.mjs"), "/x/ledger.py", path.join(t.dir, "fakepy"), "--", "status"], { ...t.env, FALSY_CASE: name, PI_FOREMAN_BOARD_KEYS: keys });
    assert.equal(r.code, 1);
    assert.match(r.err, /no integer exit code/);
    assert.doesNotMatch(r.out, /PY/);
    assert.equal(fs.readFileSync(t.log, "utf8"), "ran\n");
  });
}

test("boardRun: an abort that fires while the module loads is an aborted failed spawn and the main is not called", async (t) => {
  const ac = new AbortController();
  let called = false;
  t.after(
    injectBoard({
      slow: async () => {
        ac.abort();
        return async () => {
          called = true;
          return { exit: 0, stdout: "", stderr: "" };
        };
      },
    }),
  );
  const spawner: Spawner = async () => ({ code: 0, stdout: "", stderr: "", timedOut: false });
  const r = await boardRun("slow", { spawner, args: [], timeoutMs: 5000, signal: ac.signal });
  assert.equal(r?.error?.message, "aborted");
  assert.equal(called, false);
});
