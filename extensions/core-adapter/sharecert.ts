// The self-signed TLS certificate of the share server (plan-sharing D5, D6): ECDSA P-256, one fixed DER shape written by hand (Node has no certificate builder,
// `openssl` is missing on Windows), CA:FALSE, valid for this machine's names only. Stored under `<state>/share/tls/`; the key file is 0600 (POSIX).
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { domainToASCII } from "node:url";
import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { writeTextAtomic } from "./statefile.ts";

const win = process.platform === "win32";
const HOUR_MS = 3_600_000;
export const CERT_BACKDATE_MS = HOUR_MS;
export const CERT_VALID_DAYS = 730;

export interface ShareCert {
  certPem: string;
  keyPem: string;
  /** SHA-256 fingerprint of the certificate as Node prints it: upper-case hex pairs joined by colons. */
  fingerprint256: string;
  /** End of validity, epoch ms. */
  notAfter: number;
  /** The SAN entries (DNS names and IP addresses). */
  names: string[];
}
export interface ShareCertResult extends ShareCert {
  /** True when this call wrote a new certificate. */
  created: boolean;
}
export interface ShareCertOpts {
  /** The share state dir (`shareStateDir(agentDir)`). */
  stateDir: string;
  /** The share host name (`pages.share.host`); default `os.hostname()`. */
  host?: string;
  /** Injectable clock, epoch ms. */
  now?: () => number;
}

/** `<agent dir>/pi-foreman/state/share`: the folder of all share state (D8a keeps it out of the main session's automatic read allow). */
export const shareStateDir = (agentDir: string): string => path.join(agentDir, "pi-foreman", "state", "share");
export const tlsDir = (stateDir: string): string => path.join(stateDir, "tls");
export const certFile = (stateDir: string): string => path.join(tlsDir(stateDir), "cert.pem");
export const keyFile = (stateDir: string): string => path.join(tlsDir(stateDir), "key.pem");

// ---------------------------------------------------------------- DER

const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
};
const seq = (...p: Buffer[]): Buffer => der(0x30, ...p);
const oid = (hex: string): Buffer => der(0x06, Buffer.from(hex, "hex"));
const OID_ECDSA_SHA256 = "2a8648ce3d040302";
const OID_CN = "550403";
const OID_SKI = "551d0e";
const OID_KEY_USAGE = "551d0f";
const OID_SAN = "551d11";
const OID_BASIC = "551d13";
const OID_EKU = "551d25";
const OID_SERVER_AUTH = "2b06010505070301";

const utcTime = (ms: number): Buffer => {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, "0");
  return der(0x17, Buffer.from(`${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`, "ascii"));
};

/** An extension: OID, optional critical flag, the value wrapped in an OCTET STRING. */
const ext = (o: string, critical: boolean, value: Buffer): Buffer => seq(oid(o), ...(critical ? [der(0x01, Buffer.from([0xff]))] : []), der(0x04, value));

/** The raw bytes of an IPv4 or IPv6 address that `net.isIP` accepts (a zone id is dropped). */
function ipBytes(ip: string): Buffer {
  const addr = ip.split("%")[0];
  if (net.isIP(addr) === 4) return Buffer.from(addr.split(".").map(Number));
  let head = addr;
  const tail: number[] = [];
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (v4) {
    const b = v4[1].split(".").map(Number);
    head = addr.slice(0, -v4[1].length) + ((b[0] << 8) | b[1]).toString(16) + ":" + ((b[2] << 8) | b[3]).toString(16);
  }
  const [l, r] = head.split("::");
  const left = l ? l.split(":") : [];
  const right = r === undefined ? [] : r ? r.split(":") : [];
  const fill = r === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array(fill).fill("0"), ...right].map((g) => parseInt(g, 16));
  for (const g of groups) tail.push(g >> 8, g & 0xff);
  return Buffer.from(tail);
}

/** A host as written in a SAN: trimmed, brackets off, lower case. */
const normName = (h: string): string => h.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();

/** A DNS name as the certificate carries it: IDNA ASCII (punycode); an IP address stays as it is. A name that has no ASCII form is refused. */
function sanDnsName(name: string): string {
  if (net.isIP(name.split("%")[0])) return name;
  const ascii = domainToASCII(name);
  if (ascii.length === 0) throw new Error(`the host name "${name}" is not a valid DNS name or IP address`);
  return ascii;
}

/** The SAN names of a certificate for `host`: the host (or the machine's name), `localhost`, `127.0.0.1`, `::1`, without duplicates. */
export function sanNamesFor(host?: string): string[] {
  const first = sanDnsName(normName(host || os.hostname()));
  return [...new Set([first, "localhost", "127.0.0.1", "::1"].filter((n) => n.length > 0))];
}

