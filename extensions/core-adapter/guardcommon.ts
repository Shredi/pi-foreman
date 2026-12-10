// What ledger_guard_spawn.py and ledger_guard_stop.py hold twice, once (step 06 of the ts move): the metrics line, the temp dir, the session marker (read, bound
// ledger, rewrite), the live-ledger search from the working directory up, the plain-mode and plugin-install switches. The two Python scripts are standalone and
// carry copies; the copies are line for line the same (checked while porting), so one module serves both ports. All outside access goes through `ctx` (the file
// root, env, cwd, clock, stdin); the file metadata the kit lacks comes from guardfs.ts (sandbox-checked). Temporary migration code (removed with the Python scripts).
import * as path from "node:path";
import type { FileRoot } from "./paritykit.ts";
import { appendBytes, exists, isFile, makedirs, mtime, passwdHome, readable, readBytes, readdir, realpath } from "./guardfs.ts";
import { probeDir } from "./ledgercore.ts";
import { gettempdir, isLiveLedgerName, sessionMarkerPath } from "./ledgerrules.ts";
import { dict, isDict, pyDumps, pyJsonModel, pyStr, pyTruthy, type PyDict, type PyVal } from "./pyjson.ts";
import { decodeUtf8Strict, pyStrip } from "./pytext.ts";

/** What a guard port needs from `io`. */
export interface GuardCtx {
  fs: FileRoot;
  env: Record<string, string>;
  cwd: string;
  /** Milliseconds since the epoch (the kit's clock); Python's `time.time()` is this over 1000. */
  now(): number;
  platform?: string;
}

/** The result of a hook run: what the script printed and its exit code (always 0). */
export interface GuardResult {
  exit: number;
  stdout: string;
  stderr: string;
}

const ALNUM = /^[\p{L}\p{N}]$/u;
const WORKFLOW = ".workflow";

/** `"".join(c for c in str(x) if c.isalnum() or c in "-_")`. */
export const safeId = (sessionId: PyVal): string => Array.from(pyStr(sessionId)).filter((c) => ALNUM.test(c) || c === "-" || c === "_").join("");

/** `os.path.basename` (POSIX: the text after the last "/"; Windows: after the last "/" or "\" and a drive). */
export function basename(p: string, platform: string = process.platform): string {
  if (platform === "win32") return p.replace(/^[A-Za-z]:/, "").split(/[\\/]/).pop() ?? "";
  return p.slice(p.lastIndexOf("/") + 1);
}

/** The state of one guard run: the context, the temp dir (found once, like `tempfile.gettempdir()` caches it) and the helpers below. */
/** An unpaired UTF-16 code unit in U+D800-U+DFFF (a pair is one character in u mode). */
const LONE_SURROGATE = /\p{Surrogate}/u;

export class Guard {
  readonly ctx: GuardCtx;
  readonly platform: string;
  private tmp: string | undefined;

  constructor(ctx: GuardCtx) {
    this.ctx = ctx;
    this.platform = ctx.platform ?? process.platform;
  }

  get fs(): FileRoot {
    return this.ctx.fs;
  }

  /** `time.time()`. */
  nowSec(): number {
    return this.ctx.now() / 1000;
  }

  /** `round(time.time(), 3)`. */
  stamp(): number {
    return Number(this.nowSec().toFixed(3));
  }

  /** `os.environ.get(name)`; undefined when unset. */
  env(name: string): string | undefined {
    return this.ctx.env[name];
  }

  /** `(os.environ.get(name) or "").strip()`. */
  envStrip(name: string): string {
    return pyStrip(this.env(name) || "");
  }

  /** `tempfile.gettempdir()`: found once per run; throws when no candidate is usable. */
  tempdir(): string {
    this.tmp ??= gettempdir(this.ctx.env, this.ctx.cwd, (d) => probeDir(this.fs, d), this.platform);
    return this.tmp;
  }

  /** `os.path.join` of two parts (POSIX: no normalising). */
  join(a: string, b: string): string {
    if (this.platform === "win32") return path.win32.join(a, b);
    return b.startsWith("/") || a === "" ? b : a.endsWith("/") ? a + b : `${a}/${b}`;
  }

