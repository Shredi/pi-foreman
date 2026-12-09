// The client side of a shared plan (plan sharing D27, D28): one ShareClient talks to one share server of a colleague, pinned to the
// certificate the user typed the fingerprint of. The link, the PIN and the token never leave this module's objects: no method returns
// them, no error message holds them. Host, port and share id are fixed when the client joins; no method takes a URL.
//
// Pinning (D28): the pin step connects with certificate checks off, writes nothing, and compares the fingerprint the server shows with the
// typed one. Only a match keeps the certificate (from the handshake, never from a file). Every later request verifies against that one
// certificate (`ca`, `rejectUnauthorized: true`) and its `checkServerIdentity` accepts exactly that fingerprint, because a share certificate
// names the colleague's host and the user may reach it by another address (WSL, NAT). No global TLS switch, no agent shared with other code.
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";
import { cleanOutsideText } from "./sharetext.ts";

export type ClientErrorKind = "bad-input" | "cert-mismatch" | "cert-changed" | "cert-expired" | "gone" | "refused" | "network" | "bad-answer";

/** An error with a text that is safe to show: it never holds the link, the host, the PIN, the share id or the token. */
/** A comment id from the server: only letters, digits, `_` and `-` (up to 40) pass, so an id never closes a quote or adds a line; anything else shows as "(invalid id)". */
export function safeId(v: unknown): string {
  return typeof v === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(v) ? v : "(invalid id)";
}

export class ShareClientError extends Error {
  readonly kind: ClientErrorKind;
  readonly status: number | null;
  constructor(kind: ClientErrorKind, message: string, status: number | null = null) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

const ID_RE = /^[A-Za-z0-9]{26}$/;
const CONNECT_MS = 10_000;
/** The whole request, from connect to the last byte (a share that drips bytes cannot keep a call pending). */
const REQUEST_MS = 30_000;
/** The most comments one state answer is parsed into (the newest are kept); the share holds far fewer. */
export const MAX_COMMENTS = 500;
const LONG_POLL_SLACK_MS = 15_000;
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
export const PLAN_CHARS = 512 * 1024;
export const NAME_CHARS = 40;
export const QUOTE_CHARS = 300;
export const COMMENT_CHARS = 2000;
export const ANSWER_CHARS = 1000;

export interface ShareTarget {
  host: string;
  port: number;
  shareId: string;
}

const BAD_LINK = "that is not a share link (it starts with https:// and has /s/ and an id in it).";

/** `https://host[:port]/s/<id>/...` as the owner's screen shows it; anything else is refused. Query and fragment are ignored. */
export function parseShareLink(text: string): ShareTarget {
  let u: URL;
  try {
    u = new URL(text.trim());
  } catch {
    throw new ShareClientError("bad-input", BAD_LINK);
  }
  const m = /^\/s\/([^/]+)(?:\/|$)/.exec(u.pathname);
  if (u.protocol !== "https:" || u.username || u.password || !m || !ID_RE.test(m[1]) || !u.hostname) throw new ShareClientError("bad-input", BAD_LINK);
  const host = u.hostname.startsWith("[") ? u.hostname.slice(1, -1) : u.hostname;
  const port = u.port ? Number(u.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ShareClientError("bad-input", "the port in the link is not valid.");
  return { host, port, shareId: m[1] };
}

/** SHA-256 fingerprint as Node prints it (`AA:BB:...`): 64 hex digits, with or without colons or spaces, any case; null otherwise. */
export function parseFingerprint(text: string): string | null {
  const hex = text.replace(/[\s:]/g, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  return (hex.toUpperCase().match(/../g) ?? []).join(":");
}

const pemOf = (der: Buffer): string => `-----BEGIN CERTIFICATE-----\n${(der.toString("base64").match(/.{1,64}/g) ?? []).join("\n")}\n-----END CERTIFICATE-----\n`;

/**
 * The pin step: a TLS handshake with certificate checks off that writes no byte. The server's certificate is kept (as PEM) only when its
 * SHA-256 fingerprint is the typed one; otherwise nothing more is sent anywhere.
 */
export function pinCertificate(target: ShareTarget, fingerprint: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: target.host, port: target.port, ...(net.isIP(target.host) ? {} : { servername: target.host }), rejectUnauthorized: false });
    let done = false;
    const end = (err: ShareClientError | null, pem = ""): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(pem);
    };
    const timer = setTimeout(() => end(new ShareClientError("network", "the share did not answer in time.")), CONNECT_MS);
    timer.unref?.();
    socket.once("secureConnect", () => {
      const c = socket.getPeerCertificate();
      if (!c || !c.raw || c.fingerprint256 !== fingerprint) return end(new ShareClientError("cert-mismatch", "the certificate fingerprint of that address is not the one you typed. Nothing was sent."));
      end(null, pemOf(c.raw));
    });
    socket.once("error", () => end(new ShareClientError("network", "the share could not be reached.")));
  });
}

