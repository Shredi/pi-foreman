// The names the secret-path floor (`secretPath`, floors.ts) knows and the pure text helpers of its word forms. A leaf module: it imports nothing from the gate.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { shortNameSpellings } from "./pathnorm.ts";

export const SECRET_DIRS = /(^|\/)(\.ssh|\.gnupg|\.aws|\.azure|\.config\/(?:gcloud|gh|anthropic|op)|\.kube\/config|\.docker\/config\.json|\.git-credentials|\.netrc|_netrc|\.npmrc|\.pypirc|\.password-store|\.anthropic|\.m2\/settings\.xml|Library\/Keychains|\.local\/share\/keyrings|Microsoft\/Credentials|Microsoft\/Protect|Library\/Cookies)(\/|$)/i;
/** The key-file name globs (`config/secret-paths.json`, also read by scripts/foreman_sync.py); unreadable: the inline list, which fails closed. */
export const SECRET_PATHS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "config", "secret-paths.json");
const SECRET_GLOBS_INLINE = ["*.pem", "*.key", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.kdbx", "id_rsa*", "id_dsa*", "id_ecdsa*", "id_ed25519*", "rclone.conf", ".boto", ".s3cfg", "cookies.sqlite"];
function loadSecretGlobs(): string[] {
  try {
    const v = JSON.parse(fs.readFileSync(SECRET_PATHS_FILE, "utf8")) as unknown;
    if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x !== "")) return v as string[];
  } catch {
    // fall through to the inline list
  }
  return SECRET_GLOBS_INLINE;
}
export const SECRET_GLOBS: readonly string[] = loadSecretGlobs();
export const SECRET_FILE = new RegExp(`(^|/)(${SECRET_GLOBS.map((g) => g.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")).join("|")})$`, "i");

/** A secret or key path (read or write), by the path alone. Bare names (no separator, no `~`) are not judged here. */
export const SECRET_SYSTEM = /^\/+(?:private\/+)?etc\/+(?:shadow|gshadow|master\.passwd|security\/opasswd)-?$/i;
const SECRET_REST = /(^|\/)(\.config\/hub|\.config\/glab-cli|\.pi\/extensions\/pi-permission-system|\.credentials\.json|credentials(\.[^/]*)?|(?:User Data|Application Support|\.config)\/(?:[^/]+\/){1,3}(?:Network\/)?Cookies(?:-journal)?|\.codex\/auth\.json|\.gemini\/oauth_creds\.json|\.local\/share\/opencode\/auth\.json|\.cline\/data\/secrets\.json|\.pgpass|\.my\.cnf|\.vault-token|\.terraformrc|\.oci\/config|\.kaggle\/kaggle\.json|\.cache\/huggingface\/token|\.composer\/auth\.json|\.config\/(?:containers\/auth\.json|helm\/registry\/config\.json|doctl\/config\.yaml|stripe\/config\.toml|configstore\/firebase-tools\.json)|\.fly\/config\.yml|Bitwarden CLI\/data\.json|sops\/age\/keys\.txt)(\/|$)/i;
export const SECRET_EXTRA = new RegExp(`${SECRET_SYSTEM.source}|${SECRET_REST.source}`, "i");
/** The original 8.3 names, kept in order so new names cannot crowd out old hits at the expansion limit. */
export const SECRET_NAMES = [".ssh", ".gnupg", ".aws", ".azure", ".config", "gcloud", "gh", "hub", "glab-cli", ".kube", "config", ".docker", "config.json", ".git-credentials", ".netrc", "_netrc", ".npmrc", ".pypirc", ".git", "auth.json", ".claude", ".credentials.json", "credentials", ".pi", "agent", "extensions", "pi-permission-system", ".password-store", ".anthropic", ".m2", "settings.xml", "Library", "Keychains", ".local", "share", "keyrings", "Microsoft", "Credentials", "Protect", "Cookies", "User Data", "Application Support", "Network"];
const SETTINGS_LOGIN_FILES = new Set(["auth", "token", "tokens", "access_token", "oauth_creds", "secrets"].flatMap((stem) => [`${stem}.json`, `${stem}.toml`]));
const LOGIN_SHORT_NAMES = [...new Set([
  ".codex", "auth.json", ".gemini", "oauth_creds.json", ".local", "share", "opencode", ".cline", "data", "secrets.json", ".pgpass", ".my.cnf", ".vault-token",
  ".terraformrc", ".oci", "config", ".kaggle", "kaggle.json", ".cache", "huggingface", "token", ".composer", ".config", "containers", "helm", "registry",
  "config.json", "doctl", "config.yaml", ".fly", "config.yml", "stripe", "config.toml", "configstore", "firebase-tools.json", "Bitwarden CLI", "data.json",
  "sops", "age", "keys.txt", "anthropic", "op", ...SETTINGS_LOGIN_FILES, "Application Support", "AppData", "Roaming", "Local", ...SECRET_NAMES,
])];