  /** `os.path.expanduser` for `~` and `~/x`: HOME (USERPROFILE on Windows); a missing HOME asks the passwd entry (POSIX); `~user` keeps the text. */
  expanduser(p: string): string {
    if (!p.startsWith("~")) return p;
    const sep = this.platform === "win32" ? /[\\/]/ : /\//;
    const m = sep.exec(p.slice(1));
    const i = m ? m.index + 1 : p.length;
    if (i !== 1) return p;
    let home = this.platform === "win32" ? (this.env("USERPROFILE") ?? undefined) : this.env("HOME");
    if (home === undefined && this.platform !== "win32") home = passwdHome() ?? undefined;
    if (home === undefined) return p;
    const userhome = this.platform === "win32" ? home.replace(/[\\/]+$/, "") : home.replace(/\/+$/, "");
    return userhome + p.slice(i) || (this.platform === "win32" ? "\\" : "/");
  }

  /** A text file as Python's `open(p, encoding="utf-8", errors=...)` reads it: universal newlines; `strict` throws on a bad byte, `replace` keeps U+FFFD. */
  readText(p: string, errors: "strict" | "replace"): string {
    const buf = readBytes(this.fs, p);
    const text = errors === "strict" ? decodeUtf8Strict(buf) : buf.toString("utf8");
    return text.replace(/\r\n?/g, "\n");
  }

  /** `json.load(f)` of a file: a thrown error is Python's exception. */
  readJson(p: string): PyVal {
    return pyJsonModel(this.readText(p, "strict"));
  }

  /** `_metric`: append one event line to the metrics file, best effort (never throws). */
  metric(event: string, sessionId: PyVal | undefined, extra: [string, PyVal][] = []): void {
    if (this.envStrip("FABLE_ORCH_METRICS") === "0") return;
    try {
      const fromEnv = this.expanduser(this.envStrip("FABLE_ORCH_METRICS_DIR"));
      const d = fromEnv || this.join(this.join(this.expanduser("~"), ".claude"), "fable-orch");
      makedirs(this.fs, d);
      const rec: [string, PyVal][] = [["ts", this.stamp()], ["event", event]];
      if (sessionId !== undefined && pyTruthy(sessionId)) rec.push(["session", Array.from(pyStr(sessionId)).slice(0, 8).join("")]);
      const map = dict(rec);
      for (const [k, v] of extra) map.set(k, v);
      const harness = this.envStrip("FABLE_ORCH_HARNESS");
      if (harness) map.set("harness", harness);
      const file = this.join(d, "metrics.jsonl");
      // Python's text-mode "a" writes os.linesep: CRLF on a Windows host (the real OS, not the simulated `platform`)
      const line = Buffer.from(`${pyDumps(map)}${process.platform === "win32" ? "\r\n" : "\n"}`, "utf8");
      appendBytes(this.fs, file, line);
    } catch {
      // best effort
    }
  }

  /** `_plugin_install`: CLAUDE_PLUGIN_ROOT set, or FABLE_ORCH_SESSION_BINDING=1. */
  pluginInstall(): boolean {
    return Boolean(this.envStrip("CLAUDE_PLUGIN_ROOT")) || this.envStrip("FABLE_ORCH_SESSION_BINDING") === "1";
  }

  /** `plain_mode`: FABLE_ORCH_MODE=plain (case-insensitive). */
  plainMode(): boolean {
    return this.envStrip("FABLE_ORCH_MODE").toLowerCase() === "plain";
  }

  /** The path of this session's marker (`fable-orch-model-<id>.json` in the temp dir); null without a session id. */
  markerFile(sessionId: PyVal | undefined): string | null {
    if (sessionId === undefined || !pyTruthy(sessionId)) return null;
    return sessionMarkerPath(pyStr(sessionId), () => this.tempdir());
  }

  /** `_tmp_json(prefix, session_id)`: `<prefix>-<id>.json` in the temp dir; null without a session id. */
  tmpJson(prefix: string, sessionId: PyVal | undefined): string | null {
    if (sessionId === undefined || !pyTruthy(sessionId)) return null;
    return this.join(this.tempdir(), `${prefix}-${safeId(sessionId)}.json`);
  }

  /** `_marker_dict`: the marker as a dict; null when there is no marker file; `{}` for a present but unreadable or non-dict one. */
  markerDict(sessionId: PyVal | undefined): PyDict | null {
    const cache = this.markerFile(sessionId);
    if (cache === null) return null;
    if (!isFile(this.fs, cache)) return null;
    try {
      const d = this.readJson(cache);
      return isDict(d) ? d : new Map();
    } catch {
      return new Map();
    }
  }

