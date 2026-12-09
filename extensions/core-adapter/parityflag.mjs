// The parity recorder's on-switch and the hook's command line (step N1 of the ts move). Shared by python.ts (every adapter spawn of a harness
// script) and bin/ledger-run.mjs (the ledger launcher helper), so both apply one rule. Plain JS with `node:*` imports only.
//
// Switch file: <agent dir>/pi-foreman/state/parity/record.on, lines `key=value`; `until=YYYY-MM-DD` is required. Missing, unreadable, malformed or
// expired (`until` before today, local date) = off. The check is one readFileSync per call, no process.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** The hook, always `<package root>/scripts/parity_hook.py` (never built from a core dir: `core/` has no such file). */
export const HOOK_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "parity_hook.py");

/** Pi's agent dir for a process (the same rule as `piAgentDir` in env.ts, which a plain launcher cannot import): PI_CODING_AGENT_DIR (tilde expanded) or ~/.pi/agent. */
export function processAgentDir(env = process.env, home = os.homedir()) {
  const raw = env.PI_CODING_AGENT_DIR;
  if (raw) {
    if (raw === "~") return home;
    if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(home, raw.slice(2));
    return raw;
  }
  return path.join(home, ".pi", "agent");
}

/** `<agent dir>/pi-foreman/state/parity`: the switch file, the corpus, the blobs and the error log live here. */
export function parityDir(agentDir) {
  return path.join(agentDir, "pi-foreman", "state", "parity");
}

/** Local date as YYYY-MM-DD. */
export function localDate(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** The text of a switch file -> its `until` date, or null when malformed. */
export function parseFlag(text) {
  for (const line of String(text).split(/\r?\n/)) {
    const i = line.indexOf("=");
    if (i < 0 || line.slice(0, i).trim() !== "until") continue;
    const v = line.slice(i + 1).trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (!m) return null;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]) ? v : null;
  }
  return null;
}

/** Is recording on for this agent dir at `now`? `{on, until, dir}`; `until` is null when the file is absent or malformed. */
export function recordFlag(agentDir, now = new Date()) {
  const dir = agentDir ? parityDir(agentDir) : "";
  if (!dir) return { on: false, until: null, dir };
  let until = null;
  try {
    until = parseFlag(fs.readFileSync(path.join(dir, "record.on"), "utf8"));
  } catch {
    return { on: false, until: null, dir };
  }
  return { on: until !== null && until >= localDate(now), until, dir };
}

/** Is `p` inside a git work tree (a `.git` entry in it or a parent)? The error log is never written there. */
function inGitTree(p) {
  for (const start of [path.resolve(p), realOrNearest(p)]) {
    for (let cur = start; ; ) {
      if (fs.existsSync(path.join(cur, ".git"))) return true;
      const up = path.dirname(cur);
      if (up === cur) break;
      cur = up;
    }
  }
  return false;
}

/** The real path of `p`; for a dir that does not exist yet, the nearest existing parent's real path plus the rest. */
function realOrNearest(p) {
  const rest = [];
  for (let cur = path.resolve(p); ; ) {
    try {
      return path.join(fs.realpathSync(cur), ...rest.reverse());
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = up;
    }
  }
}

/** One line to parity/hook-errors.log (the hook's own format); never inside a repository, never throws. */
export function logHookError(dir, module, message) {
  try {
    if (!dir || inGitTree(dir)) return;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir, "hook-errors.log"), `${new Date().toISOString()} ${module} ${String(message).replace(/[\r\n]+/g, " ").slice(0, 300)}\n`);
  } catch {
    // the log is best effort
  }
}

/**
 * Fixed code for `python -c`: the hook is imported as the module `parity_hook`, so Python's bytecode cache is used. The hook dir is the first argument (never
 * in this text). `sys.path[0]` is the cwd entry `''` under `-c`: it is replaced by the hook dir, so a stray module in the cwd cannot shadow the stdlib
 * (`-E`'s guarantee). Without that entry (`-I`/`-P`) the hook dir is put in front instead. `main` gets the argv exactly as the script would.
 */
export const BOOT = "import sys;d=sys.argv.pop(1);(sys.path.__setitem__(0,d) if sys.path[:1]==[''] else sys.path.insert(0,d));import parity_hook as h;sys.exit(h.main(sys.argv[1:]))";

/**
 * `<flags> -c <BOOT> <hook dir> record --dir <dir> --entry <entry> [--detached] -- <script> <args...>`; the flags are never changed.
 * `hookPath` must be named parity_hook.py: BOOT imports that module name from the hook's dir.
 */
export function hookArgv(flags, script, args, { dir, entry, detached = false, hookPath = HOOK_PATH }) {
  return [...flags, "-c", BOOT, path.dirname(hookPath), "record", "--dir", dir, "--entry", entry, ...(detached ? ["--detached"] : []), "--", script, ...args];
}

/**
 * The argv after the interpreter: `<flags> <script> <args>` as today, or with the hook in front of the script when recording is on.
 * Recording on but the hook missing: today's argv and one line in the error log.
 */
export function pythonArgvFor(agentDir, flags, script, args, { entry = "adapter", detached = false, now = new Date(), hookPath = HOOK_PATH } = {}) {
  const plain = [...flags, script, ...args];
  const f = recordFlag(agentDir, now);
  if (!f.on) return plain;
  if (!fs.existsSync(hookPath)) {
    logHookError(f.dir, path.basename(script, ".py"), `hook missing: ${hookPath}`);
    return plain;
  }
  return hookArgv(flags, script, args, { dir: f.dir, entry, detached, hookPath });
}
