// The share server (plan-sharing D1-D3, D10-D13, D16-D21, D29, D30): one small process per machine that serves ONE plan page per open share to people on the
// network behind a login (name + PIN), and takes their comments. Two listeners: a public HTTPS one (the port the first `open` names) and a control HTTP one on
// 127.0.0.1 for the owning session only (control key, loopback peer). All logic sits in `ShareServer.handlePublic` / `handleControl` (no sockets, injectable clock);
// `startShareServer` binds them. Request and response shapes: .workflow/scratch/share-api.md of the round, summarised in the comments below.
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as net from "node:net";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { domainToASCII, fileURLToPath } from "node:url";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { homeFor, piAgentDir } from "./env.ts";
import { readGuarded } from "./guardedread.ts";
import { parsePagesJson } from "./pages.ts";
import { certCoversHost, ensureShareCert, readShareCert, shareStateDir } from "./sharecert.ts";
import type { ShareCert } from "./sharecert.ts";
import { newPin, newShareId, OUTCOMES, ShareStore } from "./sharestore.ts";
import type { Anchor, CommentState, Outcome, Share, ShareRecord } from "./sharestore.ts";
import { dropLock, takeLock, writeAtomic } from "./statefile.ts";
import { anchorScript } from "./shareanchor.ts";
import { injectZoom } from "./zoom.ts";

export const IDLE_EXIT_MS = 60_000;
export const SESSION_GONE_MS = 15 * 60_000;
export const PRESENCE_MS = 45_000;
export const WRONG_PIN_DELAY_MS = 1000;
export const MAX_PIN_FAILS = 20;
export const DEFAULT_HOURS = 8;
export const MAX_HOURS = 72;
export const TICK_MS = 1000;
const SLEEP_GAP_MS = 5000;
const SWEEP_MS = 60_000;
const LOCK_STALE_MS = 10_000;
const LOG_MAX_BYTES = 64 * 1024;
const CONTROL_BODY_BYTES = 4 * 1024 * 1024;
const HEALTH_TIMEOUT_MS = 1000;
const win = process.platform === "win32";

export interface Limits {
  bodyBytes: number;
  commentChars: number;
  commentsPerMinute: number;
  commentsPerShare: number;
  tokensPerShare: number;
  pollsPerToken: number;
  connections: number;
  /** Head and body of one request. */
  requestMs: number;
  /** The plan text the session sends. */
  planBytes: number;
}
export const DEFAULT_LIMITS: Limits = {
  bodyBytes: 16 * 1024,
  commentChars: 2000,
  commentsPerMinute: 10,
  commentsPerShare: 500,
  tokensPerShare: 50,
  pollsPerToken: 2,
  connections: 200,
  requestMs: 10_000,
  planBytes: 512 * 1024,
};

/** D14: the shell page. */
export const SHELL_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'";
/** D13: the page server's frame header plus the directive list that lets a plan page load nothing from any host. */
export const FRAME_CSP = "sandbox allow-scripts allow-popups; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'";
const BASE_HEADERS: Record<string, string> = { "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" };

export interface Reply {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}
export interface Req {
  method: string;
  /** Path and query as sent. */
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** Aborted when the client goes away (a long poll then ends). */
  signal?: AbortSignal;
}
export interface Peer {
  address: string;
  /** The local socket end the server saw. */
  local?: { address: string; port: number };
}