  /** `_write_marker_dict`: tmp file then rename, best effort. */
  writeMarkerDict(sessionId: PyVal | undefined, marker: PyDict): void {
    const cache = this.markerFile(sessionId);
    if (cache === null) return;
    try {
      const tmp = `${cache}.${process.pid}.tmp.json`;
      this.fs.writeFile(tmp, pyDumps(marker));
      this.fs.rename(tmp, cache);
    } catch {
      // best effort
    }
  }

  /** `_bound_ledger`: the ledger the marker names while it is a live-named file that exists; else the binding is dropped and null returned. */
  boundLedger(sessionId: PyVal | undefined): string | null {
    const marker = this.markerDict(sessionId);
    if (marker === null) return null;
    const ledger = marker.get("ledger");
    if (typeof ledger !== "string" || !ledger) return null;
    if (isLiveLedgerName(basename(ledger, this.platform)) && isFile(this.fs, ledger)) return ledger;
    marker.delete("ledger");
    this.writeMarkerDict(sessionId, marker);
    return null;
  }

  /**
   * Stricter than Python (ledger item 10): the payload `cwd` or the ledger path of the session marker holds an unpaired surrogate (U+D800-U+DFFF). Checked on these two
   * entry texts before they reach guardfs, which carries its own surrogateescape strings (U+DC80-U+DCFF) for disk names. Returns the plain reason, or null.
   */
  loneSurrogateReason(data: PyDict): string | null {
    const cwd = data.get("cwd");
    if (typeof cwd === "string" && LONE_SURROGATE.test(cwd)) return "ledger guard: the working folder path holds an unpaired surrogate; refusing";
    const marker = this.markerDict(data.get("session_id"));
    const ledger = marker === null ? undefined : marker.get("ledger");
    if (typeof ledger === "string" && LONE_SURROGATE.test(ledger)) return "ledger guard: the ledger path in the session marker holds an unpaired surrogate; refusing";
    return null;
  }

  /** `active_ledger_in`: the most recently modified readable live ledger in `<dir>/.workflow`, or null. */
  activeLedgerIn(dirpath: string): string | null {
    const workflow = this.join(dirpath, WORKFLOW);
    let names: string[];
    try {
      // sorted by UTF-16 code unit order (documented difference: Python takes the listdir order), so the equal-mtime tie is the same on every platform
      names = readdir(this.fs, workflow).slice().sort();
    } catch {
      return null;
    }
    let best: string | null = null;
    let bestMtime = -1.0;
    for (const name of names) {
      if (!isLiveLedgerName(name)) continue;
      const file = this.join(workflow, name);
      try {
        if (!isFile(this.fs, file)) continue;
        if (!readable(this.fs, file)) continue;
        const m = mtime(this.fs, file);
        if (m === null) continue;
        if (m > bestMtime) {
          best = file;
          bestMtime = m;
        }
      } catch {
        continue;
      }
    }
    return best;
  }

  /** `find_ledger`: the live ledger from `startDir` (the cwd when it is not a non-empty string) up to the first directory holding `.git`, `$HOME` or the root. */
  findLedger(startDir: PyVal | undefined): string | null {
    const start = typeof startDir === "string" && startDir ? startDir : this.ctx.cwd;
    let d = realpath(this.fs, start);
    let home: string;
    try {
      home = realpath(this.fs, this.expanduser("~"));
    } catch {
      // the home dir lies outside the file root: no way to resolve its links, so it is compared as written (Python would resolve it)
      home = path.resolve(this.ctx.cwd, this.expanduser("~"));
    }
    for (;;) {
      const candidate = this.activeLedgerIn(d);
      if (candidate) return candidate;
      if (exists(this.fs, this.join(d, ".git")) || d === home) return null;
      const parent = this.platform === "win32" ? path.win32.dirname(d) : posixDirname(d);
      if (parent === d) return null;
      d = parent;
    }
  }
}

/** `posixpath.dirname`. */
function posixDirname(p: string): string {
  const i = p.lastIndexOf("/") + 1;
  const head = p.slice(0, i);
  return head && head !== "/".repeat(head.length) ? head.replace(/\/+$/, "") : head;
}