/** Builds the certificate (DER) for the given names and public key; `sign` signs the TBS bytes. Exported for the tests. */
export function buildCertDer(o: { names: string[]; spki: Buffer; cn: string; notBefore: number; notAfter: number; sign(tbs: Buffer): Buffer }): Buffer {
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;
  const algId = seq(oid(OID_ECDSA_SHA256));
  const name = seq(der(0x31, seq(oid(OID_CN), der(0x0c, Buffer.from(o.cn, "utf8")))));
  const san = seq(...o.names.map((n) => (net.isIP(n.split("%")[0]) ? der(0x87, ipBytes(n)) : der(0x82, Buffer.from(n, "ascii")))));
  // the uncompressed EC point is the BIT STRING content at the end of the SPKI
  const point = o.spki.subarray(o.spki.length - 65);
  const extensions = seq(
    ext(OID_BASIC, true, seq()),
    ext(OID_KEY_USAGE, true, der(0x03, Buffer.from([0x07, 0x80]))),
    ext(OID_EKU, false, seq(oid(OID_SERVER_AUTH))),
    ext(OID_SKI, false, der(0x04, createHash("sha1").update(point).digest())),
    ext(OID_SAN, false, san),
  );
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    algId,
    name,
    seq(utcTime(o.notBefore), utcTime(o.notAfter)),
    name,
    o.spki,
    der(0xa3, extensions),
  );
  return seq(tbs, algId, der(0x03, Buffer.concat([Buffer.from([0]), o.sign(tbs)])));
}

const pem = (label: string, buf: Buffer): string => `-----BEGIN ${label}-----\n${buf.toString("base64").replace(/(.{64})/g, "$1\n").replace(/\n$/, "")}\n-----END ${label}-----\n`;

/** An IP as the user writes it: IPv6 in its short form (Node prints the long one). */
const canonIp = (ip: string): string => (net.isIP(ip) === 6 ? new URL(`http://[${ip}]`).hostname.slice(1, -1) : ip);

function describe(certPem: string, keyPem: string): ShareCert {
  const x = new X509Certificate(certPem);
  const names = x.subjectAltName ? x.subjectAltName.split(", ").map((e) => (e.startsWith("IP Address:") ? canonIp(e.slice(11)) : e.replace(/^DNS:/, ""))) : [];
  return { certPem, keyPem, fingerprint256: x.fingerprint256, notAfter: x.validToDate.getTime(), names };
}

// ---------------------------------------------------------------- store

function ensureDirs(stateDir: string): void {
  for (const d of [stateDir, tlsDir(stateDir)]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    if (!win) {
      try {
        fs.chmodSync(d, 0o700);
      } catch {
        // not ours to change
      }
    }
  }
}

/** The stored certificate and key, or null when one is missing or unreadable. */
export function readShareCert(stateDir: string): ShareCert | null {
  try {
    return describe(fs.readFileSync(certFile(stateDir), "utf8"), fs.readFileSync(keyFile(stateDir), "utf8"));
  } catch {
    return null;
  }
}

/** Writes a new certificate and key (replacing any). */
export function renewShareCert(o: ShareCertOpts): ShareCertResult {
  const now = (o.now ?? Date.now)();
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const names = sanNamesFor(o.host);
  const cn = `pi-foreman share ${os.hostname()}`.slice(0, 64);
  const certDer = buildCertDer({
    names,
    spki: publicKey.export({ type: "spki", format: "der" }),
    cn,
    notBefore: now - CERT_BACKDATE_MS,
    notAfter: now + CERT_VALID_DAYS * 24 * HOUR_MS,
    sign: (tbs) => sign("sha256", tbs, { key: privateKey, dsaEncoding: "der" }),
  });
  const certPem = pem("CERTIFICATE", certDer);
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  ensureDirs(o.stateDir);
  writeTextAtomic(keyFile(o.stateDir), keyPem);
  writeTextAtomic(certFile(o.stateDir), certPem);
  return { ...describe(certPem, keyPem), created: true };
}

/** The stored certificate; a new one when none is stored or the stored one is expired. A valid one is never renewed (D6: renewal is the owner's act). */
export function ensureShareCert(o: ShareCertOpts): ShareCertResult {
  const have = readShareCert(o.stateDir);
  if (have && have.notAfter > (o.now ?? Date.now)()) return { ...have, created: false };
  return renewShareCert(o);
}

/** D6: whether the certificate names `host` (a DNS name or an IP address) in its SAN. */
export function certCoversHost(certPem: string, host: string): boolean {
  try {
    const x = new X509Certificate(certPem);
    const h = sanDnsName(normName(host));
    return net.isIP(h.split("%")[0]) ? x.checkIP(h.split("%")[0]) !== undefined : x.checkHost(h, { subject: "never" }) !== undefined;
  } catch {
    return false;
  }
}