/** A logout must not hold up a quit or reload when the share is unreachable. */
export const LOGOUT_MS = 1000;
const CERT_CODES = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|HOSTNAME_MISMATCH|DEPTH_ZERO/i;
const CERT_DATE_CODES = /CERT_HAS_EXPIRED|CERT_NOT_YET_VALID/i;

/** Fixed texts for the reasons a share gives when it refuses a comment; any other reason is not shown. */
const COMMENT_REASONS: Record<string, string> = {
  "comments-closed": "new comments are closed",
  "text-too-long": "the comment is too long",
  "text-empty": "the comment is empty",
  rate: "too many comments this minute",
  "share-full": "the share holds no more comments",
  planVersion: "the plan version was not accepted",
  anchor: "the quoted text was not accepted",
  "body-too-large": "the comment is too large",
};

export interface RemoteComment {
  id: string;
  author: string;
  /** What the server says the author is: an agent shows as `<agent> (agent of <name>)`, a person as the plain name. */
  kind: "agent" | "human";
  quote: string | null;
  text: string;
  state: string;
  answer: { outcome: string; text: string } | null;
}
export interface RemoteState {
  seq: number;
  planVersion: number;
  commentsOpen: boolean;
  master: { name: string; connected: boolean };
  agents: { agent: string; name: string }[];
  comments: RemoteComment[];
}
export interface RemotePlan {
  version: number;
  state: string;
  text: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const word = (v: unknown, max = 20): string => cleanOutsideText(v, max);

type Sub = "login" | "logout" | "plan" | "state" | "comments";
interface ReqOpts {
  body?: Record<string, unknown>;
  query?: { after: number; wait: number };
  signal?: AbortSignal;
  /** The deadline of the whole request; default: the client's. */
  timeoutMs?: number;
}

export class ShareClient {
  private readonly target: ShareTarget;
  private readonly pem: string;
  private readonly fingerprint: string;
  private token: string | null = null;
  private readonly requestMs: number;
  /** The share's title and plan version at login (cleaned). */
  title = "";
  planVersion = 0;

  private constructor(target: ShareTarget, pem: string, fingerprint: string, requestMs: number) {
    this.requestMs = requestMs;
    this.target = target;
    this.pem = pem;
    this.fingerprint = fingerprint;
  }

  /** Pins the certificate, then logs in. The PIN is a parameter of this call only. */
  static async join(o: { link: string; fingerprint: string; pin: string; name: string; agent: string; requestMs?: number }): Promise<ShareClient> {
    const target = parseShareLink(o.link);
    const fp = parseFingerprint(o.fingerprint);
    if (!fp) throw new ShareClientError("bad-input", "the fingerprint must be 64 hexadecimal digits (colons are fine).");
    const pin = o.pin.trim();
    if (!/^\d{4,12}$/.test(pin)) throw new ShareClientError("bad-input", "the PIN is a number of 4 to 12 digits.");
    const pem = await pinCertificate(target, fp);
    const c = new ShareClient(target, pem, fp, o.requestMs ?? REQUEST_MS);
    const r = await c.request("POST", "login", { body: { name: o.name, kind: "agent", agent: o.agent, pin } });
    if (r.status === 401) throw new ShareClientError("refused", "the share refused the PIN.", 401);
    if (r.status === 403) throw new ShareClientError("refused", "the share refused the login (too many wrong PINs).", 403);
    if (r.status === 404) throw new ShareClientError("gone", "that share is not open (any more).", 404);
    if (r.status !== 200 || !isObj(r.json) || typeof r.json.token !== "string") throw new ShareClientError("refused", `the share refused the login (${r.status}).`, r.status);
    c.token = r.json.token;
    const share = isObj(r.json.share) ? r.json.share : {};
    c.title = cleanOutsideText(share.title, 200);
    c.planVersion = num(share.planVersion);
    return c;
  }

