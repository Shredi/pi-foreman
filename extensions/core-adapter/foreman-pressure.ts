// TypeScript twin of scripts/foreman_pressure.py. Files and subprocesses go through PortIo.
import { randomBytes } from "node:crypto";
import * as os from "node:os";
import { envGet, isPyException, isSandboxRefusal, pyChildText, pyFsError, pyOutput } from "./hookio.ts";
import { ArgExit, Parser, pyIntArg, terminalColumns } from "./ledgerargs.ts";
import { LoneSurrogatePathError, type PortIo, type PortOutput } from "./paritykit.ts";
import { dict, pyEq, pyJsonDumps, pyJsonParse, pyJsonReadFile, pyTruthy, ValueError, type PyDict, type PyValue } from "./pyjson.ts";
import { pyAbspath, pyPathFor } from "./pypath.ts";
import { PyOSError, PyUncaught, PyUnicodeDecodeError, pyIntParse, pyRepr } from "./pytext.ts";
import { SWAP_ENTER_FREE, SWAP_EXIT_FREE, SWAP_HOLD, SWAP_RED } from "./swaplines.ts";

interface Probes {
  platform?: string;
  cpus?: () => readonly unknown[];
  loadavg?: () => readonly number[];
  freemem?: () => number;
  totalmem?: () => number;
}

const MIB = 1024 ** 2;

export function loadPerCore(window = 1, probes?: Probes): number | null {
  if ((probes?.platform ?? process.platform) === "win32") return null;
  try {
    const cores = (probes?.cpus ?? os.cpus)().length;
    if (cores < 1) return null;
    const load = (probes?.loadavg ?? os.loadavg)()[window];
    return load === undefined ? null : load / cores;
  } catch (e) {
    if (isSandboxRefusal(e)) throw e;
    return null;
  }
}

export function memLinux(io: PortIo): bigint | null {
  let content: string;
  try {
    content = io.fs.readFile("/proc/meminfo").toString("latin1");
  } catch (e) {
    if (isSandboxRefusal(e)) return null;
    throw e;
  }
  for (const line of content.split(/\r\n|\r|\n/)) {
    if (!line.startsWith("MemAvailable:")) continue;
    const kb = pyIntParse(line.split(/[ \t\v\f]+/)[1] ?? "");
    if (kb === null) throw new ValueError("MemAvailable");
    return kb >= 0n ? kb / 1024n : (kb - 1023n) / 1024n;
  }
  return null;
}

export async function memMacos(io: PortIo): Promise<bigint | null> {
  if (io.signal?.aborted) return null;
  const r = await io.spawn("vm_stat", [], { cwd: io.cwd, env: io.env, timeoutMs: 5000, signal: io.signal });
  if (r.error) throw r.error;
  if (r.timedOut) throw new PyUncaught("TimeoutExpired", "vm_stat");
  if (r.code !== 0) return null;
  // Python captures only stdout; invalid bytes in the discarded stderr are immaterial.
  const stdout = pyChildText(r.rawStdout ?? r.stdout);
  const free = /^Pages free:[ \t]+(\d+)/m.exec(stdout)?.[1];
  if (free === undefined) return null;
  const page = BigInt(/page size of (\d+) bytes/.exec(stdout)?.[1] ?? "4096");
  let pages = BigInt(free);
  for (const key of ["Pages inactive", "Pages speculative"]) {
    pages += BigInt(new RegExp(`^${key}:[ \\t]+(\\d+)`, "m").exec(stdout)?.[1] ?? "0");
  }
  return pages * page / BigInt(MIB);
}

export function memWindows(probes?: Probes): bigint | null {
  const bytes = (probes?.freemem ?? os.freemem)();
  return bytes === 0 ? null : BigInt(Math.floor(bytes / MIB));
}

export async function freeMemMb(io: PortIo, probes?: Probes): Promise<bigint | null> {
  const platform = probes?.platform ?? process.platform;
  try {
    if (platform.startsWith("linux")) return memLinux(io);
    if (platform === "darwin") return await memMacos(io);
    if (platform === "win32") return memWindows(probes);
  } catch (e) {
    if (isSandboxRefusal(e)) throw e;
  }
  return null;
}

export function freeDiskGb(workspace: string, io: PortIo): number | null {
  try {
    const st = io.fs.statfs?.(workspace);
    return st ? st.bavail * st.bsize / 1024 ** 3 : null;
  } catch (e) {
    if (isSandboxRefusal(e)) throw e;
    return null;
  }
}