const EMPTY = Buffer.alloc(0);
/** 404 with an empty body: identical for an unknown share, a wrong token, a closed share and any unknown path. */
const gone = (): Reply => ({ status: 404, headers: { ...BASE_HEADERS, "Content-Length": "0" }, body: EMPTY });
const jsonReply = (status: number, j: unknown): Reply => {
  const b = Buffer.from(JSON.stringify(j), "utf8");
  return { status, headers: { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8", "Content-Length": String(b.length) }, body: b };
};
const limitReply = (reason: string): Reply => jsonReply(429, { reason });
const bad = (reason: string): Reply => jsonReply(400, { reason });
const ctl = (status: number, error: string, message: string, extra: Record<string, unknown> = {}): Reply => jsonReply(status, { ok: false, error, message, ...extra });
const ctlOk = (j: Record<string, unknown> = {}): Reply => jsonReply(200, { ok: true, ...j });

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
/** Constant-time string equality (digests of equal length, so the length does not leak). */
const sameSecret = (a: string, b: string): boolean => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;
/** D12: control characters removed, trimmed, cut at 40; null when nothing is left. */
export function cleanName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(CONTROL_CHARS, "").trim().slice(0, 40).trim();
  return s.length > 0 ? s : null;
}
/** Free text: control characters other than newline and tab removed (a carriage return becomes nothing). */
const cleanText = (s: string): string => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim();
/** A host the link can carry unchanged: an IP address (IPv6 with or without brackets) or a DNS name that `domainToASCII` returns as it is (lower case aside). Catches `a/b` (becomes `a`) and `1.2.3` (becomes `1.2.0.3`). */
export function plainHost(h: string): boolean {
  const bare = h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
  if (net.isIP(bare.split("%")[0]) !== 0) return h === bare || net.isIPv6(bare.split("%")[0]);
  return h.length > 0 && domainToASCII(h) === h.toLowerCase();
}
const bracket = (h: string): string => (h.includes(":") && !h.startsWith("[") ? `[${h}]` : h);

/** Socket address as compared for the health proof: lower case, IPv4-mapped IPv6 as plain IPv4 (the page server's rule). */
export const normalizeAddr = (a: string): string => {
  const l = a.toLowerCase();
  return l.startsWith("::ffff:") && /^\d+\.\d+\.\d+\.\d+$/.test(l.slice(7)) ? l.slice(7) : l;
};
/** True for 127.x.x.x, ::1 and the IPv4-mapped form of 127.x. */
export const isLoopbackPeer = (address: string | undefined): boolean => {
  if (!address) return false;
  const a = normalizeAddr(address.split("%")[0]);
  return a === "::1" || /^127\.\d+\.\d+\.\d+$/.test(a);
};

export interface ShareHealth {
  pid: number;
  version: string;
  build?: string;
  controlPort: number;
}
/** HMAC-SHA256 over every field a decision uses plus the local socket end the server saw (the page server's scheme). */
export const shareHealthProof = (key: string, nonce: string, h: ShareHealth, local: { address: string; port: number }): string =>
  createHmac("sha256", key).update(JSON.stringify([nonce, h.pid, h.controlPort, h.version, h.build ?? "", normalizeAddr(local.address), local.port])).digest("hex");

/** Inserts `snippet` before the last `</body` (any case), or appends it when there is none. The serve-time hook of the frame: the stored bytes stay as they are. */
export function injectBeforeBodyEnd(html: string, snippet: string): string {
  const bodyClose = /<\/body/gi;
  let at = -1;
  for (let m = bodyClose.exec(html); m; m = bodyClose.exec(html)) at = m.index;
  return at < 0 ? html + snippet : html.slice(0, at) + snippet + html.slice(at);
}

// ---------------------------------------------------------------- state files

export const serverFile = (stateDir: string): string => path.join(stateDir, "server.json");
export const logFile = (stateDir: string): string => path.join(stateDir, "server.log");
export const lockFile = (stateDir: string): string => path.join(stateDir, "serve.lock");

export interface ShareServerRecord {
  v: 1;
  pid: number;
  controlPort: number;
  /** 32 random bytes, base64url: the key every control request carries. */
  controlKey: string;
  /** The port of the public listener once bound, else null. */
  publicPort: number | null;
  version: string;
  build?: string;
  startedAt: number;
}

export function readShareServer(stateDir: string): ShareServerRecord | null {
  try {
    const j = JSON.parse(fs.readFileSync(serverFile(stateDir), "utf8")) as Record<string, unknown>;
    if (!isObj(j) || j.v !== 1 || !isInt(j.pid) || !isInt(j.controlPort) || j.controlPort < 1 || j.controlPort > 65535 || typeof j.controlKey !== "string" || typeof j.version !== "string" || !isInt(j.startedAt)) return null;
    return { v: 1, pid: j.pid, controlPort: j.controlPort, controlKey: j.controlKey, publicPort: isInt(j.publicPort) ? j.publicPort : null, version: j.version, ...(typeof j.build === "string" ? { build: j.build } : {}), startedAt: j.startedAt };
  } catch {
    return null;
  }
}

const localImports = (src: string): string[] => [...src.matchAll(/(?:from|import)\s*\(?\s*["']\.\/([\w.-]+\.(?:ts|mjs))["']/g)].map((m) => m[1]);
/** A short sha256 over the bytes of the server's own source files (shareserver.ts, share-cli.ts and the local modules they import, transitively; names included). */
export function buildIdentity(dir: string = path.dirname(fileURLToPath(import.meta.url))): string {
  const seen = new Set<string>();
  const todo = ["shareserver.ts", "share-cli.ts"];
  while (todo.length > 0) {
    const n = todo.pop() as string;
    if (seen.has(n)) continue;
    try {
      const src = fs.readFileSync(path.join(dir, n), "utf8");
      seen.add(n);
      todo.push(...localImports(src));
    } catch {
      // not there
    }
  }
  const h = createHash("sha256");
  for (const n of [...seen].sort()) {
    h.update(`${n}\0`);
    try {
      h.update(fs.readFileSync(path.join(dir, n)));
    } catch {
      // vanished mid-read
    }
    h.update("\0");
  }
  return h.digest("hex").slice(0, 16);
}

function ensureDirMode(d: string): void {
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  if (!win) {
    try {
      fs.chmodSync(d, 0o700);
    } catch {
      // not ours to change
    }
  }
}

// ---------------------------------------------------------------- the server

/** Length in Unicode code points (what the comment limits count). */
function codePoints(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

export interface ShareDeps {
  agentDir: string;
  version: string;
  build?: string;
  now: () => number;
  /** One log line (no request path, name, PIN or token ever goes in). */
  log: (line: string) => void;
  /** Ends the process (the real one) or records the code (tests). */
  exit: (code: number) => void;
  pid?: number;
  /** The wrong-PIN delay (D11); tests answer at once. */
  delay?: (ms: number) => Promise<void>;
  limits?: Partial<Limits>;
  /** The serve-time hook of the plan frame (D13): the stored HTML in, the HTML to send out. Default: the zoom script, as the page server does. */
  transformFrame?: (html: string) => string;
  /** Folder of the shell page files (D14). */
  appDir?: string;
  /** A gap between two ticks longer than this counts as machine sleep (carry-over 1); default 5 s. Tests that move the clock in big steps set a larger value. */
  sleepGapMs?: number;
}

interface Token {
  shareId: string;
  name: string;
  kind: "human" | "agent";
  agent?: string;
  issuedAt: number;
  lastSeen: number;
  openPolls: number;
  frameToken: string;
  commentTimes: number[];
}
interface Waiter {
  shareId: string;
  /** The token whose long poll this is (a logout ends it at once). */
  token?: Token;
  wake(): void;
}

const STATIC_TYPES: Record<string, string> = { "index.html": "text/html; charset=utf-8", "app.js": "text/javascript; charset=utf-8", "app.css": "text/css; charset=utf-8" };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class ShareServer {
  readonly limits: Limits;
  readonly store: ShareStore;
  readonly stateDir: string;
  private readonly tokens = new Map<string, Token>();
  private readonly frameTokens = new Map<string, string>();
  private readonly waiters = new Set<Waiter>();
  private readonly planTexts = new Map<string, { version: number; text: string }>();
  private readonly planCache = new Map<string, { sig: string; version: number; state: string }>();
  private readonly lastPoll = new Map<string, number>();
  private readonly controlKey = randomBytes(32).toString("base64url");
  private cert: ShareCert | null = null;
  private publicServer: https.Server | null = null;
  private controlServer: http.Server | null = null;
  private idleSince: number | null;
  private lastSweep: number;
  private lastTickAt: number;
  private ended = false;
  record!: ShareServerRecord;

  readonly deps: ShareDeps;
  constructor(deps: ShareDeps) {
    this.deps = deps;
    this.limits = { ...DEFAULT_LIMITS, ...deps.limits };
    this.stateDir = shareStateDir(deps.agentDir);
    this.store = new ShareStore(this.stateDir, deps.now);
    this.idleSince = deps.now();
    this.lastSweep = deps.now();
    this.lastTickAt = deps.now();
  }

  get publicPort(): number | null {
    const a = this.publicServer?.address();
    return a && typeof a === "object" ? a.port : null;
  }
  get controlPort(): number {
    const a = this.controlServer?.address();
    return a && typeof a === "object" ? a.port : 0;
  }
  get closed(): boolean {
    return this.ended;
  }
  openShares(): Share[] {
    return [...this.store.shares.values()].filter((s) => !s.closed);
  }

  // ------------------------------------------------------------ lifecycle

  /** Takes the start lock, rebuilds from the store, binds the control listener and writes server.json. False: it did not start (`deps.exit` was called). */
  async start(): Promise<boolean> {
    const { deps, stateDir } = this;
    ensureDirMode(stateDir);
    const lock = lockFile(stateDir);
    const token = takeLock(lock, deps.now(), LOCK_STALE_MS);
    if (!token) {
      deps.log("not started: another share server is starting");
      deps.exit(0);
      return false;
    }
    try {
      const prior = readShareServer(stateDir);
      if (prior && prior.pid !== (deps.pid ?? process.pid) && (await httpShareHealth(prior))) {
        deps.log("not started: a share server already runs");
        deps.exit(0);
        return false;
      }
      this.store.load();
      for (const s of this.openShares()) {
        if (deps.now() >= s.rec.expiresAt) this.closeShare(s, "expired");
        else this.lastPoll.set(s.rec.shareId, deps.now());
      }
      this.store.sweep();
      this.controlServer = http.createServer((req, res) => void this.serveControl(req, res));
      const err = await new Promise<string | null>((resolve) => {
        this.controlServer!.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "ERROR"));
        this.controlServer!.listen({ port: 0, host: "127.0.0.1" }, () => resolve(null));
      });
      if (err) {
        deps.log(`not started: control listen failed (${err})`);
        deps.exit(1);
        return false;
      }
      this.record = { v: 1, pid: deps.pid ?? process.pid, controlPort: this.controlPort, controlKey: this.controlKey, publicPort: null, version: deps.version, ...(deps.build !== undefined ? { build: deps.build } : {}), startedAt: deps.now() };
      this.writeRecord();
      deps.log(`start pid ${this.record.pid} version ${deps.version} build ${deps.build ?? "-"} control port ${this.controlPort}`);
    } catch (e) {
      deps.log(`not started: ${(e as NodeJS.ErrnoException).code ?? "error"}`);
      deps.exit(1);
      return false;
    } finally {
      dropLock(lock, token);
    }
    // shares that survived a restart (events kept, tokens gone) get their listener back
    const first = this.openShares()[0];
    if (first) {
      const r = await this.serialised(() => this.ensureListener(first.rec.host, first.rec.port));
      if (!r.ok) for (const s of this.openShares()) this.closeShare(s, "bind-failed");
    }
    return true;
  }

  private writeRecord(): void {
    this.record = { ...this.record, publicPort: this.publicPort };
    writeAtomic(serverFile(this.stateDir), this.record);
  }

  /** Ends the server as the real exit paths do. */
  shutdown(code: number, why: string): void {
    if (this.ended) return;
    this.ended = true;
    this.deps.log(`exit ${why}`);
    for (const w of [...this.waiters]) w.wake();
    this.publicServer?.close();
    this.publicServer?.closeAllConnections?.();
    this.controlServer?.close();
    this.controlServer?.closeAllConnections?.();
    try {
      if (readShareServer(this.stateDir)?.pid === this.record?.pid) fs.rmSync(serverFile(this.stateDir), { force: true });
    } catch {
      // stays; a dead record is replaced by the next start
    }
    this.deps.exit(code);
  }

  /** The 1 s timer: expiry, the 15-minute rule, exit 60 s after the last share, the 7-day sweep. */
  tick(): void {
    if (this.ended) return;
    const now = this.deps.now();
    // a gap far beyond one tick is the machine asleep: the silence of a session counts awake time only (expiry stays wall clock)
    const gap = now - this.lastTickAt;
    this.lastTickAt = now;
    if (gap > (this.deps.sleepGapMs ?? SLEEP_GAP_MS)) {
      const slept = gap - TICK_MS;
      for (const [id, t] of this.lastPoll) this.lastPoll.set(id, t + slept);
    }
    for (const s of this.openShares()) {
      if (now >= s.rec.expiresAt) this.closeShare(s, "expired");
      else if (now - (this.lastPoll.get(s.rec.shareId) ?? 0) >= SESSION_GONE_MS) this.closeShare(s, "session-gone");
    }
    if (now - this.lastSweep >= SWEEP_MS) {
      this.lastSweep = now;
      this.store.sweep();
    }
    if (this.openShares().length > 0) this.idleSince = null;
    else if (this.idleSince === null) this.idleSince = now;
    else if (now - this.idleSince >= IDLE_EXIT_MS) this.shutdown(0, "no open share for 60 seconds");
  }

  private closeShare(s: Share, reason: string): void {
    if (s.closed) return;
    try {
      this.store.append(s, "closed", { reason });
    } catch {
      s.closed = { at: this.deps.now(), reason }; // in memory at least: the share must stop serving
    }
    this.dropTokens(s.rec.shareId);
    this.planTexts.delete(s.rec.shareId);
    this.lastPoll.delete(s.rec.shareId);
    this.wake(s.rec.shareId);
    this.deps.log(`share ${reason === "expired" ? "expired" : "closed"} (${reason}; ${this.openShares().length} open)`);
    if (this.openShares().length === 0) this.idleSince = this.deps.now();
  }

  private dropTokens(shareId: string): void {
    for (const [h, t] of this.tokens) {
      if (t.shareId !== shareId) continue;
      this.tokens.delete(h);
      this.frameTokens.delete(t.frameToken);
    }
    this.wake(shareId);
  }

  private wake(shareId: string): void {
    for (const w of [...this.waiters]) if (w.shareId === shareId) w.wake();
  }

  // ------------------------------------------------------------ listeners

  /** The tail of the open sections that touch the public listener: one at a time, so two opens never bind twice or see each other half done. */
  private bindChain: Promise<unknown> = Promise.resolve();
  private serialised<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.bindChain.then(fn, fn);
    this.bindChain = run.catch(() => undefined);
    return run;
  }

  /** With no open share, takes the certificate on disk (`foreman share cert renew` is allowed then) into the live listener, so the next open serves and reports the new one. */
  private reloadCertIfIdle(): string | null {
    if (this.openShares().length > 0) return null;
    const disk = readShareCert(this.stateDir);
    if (!disk || !this.cert || disk.fingerprint256 === this.cert.fingerprint256) return null;
    try {
      this.publicServer?.setSecureContext({ cert: disk.certPem, key: disk.keyPem });
    } catch (e) {
      return (e as Error).message; // a bad cert/key pair: the old context and certificate stay
    }
    this.cert = disk;
    return null;
  }

  private async ensureListener(host: string, port: number): Promise<{ ok: true } | { ok: false; error: string; message: string }> {
    const bound = this.publicPort;
    if (bound !== null && (port === 0 || port === bound)) return { ok: true };
    if (bound !== null) {
      if (this.openShares().length > 0) return { ok: false, error: "port-mismatch", message: `the share server listens on port ${bound} while other shares are open; close them first` };
      this.publicServer?.close();
      this.publicServer?.closeAllConnections?.();
      this.publicServer = null;
    }
    this.cert ??= ensureShareCert({ stateDir: this.stateDir, host, now: this.deps.now });
    // requestTimeout stays above our own body timer (readBody): when both were equal, Node's check could destroy the socket right after our 429, and the client saw "socket hang up" on a loaded machine
    const server = https.createServer({ cert: this.cert.certPem, key: this.cert.keyPem, handshakeTimeout: this.limits.requestMs, requestTimeout: this.limits.requestMs * 2, headersTimeout: this.limits.requestMs, connectionsCheckingInterval: Math.max(50, Math.min(1000, this.limits.requestMs / 2)) }, (req, res) => void this.servePublic(req, res));
    server.maxConnections = this.limits.connections;
    server.on("tlsClientError", () => undefined);
    server.on("clientError", (_e, socket) => socket.destroy());
    let err: string | null = null;
    for (const bind of ["::", "0.0.0.0"]) {
      err = await new Promise<string | null>((resolve) => {
        const onError = (e: NodeJS.ErrnoException): void => resolve(e.code ?? "ERROR");
        server.once("error", onError);
        server.listen({ port, host: bind }, () => {
          server.removeListener("error", onError);
          resolve(null);
        });
      });
      if (err !== "EAFNOSUPPORT" && err !== "EADDRNOTAVAIL" && err !== "EINVAL") break;
    }
    if (err) {
      server.close();
      this.deps.log(`bind failed (${err})`);
      return err === "EADDRINUSE" ? { ok: false, error: "port-in-use", message: `port ${port} is already in use` } : { ok: false, error: "bind-failed", message: `listening on port ${port} failed (${err})` };
    }
    this.publicServer = server;
    this.deps.log(`bind public port ${this.publicPort}`);
    this.writeRecord();
    return { ok: true };
  }

  private async readBody(req: http.IncomingMessage, max: number): Promise<{ body: Buffer; over: boolean; slow: boolean }> {
    const cl = Number(req.headers["content-length"]);
    if (Number.isFinite(cl) && cl > max) return { body: EMPTY, over: true, slow: false };
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let n = 0;
      let done = false;
      const finish = (over: boolean, slow: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ body: over || slow ? EMPTY : Buffer.concat(chunks), over, slow });
      };
      const timer = setTimeout(() => finish(false, true), this.limits.requestMs);
      timer.unref?.();
      req.on("data", (c: Buffer) => {
        n += c.length;
        if (n > max) return finish(true, false);
        chunks.push(c);
      });
      req.on("end", () => finish(false, false));
      req.on("error", () => finish(false, true));
      req.on("close", () => finish(false, true));
    });
  }

  private send(res: http.ServerResponse, r: Reply, close: boolean): void {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(r.status, close ? { ...r.headers, Connection: "close" } : r.headers);
    res.end(r.body);
    if (close) res.once("finish", () => res.socket?.destroy());
  }

  private async servePublic(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const ac = new AbortController();
    res.on("close", () => ac.abort());
    try {
      const { body, over, slow } = await this.readBody(req, this.limits.bodyBytes);
      if (over) return this.send(res, limitReply("body-too-large"), true);
      if (slow) return this.send(res, limitReply("request-too-slow"), true);
      this.send(res, await this.handlePublic({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body, signal: ac.signal }), false);
    } catch {
      this.send(res, gone(), false);
    }
  }

  private async serveControl(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const { body, over, slow } = await this.readBody(req, CONTROL_BODY_BYTES);
      if (over || slow) return this.send(res, ctl(413, "body", "request body too large or too slow"), true);
      const peer: Peer = { address: req.socket.remoteAddress ?? "", local: { address: req.socket.localAddress ?? "", port: req.socket.localPort ?? 0 } };
      this.send(res, await this.handleControl({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body }, peer), false);
    } catch {
      this.send(res, ctl(500, "internal", "internal error"), false);
    }
  }

  // ------------------------------------------------------------ plan state

  /** Version and state of the plan page from the session's pages.json, cached by stat (D16). */
  private planInfo(s: Share): { version: number; state: string } {
    const f = s.rec.pagesIndex;
    const prev = this.planCache.get(s.rec.shareId);
    try {
      const st = fs.statSync(f);
      const sig = `${st.mtimeMs}:${st.size}`;
      if (prev?.sig === sig) return prev;
      if (st.size > 2 * 1024 * 1024) return prev ?? { sig: "", version: 0, state: "" };
      const idx = parsePagesJson(fs.readFileSync(f, "utf8"));
      const p = idx?.pages.find((e) => e.id === "plan");
      const info = { sig, version: p?.version ?? prev?.version ?? 0, state: p?.state ?? prev?.state ?? "" };
      this.planCache.set(s.rec.shareId, info);
      return info;
    } catch {
      return prev ?? { sig: "", version: 0, state: "" };
    }
  }

  // ------------------------------------------------------------ public API

  private connected(t: Token): boolean {
    return t.openPolls > 0 || this.deps.now() - t.lastSeen <= PRESENCE_MS;
  }

  private commentView(c: CommentState): Record<string, unknown> {
    return {
      id: c.id,
      seq: c.seq,
      at: c.at,
      name: c.name,
      kind: c.kind,
      ...(c.agent ? { agent: c.agent } : {}),
      anchor: c.anchor,
      text: c.text,
      planVersion: c.planVersion,
      state: c.reply ? "answered" : c.deliveredAt !== undefined ? "picked-up" : "sent",
      ...(c.reply ? { outcome: c.reply.outcome, answer: { text: c.reply.text, planVersion: c.reply.planVersion, at: c.reply.at } } : {}),
    };
  }

  private stateView(s: Share, after: number): Record<string, unknown> {
    const now = this.deps.now();
    const agents = [...this.tokens.values()].filter((t) => t.shareId === s.rec.shareId && t.kind === "agent" && this.connected(t)).map((t) => ({ agent: t.agent ?? "", name: t.name }));
    return {
      seq: s.lastSeq,
      planVersion: this.planInfo(s).version,
      share: { expiresAt: s.rec.expiresAt, commentsOpen: s.commentsOpen },
      master: { name: s.rec.master, connected: now - (this.lastPoll.get(s.rec.shareId) ?? 0) <= PRESENCE_MS },
      agents,
      comments: [...s.comments.values()].filter((c) => c.lastSeq > after).map((c) => this.commentView(c)),
    };
  }

  /** Every public request: GET /cert.pem; /s/<shareId>/ (shell), /s/<shareId>/api/..., /s/<shareId>/f/<frameToken>/plan.html. Everything else, and every refusal of access, is the same empty 404. */
  async handlePublic(req: Req): Promise<Reply> {
    let u: URL;
    try {
      u = new URL(req.url, "http://x");
    } catch {
      return gone();
    }
    if (u.pathname === "/cert.pem") return req.method === "GET" ? this.certReply() : gone();
    const m = /^\/s\/([a-z2-7]{26})(\/.*)?$/.exec(u.pathname);
    if (!m) return gone();
    const share = this.store.get(m[1]);
    if (!share || share.closed) return gone();
    const rest = m[2] ?? "";
    if (rest.startsWith("/api/")) return this.api(share, rest.slice(5), req, u);
    if (rest.startsWith("/f/")) return this.frame(share, rest.slice(3), req);
    if (req.method !== "GET") return gone();
    return this.shell(rest === "" ? "/" : rest);
  }

  private certReply(): Reply {
    const c = this.cert ?? (() => {
      try {
        return ensureShareCert({ stateDir: this.stateDir, now: this.deps.now });
      } catch {
        return null;
      }
    })();
    if (!c) return gone();
    const b = Buffer.from(c.certPem, "utf8");
    return { status: 200, headers: { ...BASE_HEADERS, "Content-Type": "application/x-pem-file", "Content-Length": String(b.length) }, body: b };
  }

  private shell(rest: string): Reply {
    const name = rest === "/" ? "index.html" : rest.slice(1);
    if (!Object.hasOwn(STATIC_TYPES, name)) return gone();
    try {
      const dir = this.deps.appDir ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "share-app");
      // a CRLF checkout (Windows) gives the files CR: serve the same LF bytes on every OS
      const b = Buffer.from(fs.readFileSync(path.join(dir, name), "utf8").replace(/\r\n?/g, "\n"), "utf8");
      return { status: 200, headers: { ...BASE_HEADERS, "Content-Security-Policy": SHELL_CSP, "Content-Type": STATIC_TYPES[name], "Content-Length": String(b.length) }, body: b };
    } catch {
      return gone();
    }
  }

  private frame(s: Share, rest: string, req: Req): Reply {
    const segs = rest.split("/");
    const hash = this.frameTokens.get(segs[0]);
    const t = hash ? this.tokens.get(hash) : undefined;
    if (!t || t.shareId !== s.rec.shareId || req.method !== "GET" || segs.length !== 2 || segs[1] !== "plan.html") return gone();
    t.lastSeen = this.deps.now();
    let buf: Buffer | null = null;
    try {
      buf = readGuarded(fs.realpathSync.native(s.rec.planFile), "file", s.rec.planFile);
    } catch {
      buf = null;
    }
    if (!buf) return gone();
    const html = (this.deps.transformFrame ?? injectZoom)(buf.toString("utf8"));
    const b = Buffer.from(html, "utf8");
    return { status: 200, headers: { ...BASE_HEADERS, "Content-Security-Policy": FRAME_CSP, "Content-Type": "text/html; charset=utf-8", "Content-Length": String(b.length) }, body: b };
  }

  private parseBody(req: Req): Record<string, unknown> | null {
    try {
      const j = JSON.parse(req.body.length === 0 ? "{}" : req.body.toString("utf8")) as unknown;
      return isObj(j) ? j : null;
    } catch {
      return null;
    }
  }

  private authed(s: Share, req: Req): Token | null {
    const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(String(req.headers.authorization ?? ""));
    if (!m) return null;
    const t = this.tokens.get(sha(m[1]));
    return t && t.shareId === s.rec.shareId ? t : null;
  }

  private async api(s: Share, sub: string, req: Req, u: URL): Promise<Reply> {
    if (req.body.length > this.limits.bodyBytes) return limitReply("body-too-large");
    if (sub === "login") return req.method === "POST" ? this.login(s, req) : gone();
    const t = this.authed(s, req);
    if (!t) return gone();
    t.lastSeen = this.deps.now();
    if (sub === "logout" && req.method === "POST") {
      for (const [h, x] of this.tokens) {
        if (x !== t) continue;
        this.tokens.delete(h);
        this.frameTokens.delete(t.frameToken);
      }
      for (const w of [...this.waiters]) if (w.token === t) w.wake();
      return jsonReply(200, {});
    }
    if (sub === "plan" && req.method === "GET") {
      const pt = this.planTexts.get(s.rec.shareId);
      const info = this.planInfo(s);
      return jsonReply(200, { version: pt?.version ?? info.version, state: info.state, format: "markdown", text: pt?.text ?? "" });
    }
    if (sub === "state" && req.method === "GET") return this.pollState(s, t, u, req.signal);
    if (sub === "comments" && req.method === "POST") return this.postComment(s, t, req);
    return gone();
  }

  private async login(s: Share, req: Req): Promise<Reply> {
    const b = this.parseBody(req);
    if (!b) return bad("body");
    const name = cleanName(b.name);
    if (!name) return bad("name");
    if (b.kind !== "human" && b.kind !== "agent") return bad("kind");
    const agent = b.kind === "agent" ? cleanName(b.agent) : null;
    if (b.kind === "agent" && !agent) return bad("agent");
    if (typeof b.pin !== "string") return bad("pin");
    if (s.rec.pinFails >= MAX_PIN_FAILS) return jsonReply(403, { reason: "locked" });
    if (!sameSecret(b.pin, s.rec.pin)) {
      s.rec.pinFails++;
      try {
        this.store.saveRecord(s);
      } catch {
        // the counter stays in memory
      }
      if (s.rec.pinFails === MAX_PIN_FAILS) this.deps.log("login locked after 20 wrong PINs");
      await (this.deps.delay ?? sleep)(WRONG_PIN_DELAY_MS);
      return jsonReply(401, { reason: s.rec.pinFails >= MAX_PIN_FAILS ? "locked" : "wrong-pin" });
    }
    let count = 0;
    for (const t of this.tokens.values()) if (t.shareId === s.rec.shareId) count++;
    if (count >= this.limits.tokensPerShare) return limitReply("too-many-logins");
    const token = randomBytes(32).toString("base64url");
    const frameToken = randomBytes(24).toString("base64url");
    const now = this.deps.now();
    this.tokens.set(sha(token), { shareId: s.rec.shareId, name, kind: b.kind, ...(agent ? { agent } : {}), issuedAt: now, lastSeen: now, openPolls: 0, frameToken, commentTimes: [] });
    this.frameTokens.set(frameToken, sha(token));
    return jsonReply(200, {
      token,
      expiresAt: s.rec.expiresAt,
      frame: `/s/${s.rec.shareId}/f/${frameToken}/plan.html`,
      share: { title: s.rec.title, expiresAt: s.rec.expiresAt, commentsOpen: s.commentsOpen, master: { name: s.rec.master }, planVersion: this.planInfo(s).version },
    });
  }

  private async pollState(s: Share, t: Token, u: URL, signal?: AbortSignal): Promise<Reply> {
    const a = u.searchParams.get("after");
    const w = u.searchParams.get("wait");
    const after = a === null ? 0 : Number(a);
    const wait = w === null ? 0 : Number(w);
    if (!isInt(after) || after < 0 || !isInt(wait) || wait < 0 || wait > 25) return bad("query");
    if (wait === 0 || s.lastSeq > after) return jsonReply(200, this.stateView(s, after));
    if (t.openPolls >= this.limits.pollsPerToken) return limitReply("too-many-polls");
    t.openPolls++;
    try {
      await new Promise<void>((resolve) => {
        const waiter: Waiter = { shareId: s.rec.shareId, token: t, wake: () => end() };
        const end = (): void => {
          clearTimeout(timer);
          this.waiters.delete(waiter);
          signal?.removeEventListener("abort", end);
          resolve();
        };
        const timer = setTimeout(end, wait * 1000);
        timer.unref?.();
        this.waiters.add(waiter);
        if (signal?.aborted) return end();
        signal?.addEventListener("abort", end, { once: true });
      });
    } finally {
      t.openPolls--;
      t.lastSeen = this.deps.now();
    }
    // closed, logged out or the PIN changed meanwhile
    if (s.closed || !this.frameTokens.has(t.frameToken)) return gone();
    return jsonReply(200, this.stateView(s, after));
  }

  private postComment(s: Share, t: Token, req: Req): Reply {
    if (!s.commentsOpen) return jsonReply(403, { reason: "comments-closed" });
    const b = this.parseBody(req);
    if (!b) return bad("body");
    if (typeof b.text !== "string") return bad("text");
    const text = cleanText(b.text);
    if (text.length === 0) return bad("text-empty");
    if (codePoints(text) > this.limits.commentChars) return limitReply("text-too-long");
    if (!isInt(b.planVersion) || b.planVersion < 0) return bad("planVersion");
    let anchor: Anchor | null = null;
    if (b.anchor !== null && b.anchor !== undefined) {
      const a = b.anchor;
      if (!isObj(a) || typeof a.quote !== "string" || !isInt(a.occurrence) || a.occurrence < 0 || a.occurrence > 100_000) return bad("anchor");
      anchor = { quote: a.quote.replace(CONTROL_CHARS, " ").trim().slice(0, 300), occurrence: a.occurrence };
    }
    const now = this.deps.now();
    t.commentTimes = t.commentTimes.filter((x) => now - x < 60_000);
    if (t.commentTimes.length >= this.limits.commentsPerMinute) return limitReply("rate");
    if (s.comments.size >= this.limits.commentsPerShare) return limitReply("share-full");
    let id: string;
    try {
      id = `c${s.lastSeq + 1}`;
      this.store.append(s, "comment", { id, name: t.name, authorKind: t.kind, ...(t.agent ? { agent: t.agent } : {}), anchor, text, planVersion: b.planVersion });
    } catch {
      return jsonReply(500, { reason: "store" });
    }
    t.commentTimes.push(now);
    this.wake(s.rec.shareId);
    return jsonReply(200, { id });
  }

  // ------------------------------------------------------------ control API

  /**
   * Control requests: `POST /control/<command>` with a JSON body, header `X-Share-Control-Key`; answers `{ok:true, ...}` or `{ok:false, error, message}`.
   * `GET /control/health/<nonce>` is the one request without the key (the answer proves itself with an HMAC under the key, as the page server's health does).
   * Every request needs a loopback peer.
   */
  async handleControl(req: Req, peer: Peer): Promise<Reply> {
    if (!isLoopbackPeer(peer.address)) return ctl(403, "not-loopback", "control requests are accepted from this machine only");
    let u: URL;
    try {
      u = new URL(req.url, "http://x");
    } catch {
      return ctl(400, "bad-url", "bad url");
    }
    const hm = /^\/control\/health\/([A-Za-z0-9_-]{22,128})$/.exec(u.pathname);
    if (hm && req.method === "GET") return this.health(hm[1], peer);
    const key = req.headers["x-share-control-key"];
    if (typeof key !== "string" || !sameSecret(key, this.controlKey)) return ctl(401, "unauthorized", "missing or wrong control key");
    const cm = /^\/control\/([A-Za-z]+)$/.exec(u.pathname);
    if (!cm || req.method !== "POST") return ctl(400, "unknown-command", "unknown command", { command: cm?.[1] ?? "" });
    const b = this.parseBody(req);
    if (!b) return ctl(400, "bad-json", "the body is not a JSON object");
    const cmd = cm[1];
    switch (cmd) {
      case "open":
        return this.cOpen(b);
      case "status":
        return this.cStatus(b);
      case "plan":
      case "pending":
      case "delivered":
      case "reply":
      case "close":
      case "closeComments":
      case "pin":
        return this.cShare(cmd, b);
      default:
        return ctl(400, "unknown-command", `unknown command: ${cmd.slice(0, 40)}`, { command: cmd.slice(0, 40) });
    }
  }

  private health(nonce: string, peer: Peer): Reply {
    const h: ShareHealth = { pid: this.record.pid, version: this.deps.version, ...(this.deps.build !== undefined ? { build: this.deps.build } : {}), controlPort: this.controlPort };
    const local = peer.local ?? { address: "", port: 0 };
    return jsonReply(200, { ...h, shares: this.openShares().length, localAddress: local.address, localPort: local.port, proof: shareHealthProof(this.controlKey, nonce, h, local) });
  }

  private shareUrl(rec: ShareRecord): string {
    return `https://${bracket(rec.host)}:${this.publicPort ?? rec.port}/s/${rec.shareId}/`;
  }

  /** Sessions whose `open` is in flight: one open per session at a time (the bind is awaited between check and create). */
  private readonly opening = new Set<string>();

  private async cOpen(b: Record<string, unknown>): Promise<Reply> {
    const sid = typeof b.sessionId === "string" ? b.sessionId : null;
    if (sid !== null) {
      if (this.opening.has(sid)) return ctl(409, "already-open", "this session already has an open share");
      this.opening.add(sid);
    }
    try {
      return await this.openOne(b);
    } finally {
      if (sid !== null) this.opening.delete(sid);
    }
  }

  private async openOne(b: Record<string, unknown>): Promise<Reply> {
    const str = (k: string, max: number): string | null => (typeof b[k] === "string" && (b[k] as string).length <= max ? (b[k] as string) : null);
    const sessionId = str("sessionId", 200);
    const planFile = str("planFile", 4096);
    const pagesIndex = str("pagesIndex", 4096);
    const host = str("host", 253)?.trim() ?? null;
    if (!sessionId || !planFile || !pagesIndex || !host) return ctl(400, "bad-request", "open needs sessionId, planFile, pagesIndex and host");
    if (!path.isAbsolute(planFile) || path.basename(planFile) !== "plan.html" || path.basename(path.dirname(planFile)) !== "pages" || !path.isAbsolute(pagesIndex) || path.basename(pagesIndex) !== "pages.json") return ctl(400, "bad-plan", "planFile must be the session's pages/plan.html and pagesIndex its pages.json");
    if (!plainHost(host)) return ctl(400, "bad-host", `the host "${host.slice(0, 80)}" is not a plain DNS name or IP address (it must survive the browser's name conversion unchanged); set pages.share.host to such a name`);
    if (!isInt(b.port) || b.port < 0 || b.port > 65535) return ctl(400, "bad-request", "port is not a port");
    const hoursRaw = b.hours === undefined ? DEFAULT_HOURS : b.hours;
    if (typeof hoursRaw !== "number" || !Number.isFinite(hoursRaw) || hoursRaw <= 0) return ctl(400, "bad-request", "hours must be a positive number");
    const hours = Math.min(hoursRaw, MAX_HOURS);
    const title = cleanText(typeof b.title === "string" ? b.title : "").slice(0, 200);
    const master = cleanText(typeof b.master === "string" ? b.master : "").slice(0, 80);
    for (const s of this.openShares()) if (s.rec.sessionId === sessionId) return ctl(409, "already-open", "this session already has an open share");
    let buf: Buffer | null = null;
    try {
      buf = readGuarded(fs.realpathSync.native(planFile), "file", planFile);
    } catch {
      buf = null;
    }
    if (!buf) return ctl(400, "no-plan-page", "the plan page cannot be read");
    const reloadError = this.reloadCertIfIdle();
    if (reloadError) return ctl(500, "cert", `the certificate on disk cannot be used: ${reloadError}`);
    let cert: ShareCert;
    try {
      cert = this.cert ?? ensureShareCert({ stateDir: this.stateDir, host, now: this.deps.now });
    } catch (e) {
      return ctl(500, "cert", `the certificate cannot be created: ${(e as Error).message}`);
    }
    if (!certCoversHost(cert.certPem, host)) return ctl(409, "cert-host", `the certificate does not name ${host}; run: foreman share cert renew (colleagues must install the new certificate)`);
    const port = b.port;
    return this.serialised(async () => {
      const l = await this.ensureListener(host, port);
      if (!l.ok) return ctl(409, l.error, l.message);
      const now = this.deps.now();
      const rec: ShareRecord = { v: 1, shareId: newShareId(), sessionId, planFile, pagesIndex, title, pin: newPin(), pinFails: 0, createdAt: now, expiresAt: now + Math.round(hours * 3_600_000), commentsOpen: true, master, host, port: this.publicPort ?? port };
      let share: Share;
      try {
        share = this.store.create(rec);
      } catch {
        return ctl(500, "store", "the share record cannot be written");
      }
      this.lastPoll.set(rec.shareId, now);
      this.idleSince = null;
      this.deps.log(`share opened (${this.openShares().length} open)`);
      return ctlOk({ shareId: rec.shareId, pin: rec.pin, expiresAt: rec.expiresAt, fingerprint256: (this.cert ?? cert).fingerprint256, url: this.shareUrl(share.rec) });
    });
  }

  private cStatus(b: Record<string, unknown>): Reply {
    if (typeof b.sessionId !== "string") return ctl(400, "bad-request", "status needs sessionId");
    const s = this.openShares().find((x) => x.rec.sessionId === b.sessionId);
    // an open for this session still in progress: not gone (older clients read `share: null` and ignore `opening`)
    if (!s) return ctlOk(this.opening.has(b.sessionId) ? { share: null, opening: true } : { share: null });
    return ctlOk({
      share: {
        shareId: s.rec.shareId,
        pin: s.rec.pin,
        expiresAt: s.rec.expiresAt,
        fingerprint256: this.cert?.fingerprint256 ?? "",
        url: this.shareUrl(s.rec),
        commentsOpen: s.commentsOpen,
        locked: s.rec.pinFails >= MAX_PIN_FAILS,
        comments: s.comments.size,
      },
    });
  }

  private cShare(cmd: string, b: Record<string, unknown>): Reply {
    const s = typeof b.shareId === "string" ? this.store.get(b.shareId) : undefined;
    if (!s || s.closed) return ctl(404, "unknown-share", "no such open share");
    const now = this.deps.now();
    try {
      switch (cmd) {
        case "plan": {
          if (!isInt(b.version) || b.version < 0 || typeof b.text !== "string") return ctl(400, "bad-request", "plan needs version and text");
          if (Buffer.byteLength(b.text, "utf8") > this.limits.planBytes) return ctl(413, "text-too-large", `the plan text is over ${this.limits.planBytes} bytes`);
          this.planTexts.set(s.rec.shareId, { version: b.version, text: b.text });
          this.wake(s.rec.shareId);
          return ctlOk();
        }
        case "pending": {
          this.lastPoll.set(s.rec.shareId, now);
          return ctlOk({ seq: s.lastSeq, comments: s.undelivered().map((c) => ({ id: c.id, at: c.at, name: c.name, kind: c.kind, ...(c.agent ? { agent: c.agent } : {}), anchor: c.anchor, text: c.text, planVersion: c.planVersion })) });
        }
        case "delivered": {
          if (!Array.isArray(b.ids) || b.ids.some((x) => typeof x !== "string")) return ctl(400, "bad-request", "delivered needs ids");
          const ids = (b.ids as string[]).filter((id) => s.comments.get(id)?.deliveredAt === undefined && s.comments.has(id));
          if (ids.length > 0) {
            this.store.append(s, "delivered", { ids });
            this.wake(s.rec.shareId);
          }
          return ctlOk({ marked: ids.length });
        }
        case "reply": {
          if (typeof b.id !== "string" || !s.comments.has(b.id)) return ctl(404, "unknown-comment", "no such comment");
          if (typeof b.outcome !== "string" || !OUTCOMES.includes(b.outcome)) return ctl(400, "bad-request", "outcome is accepted, declined or noted");
          if (typeof b.text !== "string") return ctl(400, "bad-request", "reply needs text");
          const text = cleanText(b.text);
          if (codePoints(text) > 1000) return ctl(400, "text-too-long", "reply text is over 1000 characters");
          this.store.append(s, "reply", { id: b.id, outcome: b.outcome as Outcome, text, planVersion: this.planInfo(s).version });
          this.wake(s.rec.shareId);
          return ctlOk();
        }
        case "close":
          this.closeShare(s, "closed");
          return ctlOk();
        case "closeComments":
          if (s.commentsOpen) {
            this.store.append(s, "comments-closed");
            this.store.saveRecord(s);
            this.wake(s.rec.shareId);
          }
          return ctlOk();
        default: {
          // pin
          const pin = newPin();
          this.store.append(s, "pin-changed"); // the event first: when it cannot be written, the old PIN stays in memory and on disk
          s.rec.pin = pin;
          s.rec.pinFails = 0; // a live PIN change unlocks; a rebuild keeps the persisted count
          this.dropTokens(s.rec.shareId);
          this.store.saveRecord(s);
          return ctlOk({ pin });
        }
      }
    } catch {
      return ctl(500, "store", "the share store cannot be written");
    }
  }
}

