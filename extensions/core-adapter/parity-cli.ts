// `foreman parity record on [--days N] | off | status` (bin/foreman, .cmd, .ps1): the switch of the parity recorder (docs/recording.md).
// Temporary: removed with scripts/parity_hook.py when the harness Python is gone.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { homeFor, piAgentDir } from "./env.ts";
import { HOOK_PATH, localDate, parityDir, recordFlag } from "./parityflag.mjs";
import { listRecords, shadowDir, dayText } from "./paritycorpus.ts";
import { acquireLock } from "./paritylock.ts";
import { PORTS, SAFE_OPS_NAMES, loadInjectedPorts, portHash, portOf } from "./parity-ports.ts";
import { evaluateGate, buildReport, knownModules, packageHead, readOutcomes, readReport } from "./parityreport.ts";
import { exportCorpus } from "./parityexport.ts";
import { shadowRecord, type OutcomeLine } from "./parityreplay.ts";
import { KILL_MS, appendOutcome, lowerPriority, runWorker, skippedLine, spawnShadowOne, sweepTmp } from "./paritywork.ts";

const USAGE = "usage: foreman parity record on [--days N] | off | status\n       foreman parity shadow | status [--module m] [--gate --since YYYY-MM-DD] [--with report.json]... [--coverage f] [--fuzz f]\n       foreman parity replay --module m [--since YYYY-MM-DD] | export --module m --out <dir> | report [--out f] [--driven]";
export const DEFAULT_DAYS = 120;

export interface ParityDeps {
  agentDir: string;
  now: Date;
  /** `shadow-one` ends itself after this many ms (default KILL_MS) and calls `exit` (default `process.exit`); tests set both. */
  selfExitMs?: number;
  exit?: (code: number) => void;
}

function realDeps(): ParityDeps {
  return { agentDir: piAgentDir(process.env, homeFor(process.env)), now: new Date() };
}

/** Parse `--days N` (1..3650); null when invalid. */
function daysOf(rest: string[]): number | null {
  if (rest.length === 0) return DEFAULT_DAYS;
  if (rest.length !== 2 || rest[0] !== "--days" || !/^\d{1,4}$/.test(rest[1]!)) return null;
  const n = Number(rest[1]);
  return n >= 1 && n <= 3650 ? n : null;
}

function lineCount(file: string): number {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

/** The real path of `p`; for a dir that does not exist yet, the nearest existing parent's real path plus the rest. */
function realOrNearest(p: string): string {
  const rest: string[] = [];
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

/** Is `p` (lexically or by its real path, symlinks resolved) inside a git work tree? */
function insideGit(p: string): boolean {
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

/** The CLI: argv after `parity`. Returns the exit code. */
export async function main(argv: string[], out: (s: string) => void, err: (s: string) => void, deps: () => ParityDeps = realDeps): Promise<number> {
  const [group, verb, ...rest] = argv;
  if (group === "shadow" || group === "status" || group === "replay" || group === "report" || group === "export" || group === "shadow-one") return shadowMain(argv, out, err, deps);
  if (group !== "record" || !["on", "off", "status"].includes(verb ?? "") || (verb !== "on" && rest.length > 0)) {
    err(`${USAGE}\n`);
    return 2;
  }
  const d = deps();
  const dir = parityDir(d.agentDir);
  const file = path.join(dir, "record.on");
  if (verb === "on") {
    const days = daysOf(rest);
    if (days === null) {
      err(`${USAGE}\n(--days takes 1..3650)\n`);
      return 2;
    }
    if (insideGit(dir)) {
      err(`parity dir ${dir} lies inside a git work tree: recording would write nothing; use another agent dir\n`);
      return 1;
    }
    const until = localDate(new Date(d.now.getFullYear(), d.now.getMonth(), d.now.getDate() + days));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `until=${until}\ncreated=${d.now.toISOString()}\n`, { mode: 0o600 });
    out(`parity recording on until ${until} (${days} days); records go to ${dir}\n`);
    return 0;
  }
  if (verb === "off") {
    try {
      fs.unlinkSync(file);
      out("parity recording off\n");
    } catch {
      out("parity recording was already off\n");
    }
    return 0;
  }
  const f = recordFlag(d.agentDir, d.now);
  let size = "no records yet";
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, "size.json"), "utf8")) as { records?: number; bytes?: number };
    size = `${s.records ?? 0} records, ${s.bytes ?? 0} bytes`;
  } catch {
    // no size file yet
  }
  const errors = lineCount(path.join(dir, "hook-errors.log"));
  out([
    `parity recording: ${f.on ? `on until ${f.until}` : f.until ? `off (expired ${f.until})` : "off"}`,
    `dir: ${dir}`,
    `corpus: ${size}`,
    `hook errors: ${errors}${errors ? ` (see ${path.join(dir, "hook-errors.log")})` : ""}`,
    `hook: ${fs.existsSync(HOOK_PATH) ? "present" : `MISSING (${HOOK_PATH})`}`,
    ...(insideGit(dir) ? [`WARNING: parity dir lies inside a git work tree: the hook records nothing`] : []),
    "",
  ].join("\n"));
  return 0;
}

