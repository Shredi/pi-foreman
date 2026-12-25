// Temporary TS twin of scripts/foreman_update_check.py (step 12).
import * as os from "node:os";
import * as path from "node:path";
import { askSource, commitsText, githubGet, releasesText, sourceBudget, type Budget, type Get, type SourceResult } from "./forksource.ts";
import { pyAbspath, pyJoin, pyPathFor, pyPurePath } from "./pypath.ts";
import { envGet, isPyException, isSandboxRefusal, pyChildText, pyFsError, pyOutput } from "./hookio.ts";
import { ArgExit, Parser, terminalColumns } from "./ledgerargs.ts";
import { LoneSurrogatePathError, type PortIo, type PortOutput } from "./paritykit.ts";
import { dict, isDict, pyJsonDumps, pyJsonParse, pyJsonReadFile, pyStr, pyTruthy, ValueError, type PyDict, type PyValue } from "./pyjson.ts";
import { DECIMAL_DIGIT_CLASS, decodeUtf8Strict, pyIntOfDigits, pyIntParse, PyOSError, pyOSError, pyRepr, pyStrip, PyUncaught, PyUnicodeDecodeError } from "./pytext.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const DESCRIPTION = "Report newer versions of the pinned packages (stdlib, 3.13+). Changes nothing.";
export const REGISTRY = "https://registry.npmjs.org/";
export const TIMEOUT = 10;
export const FOOTER = "Nothing was changed. To update, update the package (pi update git:github.com/Shredi/pi-foreman) and run foreman setup. A pinned install (@<tag>) is not moved by pi update: move the pin by hand (pi remove and pi install with the new tag).";
export const UNPINNED = [dict([["name", "pi-claude-bridge"], ["notes", "https://github.com/elidickinson/pi-claude-bridge/tree/v{version}"]])];

// CPython 3.13 str.isdigit() minus str.isdecimal(). These characters pass isdigit(), but int() raises ValueError on them.
const NON_DECIMAL_DIGITS = "\\u00b2-\\u00b3\\u00b9\\u1369-\\u1371\\u19da\\u2070\\u2074-\\u2079\\u2080-\\u2089\\u2460-\\u2468\\u2474-\\u247c\\u2488-\\u2490\\u24ea\\u24f5-\\u24fd\\u24ff\\u2776-\\u277e\\u2780-\\u2788\\u278a-\\u2792\\u{10a40}-\\u{10a43}\\u{10e60}-\\u{10e68}\\u{11052}-\\u{1105a}\\u{1f100}-\\u{1f10a}";
const DIGITS = new RegExp(`^[${DECIMAL_DIGIT_CLASS}${NON_DECIMAL_DIGITS}]+(?![\\s\\S])`, "u");
const NOT_DECIMAL = new RegExp(`[${NON_DECIMAL_DIGITS}]`, "u");
const STABLE = new RegExp(`^[${DECIMAL_DIGIT_CLASS}]+\\.[${DECIMAL_DIGIT_CLASS}]+\\.[${DECIMAL_DIGIT_CLASS}]+(?![\\s\\S])`, "u");

export function vkey(v: string): bigint[] {
  const parts = v.split("-", 1)[0]!.split(/[.+-]/).map((part) => {
    if (!DIGITS.test(part)) return 0n;
    if (NOT_DECIMAL.test(part)) {
      // int() formats the rejected input with %.200R (a code-point limit on repr).
      const repr = Array.from(pyRepr(part)).slice(0, 200).join("");
      throw new PyUncaught("ValueError", `invalid literal for int() with base 10: ${repr}`);
    }
    return pyIntParse(part) ?? pyIntOfDigits(part);
  });
  return [...parts, v.includes("-") ? 0n : 1n];
}

export const isStable = (v: string): boolean => STABLE.test(v);

function compareKeys(a: bigint[], b: bigint[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i]! < b[i]!) return -1;
    if (a[i]! > b[i]!) return 1;
  }
  return a.length - b.length;
}

function encodePkg(name: string): string {
  try {
    return encodeURIComponent(name).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).replace(/%40/g, "@");
  } catch (e) {
    if (e instanceof URIError) throw new PyUncaught("UnicodeEncodeError", e.message);
    throw e;
  }
}

class RegistryHttpError extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`HTTP ${code}`);
    this.code = code;
  }
}