async function swapAndTotalMb(io: PortIo, probes?: Probes): Promise<[bigint | null, bigint | null]> {
  if (io.signal?.aborted) return [null, null];
  const platform = probes?.platform ?? process.platform;
  let total: bigint | null = null;
  try {
    if (platform.startsWith("linux")) {
      let text: string;
      try { text = io.fs.readFile("/proc/meminfo").toString("latin1"); } catch { return [null, null]; }
      const values = new Map(Array.from(text.matchAll(/^(MemTotal|SwapTotal|SwapFree):[ \t]+([0-9]+) kB$/gm), (m) => [m[1], BigInt(m[2]!)]));
      const ram = values.get("MemTotal"), size = values.get("SwapTotal"), free = values.get("SwapFree");
      return [size !== undefined && free !== undefined && size >= free ? (size - free) / 1024n : null, ram ? ram / 1024n : null];
    }
    if (platform === "darwin") {
      const r = await io.spawn("/usr/sbin/sysctl", ["-n", "hw.memsize", "vm.swapusage"], { cwd: io.cwd, env: { ...io.env, LC_ALL: "C" }, timeoutMs: 5000, signal: io.signal });
      if (r.error || r.timedOut || r.code !== 0) return [null, null];
      const text = pyChildText(r.rawStdout ?? r.stdout);
      const ram = /^([0-9]+)[ \t]*\n/.exec(text)?.[1];
      total = ram === undefined ? null : BigInt(ram) / BigInt(MIB);
      const used = /\bused[ \t]*=[ \t]*([0-9]+)(?:[.,]([0-9]+))?([BKMGT])\b/.exec(text);
      if (!used) return [null, total];
      const [, whole = "0", decimals = "", unit = "B"] = used;
      return [BigInt(whole + decimals) * 1024n ** BigInt("BKMGT".indexOf(unit)) / (10n ** BigInt(decimals.length) * BigInt(MIB)), total];
    }
    if (platform === "win32") {
      try {
        const bytes = (probes?.totalmem ?? os.totalmem)();
        if (bytes > 0) total = BigInt(Math.floor(bytes / MIB));
      } catch { /* still try the page-file probe */ }
      const r = await io.spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_PageFileUsage -ErrorAction Stop | Measure-Object -Property CurrentUsage -Sum).Sum"],
        { cwd: io.cwd, env: io.env, timeoutMs: 5000, signal: io.signal });
      if (r.error || r.timedOut || r.code !== 0) return [null, total];
      const text = pyChildText(r.rawStdout ?? r.stdout).trim();
      return [/^[0-9]*$/.test(text) ? BigInt(text || "0") : null, total];
    }
  } catch (e) {
    if (isSandboxRefusal(e)) throw e;
  }
  return [null, total];
}

export async function sample(workspace: string, io: PortIo, probes?: Probes): Promise<PyDict> {
  const host = dict([
    ["loadPerCore", loadPerCore(1, probes)], ["load1PerCore", loadPerCore(0, probes)],
    ["freeMemMB", await freeMemMb(io, probes)], ["freeDiskGB", freeDiskGb(workspace, io)],
  ]);
  const [swap, ram] = await swapAndTotalMb(io, probes);
  return host.set("swapUsedMB", swap).set("totalMemMB", ram);
}

const iso = (now: Date): string => now.toISOString().replace(/\.\d{3}Z$/, "Z");

// datetime.strptime with the pressure state's fixed UTC format. Date's parser rolls invalid days forward.
function parseAt(text: string): number | null {
  const match = /^(\p{Nd}{4})-(1[0-2]|0?[1-9])-(3[01]|[0-2]?\p{Nd}| [1-9])T(2[0-3]|[01]?\p{Nd}):([0-5]?\p{Nd}):([0-5]?\p{Nd})Z(?![\s\S])/iu.exec(text);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1).map((part) => Number(pyIntParse(part)));
  if (!year || !day) return null;
  const utc = new Date(0);
  utc.setUTCFullYear(year, month! - 1, day);
  utc.setUTCHours(hour!, minute, second);
  return utc.getUTCDate() === day ? +utc : null;
}

function typeOf(v: PyValue): string {
  if (v === null) return "NoneType";
  if (v instanceof Map) return "dict";
  if (Array.isArray(v)) return "list";
  if (typeof v === "bigint") return "int";
  if (typeof v === "number") return "float";
  if (typeof v === "boolean") return "bool";
  return "str";
}

