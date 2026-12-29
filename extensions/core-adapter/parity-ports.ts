// The port registry of the shadow worker (step N4 of the ts move): which harness Python scripts have a TypeScript twin, what the twin is made
// of (its hash), which operations it covers and the module's data files (volatile fields, explained differences). Empty in this round;
// each port step adds its entry. Temporary migration tooling: removed with the worker (step 31).
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { DiffKind, Difference, ExplainRule, ParityRecord, PortMain, VolatileField } from "./paritykit.ts";
import { blobText } from "./paritykit.ts";

/** The package root (`extensions/core-adapter/..` twice up). */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** Per-module data: `<dir>/<module>/parity-volatile.json`, `parity-explained.json`, `parity-roots.json`. */
export const PARITY_DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "parity");

export interface PortEntry {
  /** Loads the port's `main`. */
  load(): Promise<PortMain>;
  /** Files relative to the package root; `portHash` uses their sorted names and bytes, treating CRLF as LF. */
  files: string[];
  /** The operations the port covers; only these names and `other` ever appear in outcome lines and reports. */
  ops: string[];
  /** The operation of a record; default: see `opOfRecord`. */
  opOf?(record: ParityRecord): string;
  /** Raises the call minimum of the gate. */
  minRecords?: number;
  /** Rulings 4 and 5: the module is checked outside the shadow run (live parity tests, owner check). */
  unrecorded?: boolean;
}