/** A name used for login files in settings folders, without regard to where it is. `p` uses forward slashes. */
export const settingsLoginFile = (p: string): boolean => SETTINGS_LOGIN_FILES.has(path.posix.basename(p).toLowerCase());

/** Test a normalised path for a settings login. `fromHome` means `p` is the part directly below the home folder. */
export function settingsLoginPath(p: string, fromHome = false): boolean {
  if (!settingsLoginFile(p)) return false;
  const segs = p.toLowerCase().split("/").filter(Boolean);
  const end = segs.length - 1;
  if (fromHome) {
    if (!segs[0].startsWith(".")) return false;
    const base = segs[0] === ".local" && segs[1] === "share" ? 2 : 1;
    return end >= base && end - base <= 2;
  }
  for (let i = Math.max(0, end - 4); i < end; i++) {
    if (segs[i] === "application support" && end - i <= 3) return true;
    if (segs[i] === "appdata" && end - i >= 2 &&
      (segs[i + 1] === "roaming" || (segs[i + 1] === "local" && segs[i + 2] !== "temp"))) return true;
  }
  return false;
}

export const ENV_FILE = /(^|\/)([^/]*\.env|\.env\.[^/]+)$/i;
/** A bare (separator-free) word is a secret only when it is a dotenv name itself, so `process.env` or `app.env` as an argument is not judged. `.envrc` is not a secret. */
export const ENV_BARE = /^\.env(\.[^/]+)?$/i;
export const GIT_CONFIG_FILE = /(^|\/)\.git\/config$/i;
export const ENV_EXEMPT = /\.env\.(example|sample|template)$/i;

/** Whether the text of the path `p` alone fits one of the names above, Pi's auth file or a win32 short name: cheap, wider than the floor's own test, no look at the disk. */
export function maybeSecret(p: string): boolean {
  const s = p.replaceAll("\\", "/");
  return [SECRET_DIRS, SECRET_FILE, SECRET_EXTRA, ENV_FILE, GIT_CONFIG_FILE, /~\d/i].some((r) => r.test(s)) || settingsLoginFile(s);
}

/** The OpenSSH public key types (certificates included) a `*.pub` file may start with. */
const SSH_PUB_TYPES = new Set(["ssh-rsa", "ssh-dss", "ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "sk-ssh-ed25519@openssh.com", "sk-ecdsa-sha2-nistp256@openssh.com",
  "ssh-rsa-cert-v01@openssh.com", "ssh-ed25519-cert-v01@openssh.com", "ecdsa-sha2-nistp256-cert-v01@openssh.com", "ecdsa-sha2-nistp384-cert-v01@openssh.com", "ecdsa-sha2-nistp521-cert-v01@openssh.com",
  "sk-ssh-ed25519-cert-v01@openssh.com", "sk-ecdsa-sha2-nistp256-cert-v01@openssh.com"]);
const SSH_PUB_MAX = 16 * 1024;

/** The file `file` is an SSH public key: its real path is a `*.pub` directly in the real `ssh` folder, and it is a regular file of at most 16 KiB whose every line starts with an OpenSSH public key type. Throws when it cannot be read. */
export function sshPublicKeyFile(file: string, ssh: string, fold: boolean): boolean {
  const real = fs.realpathSync(file);
  const realSsh = fs.realpathSync(ssh);
  if (!path.basename(real).endsWith(".pub") || (fold ? path.dirname(real).toLowerCase() !== realSsh.toLowerCase() : path.dirname(real) !== realSsh)) return false;
  const fd = fs.openSync(real, "r");
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size === 0 || st.size > SSH_PUB_MAX) return false;
    const buf = Buffer.alloc(st.size);
    if (fs.readSync(fd, buf, 0, st.size, 0) !== st.size) return false;
    const lines = buf.toString("utf8").split(/\r?\n/).filter((l) => l.trim() !== "" && !l.trim().startsWith("#"));
    return lines.length > 0 && lines.every((l) => SSH_PUB_TYPES.has(l.trim().split(/\s+/)[0]));
  } finally {
    fs.closeSync(fd);
  }
}

