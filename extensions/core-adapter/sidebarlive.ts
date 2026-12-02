// Herdr sidebar row pushed by the session itself (integrations/herdr/pi-foreman-sidebar/sidebar.py push).
// Every LiveState event flushes the presence file and runs one `push` (one in flight, 250 ms apart, one
// trailing push when requests arrived meanwhile); a 5 s timer keeps the 15 s token TTL alive. Each Python start restarts that timer, so its ticks fall 5, 10 and 15 s after the last Python start: the tick at 15 s runs Python again (the disk is read once per token lifetime, so a change shows within 15 s plus the Python run time, whenever the last request came), the tick at 10 s re-sends the cached answer without a spawn, and every tick rewrites the stamp from the cache. With a socket
// reporter the push runs as `push --json` and this file sends `pane.report_metadata` itself (only when the tokens
// changed, or after 10 s), then writes the stamp; a failed report falls back to a plain `push` for that cycle.
// The push is the one source of state and spinner: while `ui.spinner` is not false and the last push carried a
// `{spin}` template (Python decides: the session works or has background work of its own, and no dialog or ask
// waits for the owner) a 600 ms timer (SPIN_PUBLISH_MS) sends only `fm_hd` with the current spinner frame in place of `{spin}`. When
// the ticking stops the static `fm_hd` is sent again, so no frozen frame stays in the sidebar. session_shutdown stops the timers and runs `push --final` (the daemon takes the keys
// over). Only with HERDR_ENV=1, HERDR_PANE_ID, mode tui, a Python interpreter, the sidebar.py file and a
// LiveState for the session.
import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LiveStateName } from "./livestate.ts";
import { spinnerFrame, symbolSet } from "./symbols.ts";

export const SIDEBAR_SOURCE = "plugin:pi-foreman.sidebar";
export const PUSH_GAP_MS = 250;
export const REFRESH_MS = 5000;
export const TTL_MS = 15_000;
/** An unchanged token set is sent again after this long (sidebar.py REPUSH_S). */
export const REPUSH_MS = 10_000;
/** The `fm_hd` spinner timer. The sidebar draws it with whatever frame the clock shows, so a slower timer only skips frames: 1.7 reports a second per working session, not 4. */
export const SPIN_PUBLISH_MS = 600;
/** A push result is reused (re-sent without a Python spawn) until it is this old, less the slack for a late timer. */
export const FRESH_SLACK_MS = 250;

type Env = Record<string, string | undefined>;

export const sidebarScript = (pkgRoot: string): string => path.join(pkgRoot, "integrations", "herdr", "pi-foreman-sidebar", "sidebar.py");

/** Herdr's socket like sidebar.py `socket_path()`: HERDR_SOCKET_PATH, else <XDG_CONFIG_HOME or ~/.config>/herdr/herdr.sock. */
export function socketPath(env: Env): string {
  return env.HERDR_SOCKET_PATH || path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "herdr", "herdr.sock");
}

export type Tokens = Record<string, string | null>;

let reqCounter = 0;

/** One `pane.report_metadata` request per connection: one JSON line out, one reply line in. Rejects on any failure. */
export function reportMetadata(sock: string, params: { pane_id: string; source: string; tokens: Tokens; ttl_ms: number }, timeoutMs = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = { id: `fmts${++reqCounter}`, method: "pane.report_metadata", params };
    let buf = "";
    let settled = false;
    const conn = net.createConnection(sock);
    const end = (err?: Error): void => {
      if (settled) return;
      settled = true;
      conn.destroy();
      if (err) reject(err);
      else resolve();
    };
    conn.setTimeout(timeoutMs, () => end(new Error("herdr socket timeout")));
    conn.on("error", (e) => end(e));
    conn.on("connect", () => conn.write(JSON.stringify(req) + "\n"));
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        const reply = JSON.parse(buf.slice(0, nl)) as { error?: unknown };
        end(reply.error ? new Error(`pane.report_metadata: ${JSON.stringify(reply.error)}`) : undefined);
      } catch (e) {
        end(e as Error);
      }
    });
    conn.on("close", () => end(new Error("herdr socket closed without a reply")));
  });
}

