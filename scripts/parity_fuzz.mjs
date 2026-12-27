#!/usr/bin/env node
// Parity fuzz: seeded random inputs through a Python function and its TypeScript port; the answers must be equal (value, or exception class name).
// Usage: node scripts/parity_fuzz.mjs [--target <name>|all] [--seeds N] [--n <inputs per seed>] [--registry <file>]
// Seeds are 1..N (default 1-3). The registry (default extensions/core-adapter/test/parity-fuzz-targets.ts) exports TARGETS. A mismatch ends
// the run with exit 1. Per target, up to 20 mismatching inputs are shrunk; for each distinct result, the original and shrunk cases are printed.
// With PI_FOREMAN_PARITY_COVER set the Python side runs under the hook's cover mode.
// Exit codes: 0 every answer agrees; 1 a mismatch; 2 a usage error, no Python 3.13+, or a Python error (the batch did not start, failed to load the module, or timed out twice): its message is printed to stderr.
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { genInputs } from "../extensions/core-adapter/test/_fuzz-gen.ts";
import { pySourceFile } from "../extensions/core-adapter/test/_fuzz-py.ts";
import { findPythonInfo, pyBatch } from "../extensions/core-adapter/test/_parity-fuzz.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_REGISTRY = path.join(root, "extensions", "core-adapter", "test", "parity-fuzz-targets.ts");
const DEFAULT_N = 100;
const MAX_KINDS = 20; // mismatching inputs shrunk and reported per target

function fail(msg) {
  process.stderr.write(`parity_fuzz: ${msg}\n`);
  process.exit(2);
}

function positive(name, raw) {
  const n = Number(raw);
  if (!/^\d+$/.test(String(raw)) || !Number.isSafeInteger(n) || n < 1) fail(`${name} needs a positive integer`);
  return n;
}

function parseArgs(argv) {
  const o = { target: "all", seeds: 3, n: DEFAULT_N, registry: DEFAULT_REGISTRY };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => (i + 1 < argv.length ? argv[++i] : fail(`${a} needs a value`));
    if (a === "--target") o.target = val();
    else if (a === "--seeds") o.seeds = positive("--seeds", val());
    else if (a === "--n") o.n = positive("--n", val());
    else if (a === "--registry") o.registry = path.resolve(val());
    else fail(`unknown argument ${a}`);
  }
  return o;
}

/** The TS side as the same answer shape the Python bridge returns. */
async function tsAnswer(ts, text) {
  try {
    const value = await ts(text);
    const json = JSON.stringify(value);
    return { ok: json === undefined ? null : JSON.parse(json) };
  } catch (e) {
    return { exc: e?.constructor?.name ?? "Error" };
  }
}

/** JSON for the report with the invisible separators (C1 controls, U+2028, U+2029) spelled as escapes. */
const show = (v) => JSON.stringify(v).replace(/[\u0080-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

const same = (a, b) => {
  try {
    assert.deepStrictEqual(a, b);
    return true;
  } catch {
    return false;
  }
};

/** Drop tokens to the failing core; the port's decision may be asynchronous. */
async function shrinkInput(input, differs, valid) {
  let tokens = input.tokens;
  for (let i = 0; tokens.length > 1 && i < tokens.length;) {
    const shorter = tokens.filter((_, j) => j !== i);
    const text = shorter.join("");
    if ((!valid || valid(text)) && await differs(text)) {
      tokens = shorter;
      i = 0;
    } else i++;
  }
  return { text: tokens.join(""), tokens };
}

const opts = parseArgs(process.argv.slice(2));
const { TARGETS } = await import(pathToFileURL(opts.registry).href);
const targets = opts.target === "all" ? TARGETS : TARGETS.filter((t) => t.name === opts.target);
if (opts.target !== "all" && targets.length === 0) fail(`no target named ${opts.target}`);

let checked = 0;
let mismatches = 0;
if (targets.length > 0) {
  const python = await findPythonInfo();
  if (!python) fail("no Python 3.13+ found");
  for (const t of targets) {
    const file = t.py ? pySourceFile(t.name, t.py) : path.resolve(root, t.file);
    const drawn = [];
    let answers;
    try {
      for (let seed = 1; seed <= opts.seeds; seed++) for (const input of genInputs(seed, opts.n, { classes: t.classes, accept: t.accept })) drawn.push({ seed, input });
      answers = pyBatch(python, { file, func: t.func, inputs: drawn.map((d) => d.input.text) });
    } catch (e) {
      fail(`target ${t.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
    checked += drawn.length;
    if (opts.target !== "all" && answers.every((a) => typeof a.ok === "boolean")) {
      const accepted = answers.filter((a) => a.ok).length;
      process.stdout.write(`${t.name}: accepted ${accepted}/${drawn.length} (${(100 * accepted / drawn.length).toFixed(1)}%)\n`);
    }
    // every mismatching input (the first MAX_KINDS of them) is shrunk; each distinct shrunk input is one report, so one run shows all kinds, not only the first
    const bad = [];
    for (let i = 0; i < drawn.length && bad.length < MAX_KINDS; i++) {
      const py = answers[i];
      const ts = await tsAnswer(t.ts, drawn[i].input.text);
      if (!same(py, ts)) bad.push({ ...drawn[i], originalPy: py, originalTs: ts });
    }
    if (bad.length === 0) continue;
    mismatches++;
    const differs = async (text) => !same(pyBatch(python, { file, func: t.func, inputs: [text] })[0], await tsAnswer(t.ts, text));
    const seen = new Set();
    for (const { seed, input, originalPy, originalTs } of bad) {
      const small = await shrinkInput(input, differs, t.accept);
      if (seen.has(small.text)) continue;
      seen.add(small.text);
      const py = pyBatch(python, { file, func: t.func, inputs: [small.text] })[0];
      const ts = await tsAnswer(t.ts, small.text);
      process.stdout.write(
        `MISMATCH target ${t.name} seed ${seed}\n  original input: ${show(input.text)}\n  original python: ${show(originalPy)}\n  original ts: ${show(originalTs)}\n`,
      );
      process.stdout.write(same(py, ts)
        ? "  not reproduced on a second call\n"
        : `  input:  ${show(small.text)}\n  tokens: ${show(small.tokens)}\n  python: ${show(py)}\n  ts:     ${show(ts)}\n`);
    }
  }
}
process.stdout.write(`checked ${checked} inputs over ${opts.seeds} seeds for ${targets.length} targets\n`);
process.exit(mismatches > 0 ? 1 : 0);