/** The files curl's `@file` forms name: `@.env`, `-d@.env`, `--data=@.env`, `f=@.env`, `name@.env` read the file after the first `@` (a prefix with a `/` is a path itself), `f=<.env` sends its content. */
export function atFiles(w: string): string[] {
  // and `-F` form values: `f=@.env;type=x`, `f=@.env\;filename=y` (the `;` parameters are no part of the file)
  const at = /^([^@/\s]*)@(.+)$/.exec(w) ?? /^[^@/\s=]+=<(.+)$/.exec(w);
  if (!at) return [];
  const unq = (f: string): string => f.trim().replace(/[\\/]?;.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");
  // a `-F` value may list several files: `f=@a.json,.env` (only the form shape; `-d@a,b` is one name); split on `,` first, then strip each part's `;…` parameters
  return /=[@<]/.test(w) ? at[at.length - 1].split(",").map(unq) : [unq(at[at.length - 1])];
}

/**
 * How `secretPath` treats a link on the way: `follow` also judges the place the path leads to, `self` the place of the link itself (a plain `rm link` removes the link,
 * not its target), `off` only the word (search data, paths inside a git object).
 */
export type LinkCheck = "follow" | "self" | "off";

/** The value of `--flag=path`, `NAME=path` and `-fpath`, as a list of one or none. */
function flagValue(w: string): string[] {
  const value = /^(?:-{1,2}[\w-]+|[A-Za-z_]\w*)=(.+)$/.exec(w)?.[1] ?? /^-[A-Za-z](.+)$/.exec(w)?.[1];
  return value !== undefined ? [value] : [];
}

/** The paths directly inside a word: the files of its `@file` or form value, and its flag value. */
export const wordFiles = (w: string): string[] => [...atFiles(w), ...flagValue(w)];

const AT_LIMIT = 256;

/** Walk `atFiles` in order, entering each word before its files and leaving it after them. `null`: another level exists past the limit. */
function* atLevels(word: string, normalise: (w: string) => string = (w) => w): Generator<{ word: string; text: string; enter: boolean } | null> {
  const todo: { word: string; depth: number; text?: string }[] = [{ word, depth: 0 }];
  const seen = new Map<string, number>();
  while (todo.length > 0) {
    const { word, depth, text } = todo.pop()!;
    if (text !== undefined) {
      yield { word, text, enter: false };
      continue;
    }
    if (depth > AT_LIMIT) {
      yield null;
      return;
    }
    if ((seen.get(word) ?? -1) >= depth) continue;
    seen.set(word, depth);
    const spelling = normalise(word);
    yield { word, text: spelling, enter: true };
    todo.push({ word, depth, text: spelling });
    const files = atFiles(spelling);
    for (let i = files.length - 1; i >= 0; i--) todo.push({ word: files[i], depth: depth + 1 });
  }
}

/** Test the inner names first. The floor supplies the read exceptions and the location-aware login checks. */
export function secretNameMatch(word: string, env: { platform?: string; segCwd?: string | null }, slash: (p: string) => string, except: (p: string) => boolean, auth: (p: string) => boolean, settings: (p: string) => boolean): { x: string; word: string } | "cut" | null {
  for (const step of atLevels(word, (w) => slash(w.replace(/^(["'])(.*)\1$/, "$2")))) {
    if (step === null) return "cut";
    if (step.enter) continue;
    const w = step.text;
    const m = /^-{1,2}[\w-]+=(.+)$/.exec(w);
    const x = m ? m[1] : w;
    const pathLike = x.includes("/") || x.startsWith("~");
    const bareEnv = !pathLike && ENV_BARE.test(x) && !ENV_EXEMPT.test(x);
    if (pathLike && except(x)) continue;
    let bad = bareEnv || (pathLike && (GIT_CONFIG_FILE.test(x) || SECRET_DIRS.test(x) || SECRET_FILE.test(x) || SECRET_EXTRA.test(x) || (ENV_FILE.test(x) && !ENV_EXEMPT.test(x))));
    const shorts = pathLike ? shortNameSpellings(env.platform ?? process.platform, x, SECRET_NAMES) : [];
    if (!bad) bad = shorts.some((s) => GIT_CONFIG_FILE.test(s) || SECRET_DIRS.test(s) || SECRET_EXTRA.test(s));
    // A parent component can spell a system secret even though the unnormalised text does not.
    if (!bad && pathLike && !x.startsWith("~") && !/[$`]/.test(x)) {
      const lex = x.startsWith("/") ? path.posix.normalize(x) : env.segCwd ? path.posix.resolve(slash(env.segCwd), x) : null;
      if (lex !== null && lex !== x && SECRET_SYSTEM.test(lex)) bad = true;
    }
    if (!bad && pathLike) {
      bad = [x, ...shorts].some((v) => auth(v) || settings(v));
      if (!bad) bad = shortNameSpellings(env.platform ?? process.platform, x, LOGIN_SHORT_NAMES).some((v) =>
        GIT_CONFIG_FILE.test(v) || SECRET_DIRS.test(v) || SECRET_EXTRA.test(v) || auth(v) || settings(v));
    }
    if (bad) return { x, word: step.word };
  }
  return null;
}

/** The paths a word may hold for the link check: the word itself, the file of an `@file` or form value, and the value of `--flag=path`, `NAME=path` and `-fpath`. */
export function linkWords(w: string): { list: string[]; cut: boolean } {
  const list: string[] = [];
  for (const step of atLevels(w)) {
    if (step === null) return { list, cut: true };
    if (step.enter) list.push(step.word);
    else for (const value of flagValue(step.word)) list.push(value);
  }
  return { list, cut: false };
}