export const PORTS: Record<string, PortEntry> = {
  ledger: {
    load: async () => (await import("./ledger-cli.ts")).main,
    files: [
      "extensions/core-adapter/ledger-cli.ts",
      "extensions/core-adapter/ledgercore.ts",
      "extensions/core-adapter/ledgerargs.ts",
      "extensions/core-adapter/ledgerrules.ts",
      "extensions/core-adapter/pytext.ts",
      "extensions/core-adapter/pydifflib.ts",
    ],
    ops: ["status", "mark", "defer", "add", "note"],
    // adapter runs start with `-f PATH`: the subcommand is found by the port's own argparse twin, loaded on first use (a sync require of the ESM file keeps the registry import lazy)
    opOf: (record) => (createRequire(import.meta.url)("./ledger-cli.ts") as typeof import("./ledger-cli.ts")).ledgerCommand(record.argv),
  },
  foreman_config: {
    load: async () => (await import("./foreman-config-cli.ts")).main,
    files: [
      "extensions/core-adapter/foreman-config-cli.ts",
      "extensions/core-adapter/configcore.ts",
      "extensions/core-adapter/configignored.ts",
      "extensions/core-adapter/configload.ts",
      "extensions/core-adapter/configvalue.ts",
      "extensions/core-adapter/ledgerargs.ts",
      "extensions/core-adapter/pytext.ts",
      "extensions/core-adapter/pyjson.ts",
      "extensions/core-adapter/pynorm.ts",
      "extensions/core-adapter/pyshlex.ts",
      "extensions/core-adapter/fsroot-compat.ts",
    ],
    // generate-subagents and apply-preset are not ported (the port returns NOT_PORTED after the parse): they count as `other`
    ops: ["merged", "validate", "resolve", "display-name"],
    opOf: (record) => (createRequire(import.meta.url)("./foreman-config-cli.ts") as typeof import("./foreman-config-cli.ts")).configCommand(record.argv),
  },
  foreman_pressure: {
    load: async () => (await import("./foreman-pressure.ts")).main,
    files: [
      "extensions/core-adapter/foreman-pressure.ts",
      "extensions/core-adapter/swaplines.ts",
      "extensions/core-adapter/paritykit.ts",
      "extensions/core-adapter/spawn.ts",
      "extensions/core-adapter/ledgerargs.ts",
      "extensions/core-adapter/pyjson.ts",
      "extensions/core-adapter/pytext.ts",
      "extensions/core-adapter/hookio.ts",
      "extensions/core-adapter/pypath.ts",
    ],
    ops: ["sample", "read"],
    opOf: (record) => (createRequire(import.meta.url)("./foreman-pressure.ts") as typeof import("./foreman-pressure.ts")).pressureCommand(record.argv),
  },
  foreman_update_check: {
    load: async () => (await import("./foreman-update-check.ts")).main,
    files: [
      "extensions/core-adapter/foreman-update-check.ts",
      "extensions/core-adapter/forksource.ts",
      "extensions/core-adapter/pkgfeed.ts",
      "extensions/core-adapter/paritykit.ts",
      "extensions/core-adapter/spawn.ts",
      "extensions/core-adapter/ledgerargs.ts",
      "extensions/core-adapter/pyjson.ts",
      "extensions/core-adapter/pytext.ts",
      "extensions/core-adapter/hookio.ts",
      "extensions/core-adapter/pypath.ts",
    ],
    ops: ["text", "json"],
    opOf: (record) => (createRequire(import.meta.url)("./foreman-update-check.ts") as typeof import("./foreman-update-check.ts")).updateCheckOp(record.argv),
    unrecorded: true,
  },
  foreman_worktree_setup: {
    load: async () => (await import("./foreman-worktree-setup.ts")).main,
    files: [
      "extensions/core-adapter/foreman-worktree-setup.ts",
      "extensions/core-adapter/npmlaunch.ts",
      "extensions/core-adapter/paritykit.ts",
      "extensions/core-adapter/pyjson.ts",
      "extensions/core-adapter/hookio.ts",
      "extensions/core-adapter/fsroot-compat.ts",
      "extensions/core-adapter/spawn.ts",
      "extensions/core-adapter/pypath.ts",
      "extensions/core-adapter/pytext.ts",
    ],
    ops: ["setup"],
    opOf: () => "setup",
  },
  make_banner: {
    load: async () => (await import("./make-banner.ts")).main,
    files: [
      "extensions/core-adapter/make-banner.ts",
      "extensions/core-adapter/paritykit.ts",
      "extensions/core-adapter/hookio.ts",
      "extensions/core-adapter/pytext.ts",
    ],
    ops: ["generate", "check"],
    opOf: (record) => (record.argv.includes("--check") ? "check" : "generate"),
  },
  // Step 05: the two hook scripts. They are checked outside the shadow run (live parity tests; Ruling 4/5) and are not wired in: nothing calls the ports yet.
  ledger_guard_write: {
    load: async () => (await import("./ledger-guard-write.ts")).main,
    files: [
      "extensions/core-adapter/ledger-guard-write.ts",
      "extensions/core-adapter/ledgerrules.ts",
      "extensions/core-adapter/hookio.ts",
      "extensions/core-adapter/pyjson.ts",
      "extensions/core-adapter/pypath.ts",
      "extensions/core-adapter/pytext.ts",
    ],
    ops: ["guard"],
    opOf: () => "guard",
    unrecorded: true,
  },
  ledger_bind: {
    load: async () => (await import("./ledger-bind.ts")).main,
    files: [
      "extensions/core-adapter/ledger-bind.ts",
      "extensions/core-adapter/ledgerrules.ts",
      "extensions/core-adapter/hookio.ts",
      "extensions/core-adapter/pyshlex.ts",
      "extensions/core-adapter/pyjson.ts",
      "extensions/core-adapter/pypath.ts",
      "extensions/core-adapter/pytext.ts",
    ],
    ops: ["bind"],
    opOf: () => "bind",
    unrecorded: true,
  },
  // step 06: the PreToolUse spawn gate and the Stop gate. Both read one JSON payload on stdin and take no argv, so the operation is the payload's tool name (spawn) or `stop`.
  ledger_guard_spawn: {
    load: async () => (await import("./ledger-guard-spawn.ts")).main,
    files: [
      "extensions/core-adapter/ledger-guard-spawn.ts",
      "extensions/core-adapter/guardcommon.ts",
      "extensions/core-adapter/guardfs.ts",
      "extensions/core-adapter/pyjson.ts",
      "extensions/core-adapter/ledgerrules.ts",
      "extensions/core-adapter/ledgercore.ts",
      "extensions/core-adapter/ledgerlockfs.ts",
      "extensions/core-adapter/pytext.ts",
    ],
    ops: ["Agent", "Task", "Workflow", "TaskCreate"],
    opOf: (record) => {
      const tool = (JSON.parse(blobText(record.stdin)) as { tool_name?: unknown }).tool_name;
      return typeof tool === "string" ? tool : "other";
    },
  },
  ledger_guard_stop: {
    load: async () => (await import("./ledger-guard-stop.ts")).main,
    files: [
      "extensions/core-adapter/ledger-guard-stop.ts",
      "extensions/core-adapter/guardcommon.ts",
      "extensions/core-adapter/guardfs.ts",
      "extensions/core-adapter/pyjson.ts",
      "extensions/core-adapter/ledgerrules.ts",
      "extensions/core-adapter/ledgercore.ts",
      "extensions/core-adapter/pytext.ts",
    ],
    ops: ["stop"],
    opOf: () => "stop",
  },
  // step 09: the port decides on files and git, so the file root's own modules count too. Not listed: board.ts and pyshlex.ts (one constant, one error class) and
  // parityhookjson.ts (the replay's children). worktree_add and commit_ci are not ported (the port returns NOT_PORTED before any effect): they count as `other`.
  safe_ops: {
    load: async () => (await import("./safe-ops.ts")).main,
    files: [
      "extensions/core-adapter/safe-ops.ts",
      "extensions/core-adapter/safeops-archive.ts",
      "extensions/core-adapter/safeops-core.ts",
      "extensions/core-adapter/safeops-files.ts",
      "extensions/core-adapter/safeops-nested.ts",
      "extensions/core-adapter/safeops-read.ts",
      "extensions/core-adapter/safeops-worktree.ts",
      "extensions/core-adapter/configvalue.ts",
      "extensions/core-adapter/fileid.ts",
      "extensions/core-adapter/foreman-trust.ts",
      "extensions/core-adapter/fsroot-compat.ts",
      "extensions/core-adapter/fsroot-ops.ts",
      "extensions/core-adapter/guardfs.ts",
      "extensions/core-adapter/hookio.ts",
      "extensions/core-adapter/ledgercore.ts",
      "extensions/core-adapter/ledgerrules.ts",
      "extensions/core-adapter/npmlaunch.ts",
      "extensions/core-adapter/paritykit.ts",
      "extensions/core-adapter/protectedmatch.ts",
      "extensions/core-adapter/pyjson.ts",
      "extensions/core-adapter/pynorm.ts",
      "extensions/core-adapter/pypath.ts",
      "extensions/core-adapter/pytext.ts",
      "extensions/core-adapter/rawpath.ts",
      "extensions/core-adapter/sessionregistry.ts",
      "extensions/core-adapter/spawn.ts",
    ],
    ops: ["move", "copy", "worktree_remove", "status", "log", "diff_stat", "branch_state"],
    opOf: (record) => (JSON.parse(blobText(record.stdin)) as { op: string }).op,
  },
};

