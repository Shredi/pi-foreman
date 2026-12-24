// Version rule of the package update check: semver 2.0 precedence, with every string from a feed treated as untrusted (strict form, at most 64
// characters). `vkey` of foreman-update-check.ts drops prerelease ids, so it cannot decide between 1.0.0-rc.1 and 1.0.0.

export const VERSION_MAX = 64;

export interface Semver {
  core: [string, string, string];
  /** Prerelease identifiers; empty for a stable version. */
  pre: string[];
}

const NUM = "0|[1-9]\\d*";
const ID = `(?:${NUM}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const SEMVER = new RegExp(`^(${NUM})\\.(${NUM})\\.(${NUM})(?:-(${ID}(?:\\.${ID})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`);

/** The parsed version, or null for anything that is not a semver string of at most 64 characters. */
export function parseSemver(text: unknown): Semver | null {
  if (typeof text !== "string" || text.length > VERSION_MAX) return null;
  const m = SEMVER.exec(text);
  return m ? { core: [m[1]!, m[2]!, m[3]!], pre: m[4] ? m[4].split(".") : [] } : null;
}

/** The version a tag names, with an optional leading `v`; null when it names none. */
export function tagVersion(tag: unknown): string | null {
  if (typeof tag !== "string" || tag.length > VERSION_MAX) return null;
  const version = tag.replace(/^v/, "");
  return parseSemver(version) ? version : null;
}

/** Decimal strings without leading zeros, of any length. */
const compareNumbers = (a: string, b: string): number => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

function compareIds(a: string, b: string): number {
  const [an, bn] = [/^\d+$/.test(a), /^\d+$/.test(b)];
  if (an && bn) return compareNumbers(a, b);
  if (an !== bn) return an ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Semver 2.0 precedence: below 0, 0 or above 0. Build metadata does not count. */
export function compareSemver(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) {
    const c = compareNumbers(a.core[i]!, b.core[i]!);
    if (c) return c;
  }
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const c = compareIds(a.pre[i]!, b.pre[i]!);
    if (c) return c;
  }
  return a.pre.length - b.pre.length;
}

/** True when `candidate` may be offered over `installed`: it is above it, and a prerelease only over an installed prerelease. */
export function isOffer(candidate: string, installed: string): boolean {
  const [c, i] = [parseSemver(candidate), parseSemver(installed)];
  return !!c && !!i && (!c.pre.length || i.pre.length > 0) && compareSemver(c, i) > 0;
}

/** The highest version among `versions`; anything that is not semver is passed over. Null when none is. */
export function highest(versions: readonly unknown[]): string | null {
  let best: { text: string; v: Semver } | null = null;
  for (const text of versions) {
    const v = parseSemver(text);
    if (v && (!best || compareSemver(v, best.v) > 0)) best = { text: text as string, v };
  }
  return best?.text ?? null;
}
