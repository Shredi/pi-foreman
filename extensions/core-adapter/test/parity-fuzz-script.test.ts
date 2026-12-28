// scripts/parity_fuzz.mjs end to end with a sample registry (the real registry is empty until a port step adds a target).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { needPython } from "./_parity.ts";
import { pyBatch } from "./_parity-fuzz.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { TARGETS } from "./parity-fuzz-targets.ts";

const REPO = path.resolve(import.meta.dirname, "..", "..", "..");
const SCRIPT = path.join(REPO, "scripts", "parity_fuzz.mjs");

/** The registry module locates the sample next to itself (no runtime path spliced into the code). "echo" is a faithful TS side; "broken" plants a mismatch. */
function registry(dir: string, mode: "echo" | "broken"): string {
  fs.writeFileSync(path.join(dir, "sample_mod.py"), "def echo(s):\n    return s\n\ndef upper(s):\n    return s.upper()\n");
  const echoBody = mode === "echo" ? "s" : 's.replaceAll("\\u2028", "")';
  const reg = path.join(dir, "registry.ts");
  fs.writeFileSync(reg, `import { fileURLToPath } from "node:url";
const FILE = fileURLToPath(new URL("./sample_mod.py", import.meta.url));
export const TARGETS = [
  { name: "echo", file: FILE, func: "echo", ts: (s: string) => ${echoBody} },
  { name: "upper", file: FILE, func: "upper", ts: (s: string) => s.toUpperCase() },
];
`);
  return reg;
}

function run(args: string[], env: Record<string, string | undefined> = {}) {
  const e = { ...process.env, ...env };
  delete e.PI_FOREMAN_PARITY_COVER;
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: e, timeout: 300_000 });
}

test("the shipped registry runs its targets (the ledger and guard functions) and they agree with Python", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  assert.deepEqual(TARGETS.map((x) => x.name), [
    "ledger_guard_stop._outside_fences", "ledger_guard_write._is_live_ledger_name", "ledger_guard_write._item_lengths", "ledger_bind._is_live_ledger_name", "ledger_bind.ledger_cli_targets", "ledger_bind._tool_failed",
    "ledger_guard_stop.OPEN_ITEM_RE", "ledger_guard_spawn.OPEN_ITEM_RE", "ledger_guard_stop._fence_mask",
    "ledger_guard_spawn.main", "ledger_guard_stop.main", "ledger.split_eol",
    "norm", "norm_nt", "path_ops_posix", "path_ops_nt", "json_loads", "json_loads_quoted", "json_dumps", "json_dumps_str", "shlex_split",
    "sanitize_key", "derive_key", "validate_schema", "layer_merge",
    "foreman_pressure_classify", "foreman_pressure_read_state", "foreman_pressure_argparse", "foreman_update_check_vkey", "foreman_update_check_argparse",
    "foreman_trust_read",
    "safe_ops_redact", "safe_ops_range_re", "safe_ops_branch_re", "safe_ops_read_args", "safe_ops_arg_n", "safe_ops_read_text", "safe_ops_counts", "safe_ops_op_status", "safe_ops_git_env",
    "safe_ops_disposable", "safe_ops_clean_path", "safe_ops_clean_path_text", "safe_ops_generated_pi_settings", "safe_ops_disposable_archive_report",
    "safe_ops_config_value", "safe_ops_gitfile_target", "safe_ops_is_inside",
  ]);
  const r = run(["--seeds", "5"]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(r.stdout.trim(), `checked ${TARGETS.length * 500} inputs over 5 seeds for ${TARGETS.length} targets`);
});

test("argparse fuzz oracles retain 3.13 classification for malformed negative numbers", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = mkTestTmp("pf-fuzzscript-");
  t.after(() => rmTestTmp(dir));
  for (const [name, input] of [["foreman_update_check_argparse", "-0}\u0085"], ["foreman_pressure_argparse", "-0//server/share&"]] as const) {
    const target = TARGETS.find((entry) => entry.name === name)!;
    const file = path.join(dir, `${name}.py`);
    fs.writeFileSync(file, target.py!);
    assert.deepEqual(pyBatch(py, { file, func: target.func, inputs: [input] }), [{ ok: target.ts(input) }], name);
  }
});

test("default seeds are 1-3, --seeds N and --n change the count", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = mkTestTmp("pf-fuzzscript-");
  t.after(() => rmTestTmp(dir));
  const reg = registry(dir, "echo");
  const dflt = run(["--registry", reg, "--n", "10"]);
  assert.equal(dflt.status, 0, dflt.stderr + dflt.stdout);
  assert.equal(dflt.stdout.trim(), "checked 60 inputs over 3 seeds for 2 targets");
  const many = run(["--registry", reg, "--seeds", "200", "--n", "5", "--target", "echo"]);
  assert.equal(many.status, 0, many.stderr);
  assert.equal(many.stdout.trim(), "checked 1000 inputs over 200 seeds for 1 targets");
});