/**
 * Test seam: `PI_FOREMAN_PARITY_PORTS=<file>` names an ES module whose default export (a module -> entry record) is merged into the registry
 * once at load, so a worker started as a child process sees a port a test injects. Not documented for users.
 */
export async function loadInjectedPorts(env: Record<string, string | undefined> = process.env): Promise<void> {
  const file = env.PI_FOREMAN_PARITY_PORTS;
  if (!file || !testSeamsOn(env)) return;
  const mod = (await import(pathToFileURL(path.resolve(file)).href)) as { default?: Record<string, PortEntry> };
  Object.assign(PORTS, mod.default ?? {});
}

/** The env seams (`PI_FOREMAN_PARITY_PORTS`, `PI_FOREMAN_PARITY_SCRIPTS_DIR`) load code, so they work only under a test run: `node --test` sets NODE_TEST_CONTEXT, a harness may set PI_FOREMAN_TEST=1. */
export function testSeamsOn(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.NODE_TEST_CONTEXT) || env.PI_FOREMAN_TEST === "1";
}

export function portOf(module: string): PortEntry | undefined {
  return Object.prototype.hasOwnProperty.call(PORTS, module) ? PORTS[module] : undefined;
}

/** sha256 over the sorted files' relative paths and bytes (CRLF becomes LF, lone CR stays); `none` without a port. */
export function portHash(module: string, root: string = PACKAGE_ROOT): string {
  const e = portOf(module);
  if (!e) return "none";
  const h = createHash("sha256");
  for (const rel of [...e.files].map((f) => f.replace(/\\/g, "/")).sort()) {
    h.update(rel);
    h.update("\0");
    try {
      // Latin-1 maps each byte to one character so the replacement leaves all other bytes intact.
      const bytes = fs.readFileSync(path.join(root, ...rel.split("/")));
      h.update(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
    } catch {
      h.update("(missing)");
    }
    h.update("\0");
  }
  return h.digest("hex");
}

/** The package's version. */
export function pkgVersion(root: string = PACKAGE_ROOT): string {
  try {
    const v = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof v === "string" ? v : "unknown";
  } catch {
    return "unknown";
  }
}

/** The operations of `scripts/safe_ops.py` (`OPS`): `status` also names the ones the port leaves out, in outcome lines from before it was registered. */
export const SAFE_OPS_NAMES: readonly string[] = ["move", "copy", "worktree_remove", "worktree_add", "status", "log", "diff_stat", "branch_state", "commit_ci"];

/** The op of a record: `entry.opOf`, else the first argv item when it is in `ops` (for `pr_ops` the `op` of the stdin JSON); else `other`. */
export function opOfRecord(module: string, record: ParityRecord): string {
  const e = portOf(module);
  const ops = e?.ops ?? [];
  if (ops.length === 0) return "other";
  const ok = (v: unknown): v is string => typeof v === "string" && ops.includes(v);
  if (e?.opOf) {
    try {
      const v = e.opOf(record);
      return ok(v) ? v : "other";
    } catch {
      return "other";
    }
  }
  if (module === "pr_ops") {
    try {
      const op = (JSON.parse(blobText(record.stdin)) as { op?: unknown }).op;
      return ok(op) ? op : "other";
    } catch {
      return "other";
    }
  }
  return ok(record.argv[0]) ? record.argv[0]! : "other";
}

export interface ModuleData {
  volatile: VolatileField[];
  /** The manifest form of `volatile` for the hook (`name`, `pattern`, `flags`). */
  volatileSpec: { name: string; pattern: string; flags: string }[];
  /** Field names of volatile patterns JavaScript cannot compile: a record of the module is skipped (`bad-volatile`), never judged. */
  badVolatile: string[];
  rules: ExplainRule[];
  /** Extra paths to snapshot (read, not yet used by the worker). */
  roots: string[];
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

const reTest = (src: unknown): ((s: string) => boolean) | undefined => {
  if (typeof src !== "string") return undefined;
  const re = new RegExp(src);
  return (s) => re.test(s);
};

/** The data files of a module; a missing or malformed file is empty. */
export function moduleData(module: string, dir: string = PARITY_DATA_DIR): ModuleData {
  const base = path.join(dir, module);
  const volatile: VolatileField[] = [];
  const volatileSpec: ModuleData["volatileSpec"] = [];
  const badVolatile: string[] = [];
  const v = readJson(path.join(base, "parity-volatile.json"));
  for (const x of Array.isArray(v) ? v : []) {
    if (typeof x !== "object" || x === null) continue;
    const o = x as { field?: unknown; pattern?: unknown; reason?: unknown; flags?: unknown };
    if (typeof o.field !== "string" || typeof o.pattern !== "string") continue;
    const flags = typeof o.flags === "string" ? o.flags.replace(/[^i]/g, "") : "";
    try {
      volatile.push({ name: o.field, pattern: new RegExp(o.pattern, flags), reason: typeof o.reason === "string" ? o.reason : "" });
      volatileSpec.push({ name: o.field, pattern: o.pattern, flags });
    } catch {
      badVolatile.push(o.field);
    }
  }
  const rules: ExplainRule[] = [];
  const ex = readJson(path.join(base, "parity-explained.json"));
  const kinds: readonly DiffKind[] = ["exit", "stdout", "stderr", "traceback", "files", "ops", "children", "guard"];
  for (const x of Array.isArray(ex) ? ex : []) {
    if (typeof x !== "object" || x === null) continue;
    const o = x as { id?: unknown; reason?: unknown; kind?: unknown; at?: unknown; expected?: unknown; actual?: unknown };
    if (typeof o.id !== "string" || typeof o.kind !== "string" || !kinds.includes(o.kind as DiffKind)) continue;
    try {
      const at = reTest(o.at);
      const ex1 = reTest(o.expected);
      const ac = reTest(o.actual);
      const match = at || ex1 || ac ? (d: Difference): boolean => (!at || at(d.at ?? "")) && (!ex1 || ex1(d.expected)) && (!ac || ac(d.actual)) : undefined;
      rules.push({ id: o.id, reason: typeof o.reason === "string" ? o.reason : "", kind: o.kind as DiffKind, ...(match ? { match } : {}) });
    } catch {
      // an invalid pattern is skipped
    }
  }
  const r = readJson(path.join(base, "parity-roots.json"));
  return { volatile, volatileSpec, badVolatile, rules, roots: Array.isArray(r) ? r.filter((p): p is string => typeof p === "string") : [] };
}