// ---------------------------------------------------------------- process

/** Starts a server; null when it did not start (`deps.exit` was called). */
export async function startShareServer(deps: ShareDeps): Promise<ShareServer | null> {
  const s = new ShareServer(deps);
  return (await s.start()) ? s : null;
}

/** The server process (`foreman share serve`): runs the 1 s tick until it exits; resolves with the exit code. */
export function runShareServe(deps: ShareDeps): Promise<number> {
  return new Promise<number>((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const real = deps.exit;
    const wrapped: ShareDeps = {
      ...deps,
      exit: (c) => {
        if (timer) clearInterval(timer);
        real(c);
        resolve(c);
      },
    };
    startShareServer(wrapped).then((s) => {
      if (!s) return;
      timer = setInterval(() => s.tick(), TICK_MS);
      process.once("SIGTERM", () => s.shutdown(0, "stopped"));
      process.once("SIGINT", () => s.shutdown(0, "stopped"));
    }).catch(() => wrapped.exit(1));
  });
}

export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function pkgVersion(pkgRoot: string): string {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8")) as Record<string, unknown>;
    return typeof j.version === "string" ? j.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function realShareDeps(env: NodeJS.ProcessEnv = process.env, pkgRoot: string = PKG_ROOT): ShareDeps {
  const agentDir = piAgentDir(env, homeFor(env));
  const stateDir = shareStateDir(agentDir);
  return {
    agentDir,
    version: pkgVersion(pkgRoot),
    build: buildIdentity(),
    transformFrame: (h) => injectZoom(injectBeforeBodyEnd(h, anchorScript)),
    now: Date.now,
    log: (line) => {
      try {
        ensureDirMode(stateDir);
        const f = logFile(stateDir);
        let big = false;
        try {
          big = fs.statSync(f).size > LOG_MAX_BYTES;
        } catch {
          // no log yet
        }
        fs.writeFileSync(f, `${new Date().toISOString()} ${line}\n`, { flag: big ? "w" : "a", mode: 0o600 });
      } catch {
        // no log
      }
    },
    exit: (code) => {
      setTimeout(() => process.exit(code), 50).unref();
    },
  };
}

/** Spawns `foreman share serve` detached: no shell, no window, no stdio, own process group (the page server's way). */
export function spawnShareServe(pkgRoot: string, agentDir: string, env: NodeJS.ProcessEnv = process.env): void {
  const stateDir = shareStateDir(agentDir);
  const child = spawn(process.execPath, ["--no-warnings", "--experimental-strip-types", path.join(pkgRoot, "extensions", "core-adapter", "share-cli.ts"), "serve"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    cwd: fs.existsSync(stateDir) ? stateDir : os.homedir(),
    env: { ...env, PI_CODING_AGENT_DIR: agentDir },
  });
  child.on("error", () => undefined);
  child.unref();
}

// ---------------------------------------------------------------- client side (the owning session)

export interface ControlAnswer {
  status: number;
  json: Record<string, unknown> | null;
}

/** One control command: `POST /control/<command>` on the recorded control port with the key. Null when nothing answers within `timeoutMs`. */
export async function shareControl(rec: ShareServerRecord, command: string, body: Record<string, unknown> = {}, timeoutMs = 5000): Promise<ControlAnswer | null> {
  // the key goes only to a listener that proved itself (HMAC under the key, its own pid): never to whatever sits on the recorded port
  if (!(await httpShareHealth(rec, Math.min(timeoutMs, HEALTH_TIMEOUT_MS)))) return null;
  return sendControl(rec, command, body, timeoutMs);
}

function sendControl(rec: ShareServerRecord, command: string, body: Record<string, unknown>, timeoutMs: number): Promise<ControlAnswer | null> {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body), "utf8");
    const req = http.request({ host: "127.0.0.1", port: rec.controlPort, path: `/control/${command}`, method: "POST", timeout: timeoutMs, headers: { "Content-Type": "application/json", "Content-Length": String(data.length), "X-Share-Control-Key": rec.controlKey } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        try {
          const j = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
          resolve({ status: res.statusCode ?? 0, json: isObj(j) ? j : null });
        } catch {
          resolve({ status: res.statusCode ?? 0, json: null });
        }
      });
      res.on("error", () => resolve(null));
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
    req.end(data);
  });
}