test("an async boolean target reports acceptance and its mismatch shrinks", async (t) => {
  if (!(await needPython(t))) return;
  const dir = mkTestTmp("pf-fuzzscript-");
  t.after(() => rmTestTmp(dir));
  const reg = registry(dir, "echo");
  fs.writeFileSync(path.join(dir, "sample_mod.py"), "def echo(s):\n    return '\\u2028' in s\n");
  const saved = fs.readFileSync(reg, "utf8");
  const target = 'classes: ["tab", "lineSep"], ts: async (s: string) => s.includes("\\u2028")';
  fs.writeFileSync(reg, saved.replace("ts: (s: string) => s", target));
  const flags = ["--registry", reg, "--seeds", "1", "--n", "1", "--target", "echo"];
  const match = run(flags);
  assert.equal(match.status, 0, match.stderr + match.stdout);
  assert.match(match.stdout, /echo: accepted 1\/1 \(100\.0%\)/);
  fs.writeFileSync(reg, saved.replace("ts: (s: string) => s", `${target} && false`));
  const mismatch = run(flags);
  assert.equal(mismatch.status, 1, mismatch.stderr + mismatch.stdout);
  assert.match(mismatch.stdout, /tokens: \["\\u2028"\]/);
});

test("a planted mismatch is shrunk, printed and exits 1", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = mkTestTmp("pf-fuzzscript-");
  t.after(() => rmTestTmp(dir));
  const reg = registry(dir, "broken");
  const r = run(["--registry", reg, "--seeds", "20", "--target", "echo"]);
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.match(r.stdout, /MISMATCH target echo seed \d+/);
  assert.match(r.stdout, /tokens: \["\\u2028"\]/);
  assert.match(r.stdout, /python: \{"ok":"\\u2028"\}/);
  assert.match(r.stdout, /ts:     \{"ok":""\}/);
});

for (const once of [false, true]) {
  test(`mismatch report gives the original answers before ${once ? "the one-time mismatch note" : "the shrunk answers"}`, async (t) => {
    if (!(await needPython(t))) return;
    const dir = mkTestTmp("pf-fuzzscript-");
    t.after(() => rmTestTmp(dir));
    const reg = registry(dir, "echo");
    fs.writeFileSync(reg, fs.readFileSync(reg, "utf8").replace("export const TARGETS", "let calls = 0;\nexport const TARGETS")
      .replace("ts: (s: string) => s },", `classes: ["tab", "lineSep"], ts: (s: string) => ${once ? "++calls === 1 ? 'different' : s" : 's.replaceAll("\\u2028", "")'} },`));
    const r = run(["--registry", reg, "--seeds", "1", "--n", "1", "--target", "echo"]);
    assert.equal(r.status, 1, r.stderr + r.stdout);
    const original = [
      '  original input: "\\t\\t\\t\\u2028"',
      '  original python: {"ok":"\\t\\t\\t\\u2028"}',
      `  original ts: ${once ? '{"ok":"different"}' : '{"ok":"\\t\\t\\t"}'}`,
    ];
    const after = once ? ["  not reproduced on a second call"] : [
      '  input:  "\\u2028"', '  tokens: ["\\u2028"]', '  python: {"ok":"\\u2028"}', '  ts:     {"ok":""}',
    ];
    assert.equal(r.stdout, ["MISMATCH target echo seed 1", ...original, ...after, "checked 1 inputs over 1 seeds for 1 targets", ""].join("\n"));
  });
}

test("an unknown target and a bad --seeds are errors (exit 2)", () => {
  const r = run(["--target", "nope"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no target named nope/);
  assert.equal(run(["--seeds", "0"]).status, 2);
  assert.equal(run(["--bogus"]).status, 2);
});

test("a target with several kinds of mismatch reports each kind, not only the first", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = mkTestTmp("pf-fuzzscript-");
  t.after(() => rmTestTmp(dir));
  const reg = registry(dir, "broken");
  // a second planted kind: the TS side also drops U+0085
  fs.writeFileSync(reg, fs.readFileSync(reg, "utf8").replace('s.replaceAll("\\u2028", "")', 's.replaceAll("\\u2028", "").replaceAll("\\u0085", "")'));
  const r = run(["--registry", reg, "--seeds", "20", "--target", "echo"]);
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.match(r.stdout, /tokens: \["\\u2028"\]/);
  assert.match(r.stdout, /tokens: \["\\u0085"\]/);
  assert.equal((r.stdout.match(/^MISMATCH target echo/gm) ?? []).length, 2);
});