function numeric(v: PyValue): number | bigint | null {
  if (typeof v === "boolean") return BigInt(v);
  return typeof v === "number" || typeof v === "bigint" ? v : null;
}

function compare(op: ">" | ">=" | "<", a: PyValue, b: PyValue): boolean {
  const test = (x: number | bigint | string, y: number | bigint | string) => op === ">" ? x > y : op === ">=" ? x >= y : x < y;
  const x = numeric(a), y = numeric(b);
  if (x !== null && y !== null) return test(x, y);
  if (typeof a === "string" && typeof b === "string") return test(a, b);
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const x = a[i]!, y = b[i]!;
      if (!pyEq(x, y)) return compare(op, x, y);
    }
    return test(a.length, b.length);
  }
  throw new PyUncaught("TypeError", `'${op}' not supported between instances of '${typeOf(a)}' and '${typeOf(b)}'`);
}

function scaled(v: PyValue, factor: 2 | 1.5 | 0.75 | 0.5): PyValue {
  const n = numeric(v);
  if (n !== null) {
    if (factor === 2 && typeof n === "bigint") return n * 2n;
    const float = Number(n);
    if (typeof n === "bigint" && !Number.isFinite(float)) throw new PyUncaught("OverflowError", "int too large to convert to float");
    return float * factor;
  }
  if (typeof v === "string" || Array.isArray(v)) {
    if (factor === 2) return typeof v === "string" ? v.repeat(2) : [...v, ...v];
    if (factor !== 0.5) throw new PyUncaught("TypeError", "can't multiply sequence by non-int of type 'float'");
  }
  const op = factor === 0.5 ? "/" : "*";
  const types = factor === 2 || factor === 1.5 ? `'${factor === 2 ? "int" : "float"}' and '${typeOf(v)}'` : `'${typeOf(v)}' and 'float'`;
  throw new PyUncaught("TypeError", `unsupported operand type(s) for ${op}: ${types}`);
}

export function classify(host: PyValue, limits: PyDict, now = new Date(), prev?: PyValue): PyDict {
  const reasons: string[] = [], severe: string[] = [];
  let held: PyValue[] = [];
  if (prev instanceof Map && prev.get("level") === "critical") {
    const tokens = prev.get("severe");
    if (tokens !== undefined && pyTruthy(tokens)) {
      if (typeof tokens === "string") held = Array.from(tokens);
      else if (tokens instanceof Map) held = [...tokens.keys()];
      else if (Array.isArray(tokens)) {
        const bad = tokens.find((v) => v instanceof Map || Array.isArray(v));
        if (bad) throw new PyUncaught("TypeError", `unhashable type: '${typeOf(bad)}'`);
        held = tokens;
      } else throw new PyUncaught("TypeError", `'${typeOf(tokens)}' object is not iterable`);
    }
  }
  const hit = (token: string, crossed: boolean, extreme: boolean, holds: boolean): void => {
    if (crossed) {
      reasons.push(token);
      if (extreme || (held.includes(token) && holds)) severe.push(token);
    }
  };
  if (!(host instanceof Map)) throw new PyUncaught("AttributeError", `'${typeOf(host)}' object has no attribute 'get'`);
  const load = host.get("loadPerCore") ?? null;
  const load1 = host.get("load1PerCore") ?? null;
  const max = limits.get("maxLoadPerCore") ?? null;
  if (load !== null && load1 !== null && max !== null) {
    hit("load", compare(">", load, max) && compare(">", load1, max),
      compare(">=", load, scaled(max, 2)) && compare(">=", load1, scaled(max, 2)),
      compare(">=", load, scaled(max, 1.5)) && compare(">=", load1, scaled(max, 1.5)));
  }
  for (const [token, key, limit] of [["mem", "freeMemMB", "minFreeMemMB"], ["disk", "freeDiskGB", "minFreeDiskGB"]] as const) {
    const value = host.get(key) ?? null;
    const min = limits.get(limit) ?? null;
    if (value !== null && min !== null) {
      hit(token, compare("<", value, min), compare("<", value, scaled(min, 0.5)), compare("<", value, scaled(min, 0.75)));
    }
  }
  const swap = numeric(host.get("swapUsedMB") ?? null);
  const ram = numeric(host.get("totalMemMB") ?? null);
  const free = numeric(host.get("freeMemMB") ?? null);
  if (swap !== null && ram !== null && ram > 0 && free !== null) {
    const enter = swap >= SWAP_RED * Number(ram) && free < SWAP_ENTER_FREE * Number(ram);
    const hold = held.includes("swap") && swap >= SWAP_HOLD * Number(ram) && free < SWAP_EXIT_FREE * Number(ram);
    if (enter || hold) hit("swap", true, true, true);
  }
  return dict([["level", severe.length ? "critical" : reasons.length ? "high" : "ok"], ["reasons", reasons], ["severe", severe], ["at", iso(now)], ["host", host]]);
}

