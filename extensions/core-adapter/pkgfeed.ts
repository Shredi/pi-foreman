// What the package update check accepts from settings, clones and servers, and how it calls them: package names, source strings, git addresses,
// ref names, and the environment that keeps git and npm from ever asking a question. No Pi import, no file access.

const NAME = /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/i;
export const isPackageName = (v: unknown): v is string => typeof v === "string" && v.length <= 214 && NAME.test(v);

/** A branch or tag name for one ls-remote call and for display: a plain ASCII subset of what git allows. */
export const isRefName = (v: unknown): v is string => typeof v === "string" && /^[\w.+@#=,][\w./+@#=,-]{0,199}$/.test(v);
export const isTagName = (v: unknown): v is string => typeof v === "string" && /^[\w.+-]{1,64}$/.test(v);
export const isCommit = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);

const PRINTABLE = /^[\x21-\x7e]{1,2048}$/;
const HOST = /^(?:[A-Za-z0-9][A-Za-z0-9.-]*|\[[0-9A-Fa-f:.]+\])(?::\d+)?$/;

/**
 * True for an address the check may call and store: `https://` without user info, `ssh://` without a password, `git@host:path`. Everything else
 * (http, git, file, `ext::` and other transport helpers, local paths) is refused, and so is any credential in the address.
 */
export function isFeedUrl(url: unknown): url is string {
  if (typeof url !== "string" || !PRINTABLE.test(url)) return false;
  if (/^git@[A-Za-z0-9][A-Za-z0-9.-]*:[^:]/.test(url)) return !url.includes("::");
  const m = /^(https|ssh):\/\/([^/?#\\]+)[/?#]/.exec(url);
  if (!m) return false;
  const at = m[2]!.lastIndexOf("@");
  const user = at < 0 ? null : m[2]!.slice(0, at);
  if (user !== null && (m[1] === "https" || !/^[A-Za-z0-9._-]+$/.test(user) || user.startsWith("-"))) return false;
  return HOST.test(m[2]!.slice(at + 1));
}

/** The version part of an `npm:` source: "" without one, null when it is not a plain version, range or dist tag (an alias, address or path). */
export function npmSpecOf(source: string): { name: string; spec: string } | null {
  const m = /^npm:\s*(@?[^@]+)(?:@(.+))?$/.exec(source.trim());
  if (!m || !isPackageName(m[1]!.trim())) return null;
  const spec = (m[2] ?? "").trim();
  return spec.length <= 128 && /^[\w .*+<>=~^|-]*$/.test(spec) && !spec.startsWith("-") ? { name: m[1]!.trim(), spec } : null;
}

/** True for a source Pi installs with git: the `git:` prefix or an address with a scheme Pi knows. Everything but these and `npm:` is a local path. */
export const isGitSource = (source: string): boolean => /^\s*(?:git:|(?:https?|ssh):\/\/)/i.test(source);

/** The ref a git source names after its path (`@v1.0.0`, `#main`), or null: the split Pi makes. */
export function gitRefOf(source: string): string | null {
  const url = source.trim().replace(/^git:(?!\/\/)\s*/, "");
  const path = /^git@[^:]+:(.*)$/.exec(url)?.[1] ?? url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^[^/]*/, "");
  return /^[^@#]*[@#](.+)$/.exec(path)?.[1] ?? null;
}

/** True for a `packages` source string that may be stored and shown: an npm spec, or a git source whose address passes `isFeedUrl`. */
export function isPlainSource(source: unknown): source is string {
  if (typeof source !== "string" || !/^[\x20-\x7e]{1,2048}$/.test(source)) return false;
  if (source.startsWith("npm:")) return npmSpecOf(source) !== null;
  const url = source.trim().replace(/^git:(?!\/\/)\s*/, "");
  // Pi reads `git:host/owner/repo` as https
  return isFeedUrl(/^[a-z][a-z0-9+.-]*:|^git@/i.test(url) ? url : `https://${url}`);
}

const SET: Record<string, string> = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
  GIT_ALLOW_PROTOCOL: "https:ssh",
  GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
  npm_config_yes: "false",
};

/** `base` with every prompt of git, ssh, the credential manager and npm switched off. The user's own git and npm configuration stays in force. */
export function quietEnv(base: Record<string, string | undefined>): Record<string, string> {
  const names = new Set(Object.keys(SET).map((k) => k.toLowerCase()));
  const kept = Object.entries(base).filter((e): e is [string, string] => typeof e[1] === "string" && !names.has(e[0].toLowerCase()));
  return { ...Object.fromEntries(kept), ...SET };
}