/** GET /control/health/<nonce> within 1 s; the answer counts only with a proof that verifies, a local end equal to the address connected to and the pid of server.json. */
export function httpShareHealth(rec: ShareServerRecord, timeoutMs = HEALTH_TIMEOUT_MS): Promise<ShareHealth | null> {
  return new Promise((resolve) => {
    const nonce = randomBytes(24).toString("base64url");
    let done = false;
    const finish = (h: ShareHealth | null): void => {
      if (done) return;
      done = true;
      resolve(h);
    };
    let req: http.ClientRequest;
    try {
      req = http.get({ host: "127.0.0.1", port: rec.controlPort, path: `/control/health/${nonce}`, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return finish(null);
      }
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        text += c;
        if (text.length > 4096) req.destroy();
      });
      res.on("end", () => {
        try {
          const j = JSON.parse(text) as Record<string, unknown>;
          if (!(isInt(j.pid) && typeof j.version === "string" && j.controlPort === rec.controlPort && typeof j.localAddress === "string" && isInt(j.localPort) && (j.build === undefined || typeof j.build === "string"))) return finish(null);
          const h: ShareHealth = { pid: j.pid, version: j.version, ...(typeof j.build === "string" ? { build: j.build } : {}), controlPort: rec.controlPort };
          const want = shareHealthProof(rec.controlKey, nonce, h, { address: j.localAddress, port: j.localPort });
          const proven = typeof j.proof === "string" && j.proof.length === want.length && timingSafeEqual(Buffer.from(j.proof), Buffer.from(want));
          const here = normalizeAddr(j.localAddress) === "127.0.0.1" && j.localPort === rec.controlPort;
          finish(proven && here && h.pid === rec.pid ? h : null);
        } catch {
          finish(null);
        }
      });
      res.on("error", () => finish(null));
    });
    } catch {
      return finish(null);
    }
    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.on("error", () => finish(null));
  });
}