  get joined(): boolean {
    return this.token !== null;
  }

  /** The one request path: fixed host, port and share id; `sub` is one of a fixed set, `query` numbers only. */
  private request(method: "GET" | "POST", sub: Sub, o: ReqOpts = {}): Promise<{ status: number; json: unknown }> {
    const data = o.body ? Buffer.from(JSON.stringify(o.body)) : null;
    const path = `/s/${this.target.shareId}/api/${sub}${o.query ? `?after=${Math.trunc(o.query.after)}&wait=${Math.trunc(o.query.wait)}` : ""}`;
    const headers: Record<string, string | number> = { accept: "application/json" };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (data) {
      headers["content-type"] = "application/json";
      headers["content-length"] = data.length;
    }
    const pinned = this.fingerprint;
    return new Promise((resolveRaw, rejectRaw) => {
      // one absolute deadline for the whole request, not an idle timeout
      let timer: NodeJS.Timeout | undefined;
      const resolve = (v: { status: number; json: unknown }): void => (clearTimeout(timer), resolveRaw(v));
      const reject = (e: ShareClientError): void => (clearTimeout(timer), rejectRaw(e));
      const req = https.request(
        {
          host: this.target.host,
          port: this.target.port,
          path,
          method,
          headers,
          agent: false,
          ca: [this.pem],
          rejectUnauthorized: true,
          ...(net.isIP(this.target.host) ? {} : { servername: this.target.host }),
          // the host name check is replaced by the pin (D28): the certificate must be exactly the one pinned
          checkServerIdentity: (_host: string, cert: tls.PeerCertificate): Error | undefined => (cert.fingerprint256 === pinned ? undefined : Object.assign(new Error("certificate is not the pinned one"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" })),
          ...(o.signal ? { signal: o.signal } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (c: Buffer) => {
            size += c.length;
            if (size > MAX_ANSWER_BYTES) {
              req.destroy();
              return reject(new ShareClientError("bad-answer", "the share sent too much data."));
            }
            chunks.push(c);
          });
          res.on("end", () => {
            let json: unknown = null;
            try {
              json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
              json = null;
            }
            resolve({ status: res.statusCode ?? 0, json });
          });
          res.on("error", () => reject(new ShareClientError("network", "the connection to the share broke.")));
        },
      );
      timer = setTimeout(() => {
        reject(new ShareClientError("network", "the share took too long to answer."));
        req.destroy();
      }, o.timeoutMs ?? this.requestMs);
      timer.unref?.();
      req.on("error", (e: Error & { code?: string }) => {
        if (o.signal?.aborted) return reject(new ShareClientError("network", "stopped."));
        if (CERT_DATE_CODES.test(String(e.code ?? ""))) return reject(new ShareClientError("cert-expired", "the share's certificate has expired or is not valid yet (check this computer's clock and ask the owner for a new certificate and fingerprint)."));
        if (CERT_CODES.test(String(e.code ?? ""))) return reject(new ShareClientError("cert-changed", "the share's certificate is not the one you pinned any more."));
        reject(new ShareClientError("network", "the share could not be reached."));
      });
      req.end(data ?? undefined);
    });
  }

  /** An authenticated call: a 404 is the share gone (closed, PIN changed, server restarted); the token is dropped then. A changed certificate drops it too (fail closed). */
  private async authed(method: "GET" | "POST", sub: "plan" | "state" | "comments", o: ReqOpts = {}): Promise<{ status: number; json: unknown }> {
    if (!this.token) throw new ShareClientError("gone", "not joined.");
    let r: { status: number; json: unknown };
    try {
      r = await this.request(method, sub, o);
    } catch (e) {
      if (e instanceof ShareClientError && (e.kind === "cert-changed" || e.kind === "cert-expired")) this.token = null;
      throw e;
    }
    if (r.status === 404) {
      this.token = null;
      throw new ShareClientError("gone", "the share has ended or logged this agent out.", 404);
    }
    return r;
  }

  async plan(signal?: AbortSignal): Promise<RemotePlan> {
    const r = await this.authed("GET", "plan", signal ? { signal } : {});
    if (r.status !== 200 || !isObj(r.json)) throw new ShareClientError("bad-answer", `the share answered ${r.status}.`, r.status);
    return { version: num(r.json.version), state: word(r.json.state), text: cleanOutsideText(r.json.text, PLAN_CHARS, { newlines: "keep" }) };
  }

  /** The share's state with the comments after `after` (0: all); `wait` seconds (0-25) is a long poll that returns at once on news. */
  async state(after: number, wait: number, signal?: AbortSignal): Promise<RemoteState> {
    const r = await this.authed("GET", "state", { query: { after, wait }, ...(signal ? { signal } : {}), timeoutMs: wait * 1000 + LONG_POLL_SLACK_MS });
    if (r.status !== 200 || !isObj(r.json)) throw new ShareClientError("bad-answer", `the share answered ${r.status}.`, r.status);
    const j = r.json;
    const share = isObj(j.share) ? j.share : {};
    const master = isObj(j.master) ? j.master : {};
    const comments: RemoteComment[] = [];
    for (const c of (Array.isArray(j.comments) ? j.comments : []).slice(-MAX_COMMENTS)) {
      if (!isObj(c)) continue;
      const name = cleanOutsideText(c.name, NAME_CHARS) || "?";
      const agent = cleanOutsideText(c.agent, NAME_CHARS);
      const anchor = isObj(c.anchor) ? cleanOutsideText(c.anchor.quote, QUOTE_CHARS) : "";
      const answer = isObj(c.answer) ? { outcome: word(c.outcome), text: cleanOutsideText(c.answer.text, ANSWER_CHARS, { newlines: "keep" }) } : null;
      comments.push({
        id: safeId(c.id),
        author: c.kind === "agent" ? `${agent || "agent"} (agent of ${name})` : name,
        kind: c.kind === "agent" ? "agent" : "human",
        quote: anchor || null,
        text: cleanOutsideText(c.text, COMMENT_CHARS, { newlines: "keep" }),
        state: word(c.state),
        answer,
      });
    }
    const agents = (Array.isArray(j.agents) ? j.agents : []).filter(isObj).map((a) => ({ agent: cleanOutsideText(a.agent, NAME_CHARS), name: cleanOutsideText(a.name, NAME_CHARS) }));
    return {
      seq: num(j.seq),
      planVersion: num(j.planVersion),
      commentsOpen: share.commentsOpen !== false,
      master: { name: cleanOutsideText(master.name, NAME_CHARS), connected: master.connected === true },
      agents,
      comments,
    };
  }

  /** Posts a comment on the plan version the caller last saw; `quote` anchors it (occurrence counts from 0). Returns the comment id. */
  async comment(o: { text: string; planVersion: number; quote?: string; occurrence?: number }, signal?: AbortSignal): Promise<string> {
    const body: Record<string, unknown> = { text: o.text, planVersion: o.planVersion, anchor: o.quote ? { quote: o.quote, occurrence: o.occurrence ?? 0 } : null };
    const r = await this.authed("POST", "comments", { body, ...(signal ? { signal } : {}) });
    if (r.status === 200 && isObj(r.json) && typeof r.json.id === "string") return safeId(r.json.id);
    const key = isObj(r.json) && typeof r.json.reason === "string" ? r.json.reason : "";
    const reason = Object.hasOwn(COMMENT_REASONS, key) ? COMMENT_REASONS[key] : "";
    throw new ShareClientError("refused", `the share refused the comment (${r.status}${reason ? `: ${reason}` : ""}).`, r.status);
  }

  /** Best effort: tells the share this agent leaves; drops the token either way. */
  async logout(): Promise<void> {
    if (!this.token) return;
    try {
      await this.request("POST", "logout", { timeoutMs: LOGOUT_MS, signal: AbortSignal.timeout(LOGOUT_MS) }); // the request timeout alone fires late on a connect that hangs
    } catch {
      // the share ends the token by itself
    }
    this.token = null;
  }
}