interface Flags {
  opts: Map<string, string[]>;
  bare: Set<string>;
  bad: string | null;
}

/** `--name value` options (repeatable) and `--name` switches. */
function parseFlags(args: string[], valued: string[], bare: string[]): Flags {
  const f: Flags = { opts: new Map(), bare: new Set(), bad: null };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const name = a.replace(/^--/, "");
    if (a.startsWith("--") && bare.includes(name)) f.bare.add(name);
    else if (a.startsWith("--") && valued.includes(name) && i + 1 < args.length) f.opts.set(name, [...(f.opts.get(name) ?? []), args[++i]!]);
    else f.bad = a;
  }
  return f;
}

const OP_COLUMNS = ["faithful", "masked", "unfaithful", "stale", "skipped"] as const;

/** One line of counts per operation; a line that is faithful counts there whatever its outcome (`no-port` too). A name no registry knows is `other`. */
function opLines(module: string, outcomes: OutcomeLine[]): string[] {
  const known = [...(portOf(module)?.ops ?? []), ...(module === "safe_ops" ? SAFE_OPS_NAMES : [])];
  const perOp = new Map<string, Record<string, number>>();
  for (const l of outcomes) {
    const op = known.includes(l.op) ? l.op : "other";
    const c = perOp.get(op) ?? {};
    const col = l.faithful ? "faithful" : l.outcome;
    c[col] = (c[col] ?? 0) + 1;
    perOp.set(op, c);
  }
  return [...perOp].sort(([a], [b]) => (a < b ? -1 : 1)).map(([op, c]) => `${op}: ${OP_COLUMNS.map((k) => `${k} ${c[k] ?? 0}`).join(", ")}`);
}

const SAFE_MODULE = /^[A-Za-z0-9_.-]+$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

