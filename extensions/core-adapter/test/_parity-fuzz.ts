// Fuzz bridge: sends a batch of string inputs to one Python function in one process and returns each answer or the exception type.
// Protocol: one JSON string per stdin line; one JSON object per stdout line: `{ok: value}` (JSON-able, tuples as lists), `{repr}` (anything else) or `{exc: "<TypeName>"}`.
// The module loads by path, with its own directory first on sys.path (as a direct run does), so a `scripts/` module finds its siblings under `-I`.
// With the cover key (PI_FOREMAN_PARITY_COVER) the snippet runs from its own temp file through the hook's cover mode, so the target module's lines count as parity inputs.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { resolvePython, type PythonInfo } from "../python.ts";
import { defaultSpawner } from "../spawn.ts";

// Imports nothing from _parity.ts or _tmpbase.ts: those register a node:test hook on import, and the scripts that use this file (parity_fuzz.mjs, parity_cov.mjs) are no test runs.

/** The parity hook (scripts/parity_hook.py), the same file as PARITY_HOOK of _parity.ts. */
const PARITY_HOOK = path.resolve(import.meta.dirname, "..", "..", "..", "scripts", "parity_hook.py");

let pythonOnce: Promise<PythonInfo | null> | undefined;

/** A Python 3.13+ found the way the adapter finds it (python.ts), or null; for the scripts. */
export function findPythonInfo(): Promise<PythonInfo | null> {
  pythonOnce ??= resolvePython({ platform: process.platform, configPath: null, envPath: process.env.PI_FOREMAN_PYTHON ?? null, spawner: defaultSpawner }).then((r) => (r.ok ? r.info : null));
  return pythonOnce;
}

export type BatchAnswer = { ok: unknown } | { repr: string } | { exc: string };

export interface BatchRequest {
  /** The Python module file. */
  file: string;
  /** A function of one string argument. */
  func: string;
  inputs: readonly string[];
  timeoutMs?: number;
}

const SNIPPET = String.raw`import sys, json, importlib.util, os
file, func = sys.argv[1], sys.argv[2]
out = sys.stdout
sys.stdout = sys.stderr
sys.path.insert(0, os.path.dirname(os.path.abspath(file)))
name = os.path.splitext(os.path.basename(file))[0]
spec = importlib.util.spec_from_file_location(name, file)
mod = importlib.util.module_from_spec(spec)
sys.modules[name] = mod
spec.loader.exec_module(mod)
fn = getattr(mod, func)
for line in sys.stdin.read().split("\n"):
    if not line:
        continue
    arg = json.loads(line)
    try:
        value = fn(arg)
        try:
            ans = {"ok": json.loads(json.dumps(value, allow_nan=False))}
        except (TypeError, ValueError):
            ans = {"repr": repr(value)}
    except Exception as e:
        ans = {"exc": type(e).__name__}
    out.write(json.dumps(ans) + "\n")
out.flush()
`;

/** Runs the batch (once more after a timeout); throws when the process cannot start, times out, fails to load the module or answers fewer lines than inputs. */
export function pyBatch(python: PythonInfo, req: BatchRequest): BatchAnswer[] {
  const key = process.env.PI_FOREMAN_PARITY_COVER;
  let tmp: string | undefined;
  try {
    let args: string[];
    if (key) {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-fuzzbridge-"));
      const snippet = path.join(tmp, "bridge.py");
      fs.writeFileSync(snippet, SNIPPET);
      args = ["-X", "utf8", "-I", PARITY_HOOK, "cover", "--out", path.resolve(key), "--", snippet, req.file, req.func];
    } else {
      args = ["-X", "utf8", "-I", "-c", SNIPPET, req.file, req.func];
    }
    const input = req.inputs.map((s) => JSON.stringify(s)).join("\n") + "\n";
    const timeout = req.timeoutMs ?? 60_000;
    const go = () => spawnSync(python.executable, args, { input, encoding: "utf8", timeout, windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
    let r = go();
    // a loaded CI runner can stall one process past the timeout; the inputs are seeded and take seconds, so one retry tells a stall from a hang
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
      r = go();
      if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") throw new Error(`python timed out twice (timeout ${timeout} ms each): ${r.error!.message}`);
    }
    if (r.error) throw new Error(`python did not run: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`python exited ${r.status}: ${r.stderr}`);
    const lines = r.stdout.split("\n").filter((l) => l !== "");
    if (lines.length !== req.inputs.length) throw new Error(`python answered ${lines.length} of ${req.inputs.length} inputs: ${r.stderr}`);
    return lines.map((l) => JSON.parse(l) as BatchAnswer);
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}