function transportError(e: unknown, signal: AbortSignal, body = false): PyUncaught {
  if (isSandboxRefusal(e)) throw e;
  if (signal.aborted || (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError"))) {
    return new PyUncaught("TimeoutError", "timed out");
  }
  const cause = (e instanceof Error ? e.cause : undefined) as NodeJS.ErrnoException | undefined;
  // Fetch wraps the status-line failure. Node 26 can omit Node 22's parser code; both expose an assertion for status codes below 100.
  const badStatus = cause?.code === "HPE_INVALID_CONSTANT" || cause?.code === "HPE_INVALID_STATUS"
    || (cause?.name === "HTTPParserError" && /\((?:Expected HTTP\/|Expected space after version|Invalid status code)/.test(cause.message))
    || (cause?.code === "ERR_ASSERTION" && cause.message.trimEnd().endsWith("\n  assert(statusCode >= 100)"));
  let type = body ? "IncompleteRead" : "URLError";
  if (cause?.code === "ECONNRESET" && cause.syscall === "read") type = "ConnectionResetError";
  else if (!body && cause?.code === "UND_ERR_SOCKET" && cause.message === "other side closed") type = "RemoteDisconnected";
  else if (!body && badStatus) type = "BadStatusLine";
  return new PyUncaught(type, e instanceof Error ? e.message : String(e));
}

export async function fetchRegistry(name: string, io: PortIo): Promise<PyValue> {
  if (typeof name !== "string") throw new PyUncaught("TypeError", "quote_from_bytes() expected bytes");
  const url = REGISTRY + encodePkg(name);
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), TIMEOUT * 1000);
  };
  let text: string;
  try {
    let response: Response;
    try {
      reset();
      response = await io.fetch(url, { headers: { Accept: "application/json" }, signal });
      signal.throwIfAborted();
      reset();
    } catch (e) {
      throw transportError(e, signal);
    }
    if (!response.ok) {
      if (response.body) await response.body.cancel();
      throw new RegistryHttpError(response.status);
    }
    if (!response.body) {
      try {
        text = await response.text();
        signal.throwIfAborted();
      } catch (e) {
        throw transportError(e, signal, true);
      }
    } else {
      const chunks: Uint8Array[] = [];
      const reader = response.body.getReader();
      const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        while (true) {
          const { done, value } = await reader.read();
          signal.throwIfAborted();
          if (done) break;
          chunks.push(value);
          reset();
        }
      } catch (e) {
        if (!signal.aborted) cancel();
        throw transportError(e, signal, true);
      } finally {
        signal.removeEventListener("abort", cancel);
        reader.releaseLock();
      }
      text = decodeUtf8Strict(Buffer.concat(chunks));
    }
  } finally {
    clearTimeout(timer);
  }
  return pyJsonParse(text);
}

function pyType(v: PyValue): string {
  if (v === null) return "NoneType";
  if (isDict(v)) return "dict";
  if (Array.isArray(v)) return "list";
  return { boolean: "bool", bigint: "int", number: "float", string: "str" }[typeof v as "boolean" | "bigint" | "number" | "string"];
}

const noGet: Get = async () => { throw new Error("no GitHub access given"); };
export async function check(entry: PyDict, fetcher: (name: string) => PyValue | Promise<PyValue>, get: Get = noGet, budget: Budget = sourceBudget()): Promise<PyDict> {
  if (!entry.has("name")) throw new PyUncaught("KeyError", "'name'");
  const name = entry.get("name")!;
  const pinned = entry.get("version") ?? null;
  const tmpl = entry.get("notes") ?? null;
  const row = dict([["name", name], ["pinned", pinned], ["latest", null], ["newer", []], ["notes", null], ["error", null]]);
  if (typeof pinned === "string" && ["github:", "git+https://", "git+ssh://"].some((prefix) => pinned.startsWith(prefix))) {
    row.set("fork", true);
    const at = pinned.indexOf("#");
    const source = await askSource(at < 0 ? pinned : pinned.slice(0, at), at < 0 ? "" : pinned.slice(at + 1), get, budget);
    row.set("source", pyJsonParse(JSON.stringify(source)));
    return row;
  }
  let doc: PyValue;
  try {
    doc = await fetcher(name as string);
  } catch (e) {
    if (isSandboxRefusal(e)) throw e;
    const code = (e as { code?: string | number } | null)?.code;
    const type = e instanceof PyUncaught ? e.type : e instanceof PyUnicodeDecodeError ? "UnicodeDecodeError" : e instanceof Error ? e.constructor.name : "Exception";
    row.set("error", code ? `HTTP ${code}` : `registry unreachable (${type})`);
    return row;
  }
  const tags = isDict(doc) ? doc.get("dist-tags") : null;
  const latest = isDict(tags) ? tags.get("latest") : null;
  if (!isDict(doc) || typeof latest !== "string") {
    row.set("error", "no latest version in the registry answer");
    return row;
  }
  row.set("latest", latest);
  const time = doc.get("time");
  const times = isDict(time) ? time : dict([]);
  const versions = doc.get("versions");
  if (pyTruthy(pinned)) {
    const newer: [string, bigint[]][] = [];
    for (const v of (isDict(versions) && versions.size ? versions : times).keys()) {
      if (!isStable(v)) continue;
      const key = vkey(v);
      if (typeof pinned !== "string") throw new PyUncaught("AttributeError", `'${pyType(pinned)}' object has no attribute 'split'`);
      if (compareKeys(key, vkey(pinned)) > 0) newer.push([v, key]);
    }
    newer.sort((a, b) => compareKeys(a[1], b[1]));
    row.set("newer", newer.map(([v]) => dict([["version", v], ["published", Array.from(pyStr(times.has(v) ? times.get(v)! : "")).slice(0, 10).join("") || null]])));
  }
  if (pyTruthy(tmpl)) {
    if (typeof tmpl !== "string") throw new PyUncaught("AttributeError", `'${pyType(tmpl)}' object has no attribute 'replace'`);
    row.set("notes", tmpl.replaceAll("{version}", () => latest));
  }
  return row;
}