const OS_CLASS: Record<string, string> = {
  "[Errno 17]": "FileExistsError", "[WinError 183]": "FileExistsError",
  "[Errno 2]": "FileNotFoundError", "[WinError 2]": "FileNotFoundError", "[WinError 3]": "FileNotFoundError",
  "[Errno 21]": "IsADirectoryError",
  "[Errno 20]": "NotADirectoryError", "[WinError 267]": "NotADirectoryError",
  "[Errno 1]": "PermissionError", "[Errno 13]": "PermissionError", "[WinError 5]": "PermissionError", "[WinError 32]": "PermissionError",
};

function openError(e: unknown, p: string, platform: string): unknown {
  if (platform === "win32") {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return new PyOSError(`[Errno 2] No such file or directory: ${pyRepr(p)}`);
    if (code === "EISDIR" || code === "EACCES" || code === "EPERM" || code === "EBUSY") return new PyOSError(`[Errno 13] Permission denied: ${pyRepr(p)}`);
    return pyFsError(e, [p], "linux");
  }
  return pyFsError(e, [p], platform);
}

export function writeState(p: string, rec: PyDict, io: PortIo, platform: string = process.platform): void {
  // FileRoot uses host paths even when probes simulate another platform.
  const pp = pyPathFor(process.platform);
  const dir = pp.dirname(pyAbspath(process.platform, io.cwd, p));
  const tmp = pp.join(dir, `${pp.basename(p)}.${randomBytes(4).toString("hex")}.tmp`);
  let phase: "mkdir" | "write" | "rename" = "mkdir";
  try {
    io.fs.mkdir(dir);
    phase = "write";
    io.fs.writeFile(tmp, pyJsonDumps(rec), { mode: 0o600 });
    phase = "rename";
    io.fs.resolve(p);
    io.fs.rename(tmp, p);
  } catch (e) {
    if (phase !== "mkdir") {
      try { io.fs.remove(tmp); } catch (cleanup) { if (isSandboxRefusal(cleanup) && !isSandboxRefusal(e)) throw cleanup; }
    }
    if (isSandboxRefusal(e)) throw e;
    throw phase === "write" ? openError(e, tmp, platform) : pyFsError(e, phase === "mkdir" ? [dir] : [tmp, p], platform);
  }
}

export function readState(p: string, sampleSeconds: bigint | number, io: { fs: Pick<PortIo["fs"], "readFile">; now: PortIo["now"] }, now = new Date(io.now())): PyDict {
  const missing = () => dict([["level", "ok"], ["reasons", ["missing"]], ["at", iso(now)], ["host", dict([])]]);
  let rec: PyValue;
  try {
    rec = pyJsonReadFile(io.fs.readFile(p));
  } catch (e) {
    if (isSandboxRefusal(e)) throw e;
    if (e instanceof ValueError || e instanceof LoneSurrogatePathError || isPyException(e)) return missing();
    throw e;
  }
  if (!(rec instanceof Map)) return missing();
  const timestamp = rec.get("at"), level = rec.get("level");
  const at = typeof timestamp === "string" ? parseAt(timestamp) : null;
  if (at === null || (level !== "ok" && level !== "high" && level !== "critical")) return missing();
  const secs = 3n * BigInt(sampleSeconds);
  if (secs < -86_399_999_913_600n || secs > 86_399_999_999_999n) {
    // CPython first converts the normalized whole days to C int, then checks the timedelta bounds.
    const days = (secs < 0n ? secs - 86_399n : secs) / 86_400n;
    throw new PyUncaught("OverflowError", days < -2_147_483_648n || days > 2_147_483_647n
      ? "Python int too large to convert to C int" : `days=${days}; must have magnitude <= 999999999`);
  }
  if (BigInt(+now - at) > secs * 1000n) return new Map(rec).set("level", "ok").set("reasons", ["stale"]);
  return rec;
}