/** mkdir -p, temp file in the same folder, rename. Throws on failure. */
export function writeStampAtomic(file: string, pane: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, pane, "utf8");
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // nothing to clean
    }
    throw e;
  }
}

export function sidebarGate(env: Env, mode: string | undefined, python: string | null, script: string): boolean {
  return env.HERDR_ENV === "1" && !!env.HERDR_PANE_ID?.trim() && mode === "tui" && !!python && fs.existsSync(script);
}

export interface SidebarDeps {
  pane: string;
  sessionId: string;
  agentDir: string;
  symbols?: string;
  /** Runs sidebar.py with these args (starting with "push"); calls done (with the stdout, when captured) when the process ended. */
  push: (args: string[], done: (stdout?: string) => void) => void;
  /** Sends the tokens to Herdr over its socket (rejects on failure). Present = `push --json` mode; absent = plain `push` only. */
  report?: (tokens: Tokens) => Promise<void>;
  /** Writes the stamp file (default writeStampAtomic). */
  writeStamp?: (file: string, pane: string) => void;
  /** `ui.spinner` (false = static glyphs; default on). */
  spinner?: boolean;
  /** Spinner frames (default: the unicode set's). */
  frames?: readonly string[];
  /** Clock for tests (epoch ms). */
  nowMs?: () => number;
  tickMs?: number;
  /** Writes the presence file now. */
  flush: () => void;
  /** Marks the session done in the presence file (LiveState.stop, idempotent). */
  finish: () => void;
  gapMs?: number;
  refreshMs?: number;
}

interface PushJson {
  tokens?: Tokens;
  fm_hd_tpl?: unknown;
  stamp?: unknown;
  pane?: unknown;
}

export class SidebarLive {
  private readonly d: SidebarDeps;
  private inflight = false;
  private pending = false;
  private stopped = false;
  private lastStart = 0;
  /** `now()` when the running Python request began. */
  private startedAt = 0;
  /** A Python process is running (not just a cached re-send). */
  private pyRunning = false;
  private gapTimer: ReturnType<typeof setTimeout> | null = null;
  private refresh: ReturnType<typeof setInterval> | null = null;
  private spin: ReturnType<typeof setInterval> | null = null;
  private tpl: string | null = null;
  private lastSent: string | null = null;
  private lastSentAt = 0;
  /** The last `push --json` answer and when it came: the 10 s repush re-sends it instead of spawning Python. */
  private cached: { j: PushJson; at: number } | null = null;
  /** A spinner frame is what the sidebar shows in `fm_hd` now (the static header must be sent to replace it). */
  private framed = false;

  constructor(d: SidebarDeps) {
    this.d = d;
  }

  private args(...extra: string[]): string[] {
    const { sessionId, pane, agentDir, symbols } = this.d;
    return ["push", "--session", sessionId, "--pane", pane, "--agent-dir", agentDir, ...(symbols === "unicode" || symbols === "nerd" || symbols === "emoji" || symbols === "ascii" ? ["--symbols", symbols] : []), ...extra];
  }

  start(): void {
    this.refresh = setInterval(() => this.refreshTick(), this.d.refreshMs ?? REFRESH_MS);
    this.refresh.unref?.();
    this.request();
  }

  /**
   * The refresh timer. Python runs once per token lifetime (it reads the disk: usage, tree, PRs), or when there is no
   * answer to reuse (or the plain-push mode, where the push itself reports); in between an unchanged answer is
   * re-sent from the cache when the 10 s repush is due.
   */
  refreshTick(): void {
    if (this.stopped) return;
    const c = this.cached;
    if (!this.d.report || !c || this.now() - c.at >= TTL_MS - FRESH_SLACK_MS) {
      if (this.pyRunning) return; // that run refreshes the answer: no second spawn queued behind it
      return this.request();
    }
    this.writeStampFrom(c.j); // every tick, so the stamp stays far inside the daemon's freshness window
    // Both ages count from the start of the Python request (not its answer), so a slow Python does not stretch them. Send now unless the next tick (one tick later) still comes within the repush time: ticks need not fall in step with the last report, and the slack keeps a tick that is a little late from sending twice as often.
    if (this.inflight || this.now() - this.lastSentAt < REPUSH_MS - (this.d.refreshMs ?? REFRESH_MS) + FRESH_SLACK_MS) return;
    this.inflight = true;
    void this.publishJson(c.j, false, true).then(
      () => this.settle(),
      () => this.settle(),
    );
  }

