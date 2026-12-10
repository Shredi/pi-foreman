// Registry of the parity fuzz targets (scripts/parity_fuzz.mjs): a ported string function and the Python function it must agree with.
// A port step adds its functions here, next to the module's parity test. A target the Python module cannot give as a one-string function
// (a regex, a list function, a stdin/stdout `main`) goes through tests/test_ts_fuzz_bridge_guards.py, which wraps it.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { splitEol } from "../ledgercore.ts";
import { ledgerCliTargets, toolFailed } from "../ledger-bind.ts";
import { createFileRoot } from "../paritykit.ts";
import { runSpawnGuard } from "../ledger-guard-spawn.ts";
import { runStopGuard } from "../ledger-guard-stop.ts";
import { fenceMask, isLiveLedgerName, itemLengths, openItemFindAll, outsideFences } from "../ledgerrules.ts";
import { pySplitlines } from "../pytext.ts";

const BRIDGE = "tests/test_ts_fuzz_bridge_guards.py";

const PREFIXES = ["- [ ] 1. ", "* [ ] x", "```", "  - [ ]", "- [x] 2. ", "\t* [ ] ", "- [~] 3. deferred: ", "- [ ]"];

/** The fuzz alphabet has no ledger syntax: each input becomes ledger-like lines (a bullet or fence prefix at the start and after some characters), as the Python bridge `_ledgerize` does. */
export function ledgerize(text: string): string {
  const out = [PREFIXES[text.length === 0 ? 0 : Array.from(text).length % PREFIXES.length]!];
  Array.from(text).forEach((ch, i) => {
    out.push(ch);
    const cp = ch.codePointAt(0)!;
    if ((cp + i) % 5 === 0) out.push(`\n${PREFIXES[(cp * 31 + i) % PREFIXES.length]!}`);
  });
  return out.join("");
}

const STARTED_PADS = ["", "\x1c", "\x1f", " ", "\u00a0", "\x1e", "\x1d", "\u2003"];

/** The marker `started` of the whole-guard runs, as the Python bridge `_started` builds it: the far-future time as text, padded by whitespace-like characters picked from the input. */
export function startedOf(text: string): string {
  const n = Array.from(text).length;
  return `${STARTED_PADS[n % STARTED_PADS.length]!}4102444800${STARTED_PADS[(n * 7 + 3) % STARTED_PADS.length]!}`;
}

/** The whole guard on a fresh sandbox, as the Python bridge `_whole` builds it: a ledger holding `text`, bound by a marker whose `started` lies far ahead. */
function whole(run: typeof runSpawnGuard, payload: string, text: string): { rc: number; out: string; err: string } {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-fuzz-guard-")));
  try {
    const [cwd, tmp, home] = ["cwd", "tmp", "home"].map((d) => path.join(base, d)) as [string, string, string];
    for (const d of [cwd, tmp, home, path.join(cwd, ".workflow")]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(cwd, ".git"), "");
    const ledger = path.join(cwd, ".workflow", "LEDGER-x.md");
    fs.writeFileSync(ledger, ledgerize(text), "utf8");
    const old = Date.now() / 1000 - 86400; // untouched since before the session: a closed ledger is stale
    fs.utimesSync(ledger, old, old);
    fs.writeFileSync(path.join(tmp, "fable-orch-model-s1.json"), JSON.stringify({ ledger: ".workflow/LEDGER-x.md", started: startedOf(text) }));
    const env = { TMPDIR: tmp, HOME: home, FABLE_ORCH_METRICS: "0", FABLE_ORCH_SWARM_CLEANUP: "0", FABLE_ORCH_TEAMMATE_STOP: "1" };
    const r = run({ fs: createFileRoot(base, { cwd }), env, cwd, now: () => Date.now() }, payload);
    return { rc: r.exit, out: r.stdout.split(base).join("<d>"), err: r.stderr.split(base).join("<d>") };
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}
const SPAWN_PAYLOAD = JSON.stringify({ tool_name: "Agent", tool_input: { prompt: "x".repeat(2000) }, session_id: "s1" });
const STOP_PAYLOAD = JSON.stringify({ session_id: "s1" });

export interface FuzzTarget {
  /** Name for --target. */
  name: string;
  /** The Python module, relative to the repository root (also the module `scripts/parity_cov.mjs` credits the inputs to). */
  file: string;
  /** A function of one string argument that returns a JSON-able value or raises. */
  func: string;
  /** The ported function: returns the same value, or throws an error whose class name is the Python exception's name. */
  ts: (input: string) => unknown;
  /** Alphabet classes to draw from (default: all). */
  classes?: readonly import("./_fuzz-gen.ts").FuzzClass[];
  /** The function works on path text; for port steps that pick classes, not read by the runner. */
  touchesPaths?: boolean;
}

export const TARGETS: FuzzTarget[] = [
  { name: "ledger_guard_stop._outside_fences", file: "core/scripts/ledger_guard_stop.py", func: "_outside_fences", ts: outsideFences },
  { name: "ledger_guard_write._is_live_ledger_name", file: "core/scripts/ledger_guard_write.py", func: "_is_live_ledger_name", ts: isLiveLedgerName },
  { name: "ledger_guard_write._item_lengths", file: "core/scripts/ledger_guard_write.py", func: "_item_lengths", ts: itemLengths },
  { name: "ledger_bind._is_live_ledger_name", file: "core/scripts/ledger_bind.py", func: "_is_live_ledger_name", ts: isLiveLedgerName },
  { name: "ledger_bind.ledger_cli_targets", file: "core/scripts/ledger_bind.py", func: "ledger_cli_targets", ts: (input) => ledgerCliTargets(input) },
  { name: "ledger_bind._tool_failed", file: "core/scripts/ledger_bind.py", func: "_tool_failed", ts: toolFailed },
  { name: "ledger_guard_stop.OPEN_ITEM_RE", file: BRIDGE, func: "stop_open_item_re", ts: (text) => openItemFindAll(ledgerize(text)) },
  { name: "ledger_guard_spawn.OPEN_ITEM_RE", file: BRIDGE, func: "spawn_open_item_re", ts: (text) => openItemFindAll(ledgerize(text)) },
  { name: "ledger_guard_stop._fence_mask", file: BRIDGE, func: "stop_fence_mask", ts: (text) => fenceMask(pySplitlines(ledgerize(text))) },
  { name: "ledger_guard_spawn.main", file: BRIDGE, func: "whole_spawn", ts: (text) => whole(runSpawnGuard, SPAWN_PAYLOAD, text) },
  { name: "ledger_guard_stop.main", file: BRIDGE, func: "whole_stop", ts: (text) => whole(runStopGuard, STOP_PAYLOAD, text) },
  { name: "ledger.split_eol", file: "core/scripts/ledger.py", func: "split_eol", ts: splitEol },
];