function parser(columns = 80): Parser {
  const p = new Parser("foreman_pressure", undefined, columns);
  const sub = p.addSubparsers("cmd");
  sub.required = true;
  const s = p.addParser(sub, "sample", undefined);
  s.addOption(["--workspace"], { kind: "store", dest: "workspace", nargs: null, default: "." });
  s.addOption(["--state"], { kind: "store", dest: "state", nargs: null, required: true, default: null });
  s.addOption(["--limits"], { kind: "store", dest: "limits", nargs: null, required: true, default: null });
  s.addOption(["--fixture"], { kind: "store", dest: "fixture", nargs: null, default: null });
  const r = p.addParser(sub, "read", undefined);
  r.addOption(["--state"], { kind: "store", dest: "state", nargs: null, required: true, default: null });
  for (const command of [s, r]) command.addOption(["--sample-seconds"], { kind: "store", dest: "sample_seconds", nargs: null, type: pyIntArg, default: 30n });
  return p;
}

export function parsePressureArgs(argv: string[], columns = 80): ReturnType<Parser["parseArgs"]> {
  return parser(columns).parseArgs(argv);
}

export function pressureCommand(argv: string[]): "sample" | "read" | "other" {
  try {
    const cmd = parsePressureArgs(argv).get("cmd");
    return cmd === "sample" || cmd === "read" ? cmd : "other";
  } catch (e) {
    if (e instanceof ArgExit) return "other";
    throw e;
  }
}

async function run(argv: string[], io: PortIo, probes?: Probes): Promise<PortOutput> {
  const platform = probes?.platform ?? process.platform;
  const ns = parsePressureArgs(argv, terminalColumns({ COLUMNS: envGet(io.env, "COLUMNS", platform) }));
  const state = ns.get("state") as string;
  const seconds = ns.get("sample_seconds") as bigint;
  let rec: PyDict;
  if (ns.get("cmd") === "sample") {
    const fixture = ns.get("fixture") as string | null;
    let limits: PyValue;
    let host: PyValue;
    try {
      limits = pyJsonParse(ns.get("limits") as string);
      if (!(limits instanceof Map)) throw new ValueError("limits");
      if (fixture?.includes("\0")) throw new ValueError("embedded null byte");
      host = fixture ? pyJsonReadFile(io.fs.readFile(fixture)) : await sample(ns.get("workspace") as string, io, probes);
    } catch (e) {
      if (isSandboxRefusal(e)) throw e;
      // Built-in open() uses errno (including on Windows), not WinError.
      const err = fixture ? openError(e, fixture, platform) : e;
      if (!(err instanceof ValueError || err instanceof PyUnicodeDecodeError || err instanceof PyOSError || (err instanceof PyUncaught && err.type === "UnicodeEncodeError"))) throw err;
      return { exit: 2, stdout: "", stderr: `foreman_pressure: ${err.message}\n` };
    }
    if (io.signal?.aborted) return { exit: 0, stdout: "", stderr: "" };
    const now = new Date(io.now());
    rec = classify(host, limits, now, readState(state, seconds, io, now));
    writeState(state, rec, io, platform);
  } else {
    rec = readState(state, seconds, io);
  }
  return { exit: 0, stdout: `${pyJsonDumps(rec)}\n`, stderr: "" };
}

export async function main(argv: string[], io: PortIo, probes?: Probes): Promise<PortOutput> {
  const platform = probes?.platform ?? process.platform;
  let result: PortOutput;
  try {
    result = await run(argv, io, probes);
  } catch (e) {
    if (isSandboxRefusal(e)) throw e;
    const filename = (e as NodeJS.ErrnoException | undefined)?.path;
    const err = pyFsError(e, typeof filename === "string" ? [filename] : [], platform);
    if (err instanceof ArgExit) result = { exit: err.code, stdout: err.stdout, stderr: err.stderr };
    else if (err instanceof PyUncaught || err instanceof PyOSError) {
      const type = err instanceof PyUncaught ? err.type : OS_CLASS[err.message.split("]", 1)[0] + "]"] ?? "OSError";
      result = { exit: 1, stdout: "", stderr: `${type}: ${err.message}\n` };
    }
    else throw e;
  }
  return pyOutput(result, platform, [], Boolean(io.stdoutSurrogateEscape));
}