  private settle(): void {
    this.inflight = false;
    if (!this.stopped && this.pending) this.request();
  }

  /** Any trigger: push now, or after the gap / the push in flight. */
  request(): void {
    if (this.stopped) return;
    if (this.inflight) {
      this.pending = true;
      return;
    }
    const wait = this.lastStart + (this.d.gapMs ?? PUSH_GAP_MS) - Date.now();
    if (wait <= 0) return this.run();
    this.pending = true;
    if (this.gapTimer) return;
    this.gapTimer = setTimeout(() => {
      this.gapTimer = null;
      this.kick();
    }, wait);
    this.gapTimer.unref?.();
  }

  private kick(): void {
    if (this.stopped || this.inflight || !this.pending) return;
    this.pending = false;
    this.run();
  }

  private run(): void {
    this.lastStart = Date.now();
    this.startedAt = this.now();
    this.inflight = true;
    this.pyRunning = true;
    this.pending = false;
    if (this.refresh) {
      // ticks count from this Python start: 5 s (stamp), 10 s (cached re-send), 15 s (next Python run)
      clearInterval(this.refresh);
      this.refresh = setInterval(() => this.refreshTick(), this.d.refreshMs ?? REFRESH_MS);
      this.refresh.unref?.();
    }
    try {
      this.d.flush();
    } catch {
      // the push composes from whatever file exists
    }
    let ended = false;
    const done = (): void => {
      if (ended) return;
      ended = true;
      this.inflight = false;
      this.pyRunning = false;
      if (this.stopped) return;
      if (this.pending) this.request();
    };
    try {
      if (!this.d.report) return this.d.push(this.args(), () => done());
      this.d.push(this.args("--json"), (out) => {
        void this.publish(out).then(done, done);
      });
    } catch {
      done();
    }
  }

  private now(): number {
    return (this.d.nowMs ?? Date.now)();
  }

  private frame(): string {
    return spinnerFrame(this.d.frames ?? symbolSet("unicode").spinner, this.now());
  }

  private animating(): boolean {
    return this.d.spinner !== false && this.tpl !== null;
  }

  /** `push --json` output -> socket report -> stamp. Anything unusable or a failed report falls back to a plain push. */
  private async publish(out: string | undefined): Promise<void> {
    let j: PushJson;
    try {
      j = JSON.parse((out ?? "").trim());
    } catch {
      return this.fallback();
    }
    if (!j || typeof j !== "object") return this.fallback();
    if (this.stopped || !j.tokens) {
      this.cached = null;
      return; // stopped, or another session owns the pane: nothing to publish
    }
    this.cached = { j, at: this.startedAt };
    return this.publishJson(j, true);
  }

  private async publishJson(j: PushJson, fresh: boolean, due = false): Promise<void> {
    const tokens = j.tokens!;
    this.tpl = typeof j.fm_hd_tpl === "string" ? j.fm_hd_tpl : null;
    const raw = JSON.stringify(tokens);
    const t = fresh ? this.startedAt : this.now();
    if (raw !== this.lastSent || due || t - this.lastSentAt >= REPUSH_MS || (this.framed && !this.animating())) {
      const ticks = this.animating() && !!this.tpl;
      const sent = ticks ? { ...tokens, fm_hd: this.tpl!.replace("{spin}", this.frame()) } : tokens;
      try {
        await this.d.report!(sent);
      } catch {
        this.lastSent = null;
        this.cached = null;
        return fresh ? this.fallback() : this.request();
      }
      if (this.stopped) return; // the final push owns the row now
      this.framed = ticks;
      this.lastSent = raw;
      this.lastSentAt = t;
    }
    this.writeStampFrom(j);
    this.syncSpin();
  }

  private writeStampFrom(j: PushJson): void {
    if (typeof j.stamp !== "string" || typeof j.pane !== "string") return;
    try {
      (this.d.writeStamp ?? writeStampAtomic)(j.stamp, j.pane);
    } catch {
      // the daemon keeps the pane covered
    }
  }

