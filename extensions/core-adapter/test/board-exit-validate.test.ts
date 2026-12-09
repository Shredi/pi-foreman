// Ledger 3-5 (ts-04 review fixes): a main's exit must be an integer 0..255 other than 97 in bin/board-run.mjs and bin/ledger-run.mjs; an aborted call never starts the main.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { boardRun, injectBoard } from "../board.ts";
import type { Spawner } from "../spawn.ts";

const PKG = path.resolve(import.meta.dirname, "..", "..", "..");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-exit-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const CASES: Record<string, unknown> = { e353: 353, e256: 256, eneg: -1, e97: 97, efrac: 1.5, enone: undefined, e255: 255, e0: 0 };
const entries = path.join(tmp, "entries.mjs");
fs.writeFileSync(
  entries,
  `const m = (v) => async () => async () => ({ stdout: "OUT", stderr: "", ...(v === undefined ? {} : { exit: v }) });
export default { ${Object.entries(CASES).map(([k, v]) => `${k}: m(${JSON.stringify(v) ?? "undefined"}), foreman_${k}: m(${JSON.stringify(v) ?? "undefined"})`).join(", ")}, ledger: m(256) };`,
);
const keys = path.join(tmp, "keys.txt");
fs.writeFileSync(keys, "ledger\n");
const env = { ...process.env, PI_FOREMAN_TEST: "1", PI_FOREMAN_BOARD_ENTRIES: entries, PI_FOREMAN_BOARD_KEYS: keys };
delete (env as Record<string, unknown>).PI_FOREMAN_LEGACY_PYTHON;
const node = (script: string, args: string[], e: NodeJS.ProcessEnv = env) => {
  const r = spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", path.join(PKG, "bin", script), ...args], { env: e, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

for (const k of ["e353", "e256", "eneg", "e97", "efrac", "enone"]) {
  test(`board-run.mjs: main exit "${k}" is refused (exit 1, one stderr line, no stdout)`, () => {
    const r = node("board-run.mjs", [k, "--"]);
    assert.equal(r.code, 1);
    assert.equal(r.out, "");
    assert.equal(r.err.trim().split("\n").length, 1, r.err);
  });
}
test("board-run.mjs: exit 0 and 255 pass through with their output", () => {
  for (const [k, c] of [["e0", 0], ["e255", 255]] as const) assert.deepEqual(((r) => [r.code, r.out])(node("board-run.mjs", [k, "--"])), [c, "OUT"]);
});

test("ledger-run.mjs: a ledger main with exit 256 is refused (exit 1, no stdout)", () => {
  const r = node("ledger-run.mjs", ["/x/ledger.py", "/nonexistent-python", "--", "status"]);
  assert.equal(r.code, 1);
  assert.equal(r.out, "");
  assert.match(r.err, /ledger:.*outside 0\.\.255/);
});
for (const [name, body, re] of [
  ["missing exit", `{ stdout: "OUT", stderr: "" }`, /no integer exit/],
  ["non-object", `"text"`, /no integer exit/],
  ["97", `{ exit: 97, stdout: "OUT", stderr: "" }`, /reserved/],
  ["-1", `{ exit: -1, stdout: "OUT", stderr: "" }`, /outside 0\.\.255/],
  ["non-integer", `{ exit: 2.5, stdout: "OUT", stderr: "" }`, /no integer exit/],
] as const) {
  test(`ledger-run.mjs: a ledger main result ${name} is refused`, () => {
    const f = path.join(tmp, `l-${name.replace(/\W/g, "")}.mjs`);
    fs.writeFileSync(f, `export default { ledger: async () => async () => (${body}) };`);
    const r = node("ledger-run.mjs", ["/x/ledger.py", "/nonexistent-python", "--", "status"], { ...env, PI_FOREMAN_BOARD_ENTRIES: f });
    assert.equal(r.code, 1);
    assert.equal(r.out, "");
    assert.match(r.err, re);
  });
}
test("ledger-run.mjs: a valid ledger main result (exit 7) passes through", () => {
  const f = path.join(tmp, "l-ok.mjs");
  fs.writeFileSync(f, `export default { ledger: async () => async () => ({ exit: 7, stdout: "OUT", stderr: "" }) };`);
  const r = node("ledger-run.mjs", ["/x/ledger.py", "/nonexistent-python", "--", "status"], { ...env, PI_FOREMAN_BOARD_ENTRIES: f });
  assert.deepEqual([r.code, r.out], [7, "OUT"]);
});

test("boardRun: a signal aborted before the call returns the aborted result and neither loads nor runs the main", async (t) => {
  let loaded = 0;
  let ran = 0;
  t.after(injectBoard({ pre: async () => (loaded++, async () => (ran++, { exit: 0, stdout: "TS", stderr: "" })) }));
  const spawner: Spawner = async () => ({ code: 0, stdout: "PY", stderr: "", timedOut: false });
  const ac = new AbortController();
  ac.abort();
  const r = await boardRun("pre", { spawner, args: [], timeoutMs: 1000, signal: ac.signal });
  assert.deepEqual([r?.code, r?.stdout, r?.stderr, r?.timedOut, r?.error?.message], [null, "", "", false, "aborted"]);
  assert.deepEqual([loaded, ran], [0, 0]);
});