async function shadowMain(argv: string[], out: (s: string) => void, err: (s: string) => void, deps: () => ParityDeps): Promise<number> {
  const [cmd, ...rest] = argv;
  await loadInjectedPorts();
  const d = deps();
  const dir = parityDir(d.agentDir);
  const bad = (m: string): number => {
    err(`${m}\n${USAGE}\n`);
    return 2;
  };
  if (cmd === "shadow") {
    if (rest.length) return bad("shadow takes no arguments");
    return runWorker({ agentDir: d.agentDir, now: () => d.now });
  }
  if (cmd === "shadow-one") {
    const f = parseFlags(rest, ["dir", "module", "day", "id", "tmp"], []);
    const [pd, module, day, id, tmp] = ["dir", "module", "day", "id", "tmp"].map((k) => f.opts.get(k)?.[0]);
    if (f.bad || !pd || !module || !day || !id || !tmp) return bad("shadow-one: internal command");
    // The parent kills a hung child after KILL_MS; a child whose parent is gone limits itself the same way (the port run has no other limit).
    const limit = d.selfExitMs ?? KILL_MS;
    const ref = { module, day, id };
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const guard = new Promise<OutcomeLine>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(skippedLine(pd, ref, "timeout", Date.now() - started));
      }, limit);
    });
    const line = await Promise.race([shadowRecord({ parityDir: pd, ref, tmpDir: tmp }), guard]);
    clearTimeout(timer);
    out(`${JSON.stringify(line)}\n`);
    if (timedOut) (d.exit ?? ((c: number): never => process.exit(c)))(0);
    return 0;
  }
  if (cmd === "replay") {
    const f = parseFlags(rest, ["module", "since"], []);
    const module = f.opts.get("module")?.[0];
    const since = f.opts.get("since")?.[0];
    if (f.bad || !module || !SAFE_MODULE.test(module) || (since !== undefined && !DAY.test(since))) return bad("replay needs --module m [--since YYYY-MM-DD]");
    const got = acquireLock(shadowDir(dir));
    if (!got.ok) {
      err("worker running, try again later\n");
      return 4;
    }
    lowerPriority();
    let n = 0;
    const counts: Record<string, number> = {};
    try {
      sweepTmp(dir, got.lock.token);
      for (const ref of listRecords(dir, module)) {
        if (since && dayText(ref.day) < since) continue;
        if (!got.lock.heartbeat()) break;
        const tmp = path.join(shadowDir(dir), "tmp", got.lock.token, ref.id);
        fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
        try {
          const line = await spawnShadowOne(dir, ref, tmp);
          appendOutcome(dir, line);
          counts[line.outcome] = (counts[line.outcome] ?? 0) + 1;
          n++;
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
      }
    } finally {
      got.lock.release();
    }
    out(`replayed ${n} records: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}\n`);
    return 0;
  }
  if (cmd === "export") {
    const f = parseFlags(rest, ["module", "out"], []);
    const module = f.opts.get("module")?.[0];
    const outDir = f.opts.get("out")?.[0];
    if (f.bad || !module || !outDir || !SAFE_MODULE.test(module)) return bad("export needs --module m --out <dir>");
    const r = await exportCorpus({ parityDir: dir, module, outDir: path.resolve(outDir) });
    (r.code === 0 ? out : err)(`${r.message}\n`);
    return r.code;
  }
  if (cmd === "report") {
    const f = parseFlags(rest, ["out"], ["driven"]);
    if (f.bad) return bad(`unknown argument ${f.bad}`);
    const text = `${JSON.stringify(buildReport(dir, knownModules(dir, Object.keys(PORTS)), f.bare.has("driven")), null, 1)}\n`;
    const o = f.opts.get("out")?.[0];
    if (o) {
      fs.mkdirSync(path.dirname(path.resolve(o)), { recursive: true });
      fs.writeFileSync(o, text);
      out(`report written to ${o}\n`);
    } else out(text);
    return 0;
  }
  // status
  const f = parseFlags(rest, ["module", "since", "with", "coverage", "fuzz"], ["gate"]);
  if (f.bad) return bad(`unknown argument ${f.bad}`);
  const only = f.opts.get("module")?.[0];
  if (only !== undefined && !SAFE_MODULE.test(only)) return bad("status --module: bad module name");
  const modules = only ? [only] : knownModules(dir, Object.keys(PORTS));
  if (!f.bare.has("gate")) {
    const lines: string[] = [];
    for (const m of modules) {
      const cur = portHash(m);
      const counts: Record<string, number> = {};
      const current = readOutcomes(dir, m).filter((l) => l.portHash === cur);
      for (const l of current) counts[l.outcome] = (counts[l.outcome] ?? 0) + 1;
      lines.push(`${m}: port ${portOf(m) ? cur.slice(0, 12) : "none"}; ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ") || "no outcomes"}`);
      if (only) lines.push(...opLines(m, current));
    }
    out(`${lines.join("\n") || "no modules"}\n`);
    return 0;
  }
  const since = f.opts.get("since")?.[0];
  if (!only || !since || !DAY.test(since)) return bad("--gate needs --module m and --since YYYY-MM-DD");
  const withReports = [];
  for (const file of f.opts.get("with") ?? []) {
    const r = readReport(file);
    if (!r) {
      err(`not a report: ${file}\n`);
      return 2;
    }
    withReports.push(r);
  }
  const outcomes = readOutcomes(dir, only);
  const allNetwork = outcomes.length > 0 && outcomes.every((l) => l.reason === "network");
  const rows = evaluateGate({
    module: only,
    parityDir: dir,
    since,
    local: buildReport(dir, [only]),
    withReports,
    coverageFile: f.opts.get("coverage")?.[0],
    fuzzFile: f.opts.get("fuzz")?.[0],
    head: packageHead(),
    allNetwork,
  });
  const lines = rows.map((r) => `${r.met ? "met    " : "NOT MET"} ${r.text}`);
  if (rows.some((r) => r.na)) lines.push("The live parity tests and the owner check for this module are checked outside this tool.");
  out(`${lines.join("\n")}\n`);
  return rows.every((r) => r.met) ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), (s) => process.stdout.write(s), (s) => process.stderr.write(s));
}