  private fallback(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        this.d.push(this.args(), () => resolve());
      } catch {
        resolve();
      }
    });
  }

  /** The `fm_hd` timer (SPIN_PUBLISH_MS) runs only while the header template has a spinner slot and the session works. */
  private syncSpin(): void {
    if (this.stopped || !this.animating()) {
      this.stopSpin();
      return;
    }
    if (this.spin) return;
    this.spin = setInterval(() => {
      if (this.stopped || !this.animating() || !this.tpl) return this.stopSpin();
      this.framed = true;
      this.d.report!({ fm_hd: this.tpl.replace("{spin}", this.frame()) }).catch(() => {});
    }, this.d.tickMs ?? SPIN_PUBLISH_MS);
    this.spin.unref?.();
  }

  private stopSpin(): void {
    if (this.spin) clearInterval(this.spin);
    this.spin = null;
  }

  /** Shutdown: timers off, presence marked done, then `push --final` (again after a push still in flight). */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.refresh) clearInterval(this.refresh);
    if (this.gapTimer) clearTimeout(this.gapTimer);
    this.refresh = this.gapTimer = null;
    this.stopSpin();
    try {
      this.d.finish();
      this.d.flush();
    } catch {
      // best effort
    }
    const wasInflight = this.inflight;
    const final = (): void => {
      try {
        this.d.push(this.args("--final"), () => {});
      } catch {
        // best effort
      }
    };
    final();
    if (wasInflight) {
      // an older push still running could land after the final one; send the final row once more behind it
      const t = setTimeout(final, 1000);
      t.unref?.();
    }
  }
}

const execQuiet = (bin: string, argv: string[], timeout: number, done: (stdout?: string) => void = () => {}): void => {
  try {
    execFile(bin, argv, { timeout, windowsHide: true, maxBuffer: 1 << 20 }, (_e, stdout) => done(typeof stdout === "string" ? stdout : undefined));
  } catch {
    done();
  }
};

export interface SidebarStart {
  python: string | null;
  pkgRoot: string;
  agentDir: string;
  sessionId: string;
  symbols?: unknown;
  /** `ui.spinner` is not false. */
  spinner?: boolean;
  live: { onChange: (cb: () => void) => () => void; flush: () => void; stop: () => void; stateName: LiveStateName } | null;
}

/** Wire the session-owned sidebar row; `start(ctx, cfg)` runs at the end of session_start, shutdown stops it. */
export function installSidebarLive(pi: Pick<ExtensionAPI, "on">, opts: { env?: Env } = {}): { start: (ctx: ExtensionContext, cfg: SidebarStart) => void } {
  const env = opts.env ?? process.env;
  let side: SidebarLive | null = null;
  let off: (() => void) | null = null;
  const stop = (): void => {
    off?.();
    off = null;
    side?.stop();
    side = null;
  };
  pi.on("session_shutdown", async () => stop());
  const start = (ctx: ExtensionContext, cfg: SidebarStart): void => {
    stop();
    const script = sidebarScript(cfg.pkgRoot);
    if (!cfg.live || !cfg.python || !sidebarGate(env, ctx.mode, cfg.python, script)) return;
    const python = cfg.python;
    const live = cfg.live;
    side = new SidebarLive({
      pane: env.HERDR_PANE_ID!.trim(),
      sessionId: cfg.sessionId,
      agentDir: cfg.agentDir,
      symbols: typeof cfg.symbols === "string" ? cfg.symbols : undefined,
      push: (args, done) => execQuiet(python, ["-X", "utf8", "-E", "-s", script, ...args], 10_000, done),
      report: (tokens) => reportMetadata(socketPath(env), { pane_id: env.HERDR_PANE_ID!.trim(), source: SIDEBAR_SOURCE, tokens, ttl_ms: TTL_MS }),
      spinner: cfg.spinner !== false,
      frames: symbolSet(cfg.symbols).spinner,
      flush: () => live.flush(),
      finish: () => live.stop(),
    });
    const s = side;
    off = live.onChange(() => s.request());
    s.start();
  };
  return { start };
}
