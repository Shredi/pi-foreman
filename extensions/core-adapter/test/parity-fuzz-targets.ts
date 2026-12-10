// Registry of the parity fuzz targets (scripts/parity_fuzz.mjs): a ported string function and the Python function it must agree with.
// Empty today: a port step adds its function here, next to the module's parity test.

import { splitEol } from "../ledgercore.ts";
import { isLiveLedgerName, itemLengths, outsideFences } from "../ledgerrules.ts";
import { ledgerCliTargets, toolFailed } from "../ledger-bind.ts";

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
  { name: "ledger.split_eol", file: "core/scripts/ledger.py", func: "split_eol", ts: splitEol },
];