export function entries(lock: PyDict): PyDict[] {
  const out: PyDict[] = [];
  const pi = lock.get("pi");
  if (isDict(pi) && pyTruthy(pi.get("name"))) out.push(pi);
  const packages = lock.get("packages");
  if (Array.isArray(packages)) {
    for (const p of packages) if (isDict(p) && p.get("mode") !== "local" && pyTruthy(p.get("name"))) out.push(p);
  } else if (packages !== undefined && pyTruthy(packages) && typeof packages !== "string" && !isDict(packages)) {
    throw new PyUncaught("TypeError", `'${pyType(packages)}' object is not iterable`);
  }
  return out;
}

interface HarnessId { version: string | null; commit: string | null }

const isValueError = (e: unknown): boolean => e instanceof ValueError || e instanceof PyUnicodeDecodeError
  || (e instanceof PyUncaught && (e.type === "ValueError" || e.type === "UnicodeEncodeError"));
const isReadError = (e: unknown): boolean => isValueError(e) || e instanceof LoneSurrogatePathError || (!(e instanceof PyUncaught) && isPyException(e));

export async function harnessId(pkgRoot: string, io: PortIo): Promise<HarnessId> {
  let version = null;
  let commit = null;
  try {
    const pkg = pyJsonReadFile(io.fs.readFile(pyPurePath(process.platform, pkgRoot, "package.json")));
    const v = isDict(pkg) ? pkg.get("version") : null;
    if (typeof v === "string" && v) version = v;
  } catch (e) {
    if (isSandboxRefusal(e) || !isReadError(e)) throw e;
  }
  try {
    const r = await io.spawn("git", ["-C", pkgRoot, "rev-parse", "HEAD"], { cwd: io.cwd, env: io.env, timeoutMs: 3000 });
    if (!r.error && !r.timedOut) {
      // communicate() decodes stdout first, then stderr, even on a nonzero exit.
      const c = pyStrip(pyChildText(r.rawStdout ?? r.stdout));
      pyChildText(r.rawStderr ?? r.stderr);
      if (r.code === 0 && /^[0-9a-f]{7,64}$/.test(c)) commit = c;
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    const osError = e instanceof PyOSError || (code !== undefined && Object.hasOwn(os.constants.errno, code));
    const subprocessError = e instanceof PyUncaught && ["SubprocessError", "CalledProcessError", "TimeoutExpired"].includes(e.type);
    if (!osError && !subprocessError) throw e;
  }
  return { version, commit };
}

export function pidAlive(pid: number, platform: NodeJS.Platform = process.platform, probe: (pid: number, signal: number) => boolean = (p, sig) => process.kill(p, sig)): boolean {
  if (pid <= 0) return false;
  if (pid > 0x7fff_ffff) return platform !== "win32";
  try {
    // Unlike Python os.kill on Windows, libuv's signal 0 checks the process handle without sending a signal.
    return probe(pid, 0);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM" || code === "EACCES" || (platform !== "win32" && code === "ERR_INVALID_ARG_TYPE");
  }
}

export function agentDirFlag(agentDir: string, home = os.homedir(), cwd = process.cwd()): string {
  const platform = process.platform;
  const defaultDir = pyJoin(platform, home, ".pi", "agent");
  if (!agentDir || pyAbspath(platform, cwd, agentDir) === pyAbspath(platform, cwd, defaultDir)) return "";
  return ` --agent-dir '${agentDir.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/'/g, "'\\''")}'`;
}

function homeOf(io: PortIo, platform: NodeJS.Platform): string {
  const home = pyPathFor(platform).expanduser("~", io.env);
  return home === "~" ? os.homedir() : home;
}

// datetime.fromisoformat accepts calendar and ISO week dates, basic forms, and any single separator before the time.
const ISO_DATE = /^(\d{4})(?:(-?)(\d{2})\2(\d{2})|(-?)W(\d{2})(?:\5([1-7]))?)/;
const ISO_TIME = /^(\d{2})(?:(:?)(\d{2})(?:\2(\d{2}))?)?(?:[.,](\d+))?$/;

function isoTime(text: string): [number, number, number, number] | null {
  const m = ISO_TIME.exec(text);
  if (!m || m[0] !== text) return null;
  return [Number(m[1]), Number(m[3] ?? 0), Number(m[4] ?? 0), Number((m[5] ?? "").slice(0, 6).padEnd(6, "0")) / 1000];
}

function utcDate(year: number, month: number, day: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date;
}

function heartbeatAt(text: string): number {
  text = text.replaceAll("Z", "+00:00");
  const m = ISO_DATE.exec(text);
  if (!m || m[1] === "0000") return NaN;
  const year = Number(m[1]);
  let date: Date;
  if (m[6]) {
    const week = Number(m[6]);
    const jan4 = utcDate(year, 1, 4);
    const monday = 4 - ((jan4.getUTCDay() + 6) % 7);
    const dec28 = utcDate(year, 12, 28);
    if (week < 1 || week > Math.ceil((dec28.getTime() - utcDate(year, 1, monday).getTime() + 86_400_000) / (7 * 86_400_000))) return NaN;
    date = utcDate(year, 1, monday + (week - 1) * 7 + Number(m[7] ?? 1) - 1);
  } else {
    date = utcDate(year, Number(m[3]), Number(m[4]));
    if (date.getUTCMonth() + 1 !== Number(m[3]) || date.getUTCDate() !== Number(m[4])) return NaN;
  }
  if (date.getUTCFullYear() > 9999) return NaN;
  const tail = Array.from(text.slice(m[0].length));
  if (tail.length === 1) return NaN;
  const time = tail.slice(1).join("");
  const zoneAt = time.search(/[+-]/);
  const clock = isoTime((zoneAt < 0 ? time : time.slice(0, zoneAt)) || (tail.length === 0 ? "00" : ""));
  if (!clock || clock[0] > 23 || clock[1] > 59 || clock[2] > 59) return NaN;
  if (zoneAt >= 0) {
    const zone = isoTime(time.slice(zoneAt + 1));
    if (!zone) return NaN;
    const ms = ((zone[0] * 60 + zone[1]) * 60 + zone[2]) * 1000;
    if (ms + zone[3] >= 86_400_000) return NaN;
    date.setUTCHours(clock[0], clock[1], clock[2], 0);
    return date.getTime() + clock[3] - (time[zoneAt] === "+" ? 1 : -1) * (ms === 0 ? 0 : ms + zone[3]);
  }
  const local = new Date(0);
  local.setFullYear(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  local.setHours(clock[0], clock[1], clock[2], 0);
  return local.getTime() + clock[3];
}

function codePointOrder(a: string, b: string): number {
  const aa = Array.from(a, (c) => c.codePointAt(0)!);
  const bb = Array.from(b, (c) => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(aa.length, bb.length); i++) if (aa[i] !== bb[i]) return aa[i]! - bb[i]!;
  return aa.length - bb.length;
}

export function olderSessions(agentDir: string, current: HarnessId, io: PortIo, opts: {
  now?: number; alive?: (pid: number) => boolean; me?: number; platform?: NodeJS.Platform;
} = {}): PyDict[] {
  const { now = io.now(), me = process.pid, platform = process.platform, alive = (pid) => pidAlive(pid, platform) } = opts;
  const live = pyPurePath(process.platform, agentDir, "pi-foreman", "state", "live");
  const out: PyDict[] = [];
  let names: string[];
  try { names = io.fs.readdir(live).filter((n) => n.endsWith(".json")).sort(codePointOrder); }
  catch (e) {
    const err = pyFsError(e, [live], platform);
    if (isSandboxRefusal(err) || err instanceof PyUncaught || (!(err instanceof LoneSurrogatePathError) && !isPyException(err))) throw err;
    return out;
  }
  for (const name of names) {
    let rec: PyValue;
    try { rec = pyJsonReadFile(io.fs.readFile(pyPurePath(process.platform, live, name))); }
    catch (e) {
      if (isSandboxRefusal(e) || !isReadError(e)) throw e;
      continue;
    }
    if (!isDict(rec)) continue;
    const sessionId = rec.get("sessionId");
    const rawPid = rec.get("pid");
    const beat = heartbeatAt(pyStr(rec.get("heartbeatAt") ?? null));
    if (typeof sessionId !== "string" || (typeof rawPid !== "bigint" && typeof rawPid !== "boolean") || !Number.isFinite(beat)) continue;
    const pidBig = typeof rawPid === "boolean" ? (rawPid ? 1n : 0n) : rawPid;
    if (pidBig === BigInt(me) || pidBig <= 0n || now - beat > 90_000 || rec.get("state") === "done") continue;
    if (!(pidBig > 0x7fff_ffffn ? platform !== "win32" : alive(Number(pidBig)))) continue;
    const h = rec.get("harness");
    if (isDict(h) && (h.get("version") ?? null) === current.version && (h.get("commit") ?? null) === current.commit) continue;
    const l = rec.get("label");
    const c = rec.get("cwd");
    const label = typeof l === "string" ? l : null;
    const cwd = typeof c === "string" ? c : "";
    const restart = label && typeof rec.get("parentIntercom") === "string" ? `foreman session restart ${label}`
      : `quit it (/quit), then in ${cwd}: pi --session ${sessionId}${agentDirFlag(agentDir, homeOf(io, process.platform), io.cwd)}`;
    out.push(dict([["sessionId", sessionId], ["label", label], ["cwd", cwd], ["pid", rawPid], ["restart", restart]]));
  }
  return out;
}

export function olderLines(sessions: PyDict[]): string[] {
  const k = sessions.length;
  return k === 0 ? [] : [
    `${k} running session${k === 1 ? "" : "s"} still run${k === 1 ? "s" : ""} older pi-foreman code (an update does not reach a running session); restart ${k === 1 ? "it" : "each"}:`,
    ...sessions.map((s) => `  ${pyStr(s.get("label") || s.get("sessionId")!)}: ${pyStr(s.get("restart")!)}`),
  ];
}

function sourceLines(name: string, s: SourceResult): string[] {
  const pin = s.commit?.slice(0, 8);
  const first = s.repo ? `${name}: fork pin ${pin} of ${s.fork}, source ${s.repo}` : s.fork && pin ? `${name}: git pin ${pin} of ${s.fork}` : `${name}: git pin`;
  if (s.error) return [first, `  source not checked (${s.error})`];
  const lines = [first, `  ${commitsText(s)}${s.newCommits ? `: ${s.url}` : ""}`, `  ${releasesText(s)}`];
  return s.newCommits || s.releases.length ? [...lines, "  to take them, see docs/install.md"] : lines;
}

export function render(rows: PyDict[]): string {
  const lines: string[] = [];
  for (const row of rows) {
    const name = pyStr(row.get("name")!);
    const pinned = row.get("pinned") ?? null;
    const latest = row.get("latest") ?? null;
    const error = row.get("error") ?? null;
    const notes = row.get("notes");
    if (row.get("fork")) lines.push(...sourceLines(name, JSON.parse(pyJsonDumps(row.get("source")!)) as SourceResult));
    else if (pyTruthy(error)) lines.push(`${name}: could not check (${pyStr(error)})`);
    else {
      if (pyTruthy(pinned) && typeof pinned !== "string") throw new PyUncaught("TypeError", `can only concatenate str (not "${pyType(pinned)}") to str`);
      const isPinned = pyTruthy(pinned);
      lines.push(`${name}: ${isPinned ? `pinned ${pyStr(pinned)}` : "not pinned"}, latest ${pyStr(latest)}`);
      const newer = row.get("newer") as PyDict[];
      if (newer.length) lines.push(`  ${newer.length} newer: ${newer.length > 5 ? "... " : ""}${newer.slice(-5).map((v) => `${pyStr(v.get("version")!)} (${pyStr(v.get("published") || "?")})`).join(", ")}`);
      else if (isPinned) lines.push("  up to date");
      if (typeof notes === "string" && notes) lines.push(`  notes: ${notes}`);
    }
  }
  return [...lines, FOOTER].join("\n");
}

export function parseUpdateArgs(argv: string[], pkgRoot = ROOT, columns = 80): ReturnType<Parser["parseArgs"]> {
  const p = new Parser("foreman_update_check.py", DESCRIPTION, columns);
  p.addOption(["--lock"], { kind: "store", dest: "lock", nargs: null, default: pyPurePath(process.platform, pkgRoot, "packages.lock.json") });
  p.addOption(["--json"], { kind: "storeTrue", dest: "json", nargs: 0, default: false });
  return p.parseArgs(argv);
}

export function updateCheckOp(argv: string[]): "text" | "json" {
  try { return parseUpdateArgs(argv).get("json") ? "json" : "text"; }
  catch (e) {
    if (!(e instanceof ArgExit)) throw e;
    return "text";
  }
}

async function run(argv: string[], io: PortIo): Promise<PortOutput> {
  const platform = process.platform;
  const pkgRoot = io.packageRoot ?? ROOT;
  const ns = parseUpdateArgs(argv, pkgRoot, terminalColumns({ COLUMNS: envGet(io.env, "COLUMNS", platform) }));
  const filename = ns.get("lock") as string;
  let lock: PyValue;
  try {
    if (filename.includes("\0")) throw new ValueError("embedded null byte");
    lock = pyJsonReadFile(io.fs.readFile(pyPurePath(platform, filename)));
    if (!isDict(lock)) throw new ValueError("not an object");
  } catch (e) {
    if (isSandboxRefusal(e)) throw e;
    // Path.read_text uses Python's built-in open(), whose Windows errors also use POSIX errno strings.
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    const err = platform === "win32" ? (code === "EISDIR" ? new PyOSError("[Errno 13] Permission denied") : pyOSError(e, [], "linux")) : pyFsError(e, [], platform);
    if (!(err instanceof PyOSError) && !isValueError(err)) throw err;
    const message = (err as Error).message.replace(/^\[Errno \d+\] /, "");
    return pyOutput({ exit: 2, stdout: "", stderr: `cannot read ${filename}: ${message}\n` }, platform, [], Boolean(io.stdoutSurrogateEscape));
  }
  const pinned = entries(lock);
  const names = new Set<PyValue>(pinned.map((e) => {
    const name = e.get("name")!;
    if (isDict(name) || Array.isArray(name)) throw new PyUncaught("TypeError", `unhashable type: '${pyType(name)}'`);
    return name;
  }));
  const get = githubGet((url, init) => io.fetch(url, init));
  const budget = sourceBudget(() => io.now());
  const rows: PyDict[] = [];
  for (const entry of [...pinned, ...UNPINNED.filter((e) => !names.has(e.get("name")!))]) rows.push(await check(entry, (name) => fetchRegistry(name, io), get, budget));
  const agentDir = envGet(io.env, "PI_CODING_AGENT_DIR", platform) || pyPurePath(platform, homeOf(io, platform), ".pi", "agent");
  const older = olderSessions(agentDir, await harnessId(pkgRoot, io), io, { me: -1 });
  if (ns.get("json")) {
    const text = pyJsonDumps(dict([["packages", rows], ["note", FOOTER], ["olderSessions", older]]), { indent: 2 });
    return pyOutput({ exit: 0, stdout: `${text}\n`, stderr: "" }, platform, [], Boolean(io.stdoutSurrogateEscape));
  }
  return pyOutput({ exit: 0, stdout: `${render(rows)}\n`, stderr: "" }, platform, olderLines(older).map((line) => `${line}\n`), Boolean(io.stdoutSurrogateEscape));
}

export async function main(argv: string[], io: PortIo): Promise<PortOutput> {
  try { return await run(argv, io); }
  catch (e) {
    const platform = process.platform;
    if (e instanceof ArgExit) return pyOutput({ exit: e.code, stdout: e.stdout, stderr: e.stderr }, platform, [], Boolean(io.stdoutSurrogateEscape));
    if (e instanceof PyUncaught || e instanceof PyUnicodeDecodeError) {
      const type = e instanceof PyUncaught ? e.type : "UnicodeDecodeError";
      return pyOutput({ exit: 1, stdout: "", stderr: `${type}: ${e.message}\n` }, platform, [], Boolean(io.stdoutSurrogateEscape));
    }
    throw e;
  }
}
