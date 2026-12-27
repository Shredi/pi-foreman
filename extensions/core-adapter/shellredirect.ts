import * as path from "node:path";
import { contained, redirectOk, type EffectCtx } from "./effects.ts";
import { physicalTarget, resolveWord, type GateRoots } from "./pathrules.ts";
import type { ShellSegment } from "./shellast.ts";
import type { Redirect, Segment } from "./shellchain.ts";
import { BRACE_LIMIT, braceVariants, type TargetFacts, type WordName, type WordNames } from "./secretoperand.ts";

export interface ShellRedirect {
  /** `dup` is an fd duplication (`2>&1`, target the fd or `-`). */
  op: ">" | ">>" | "&>" | "&>>" | "<" | "<>" | ">|" | "dup";
  fd: string | null;
  target: string;
  /** Set on a `dup` written `<&` (an input dup: it replaces the fd's input). */
  input?: true;
}

// Keep the opener's cwd (null: unknown), even when a nested segment inherits the redirect, whether the parse knows the target, and the names of a target that is not literal.
const opener = new WeakMap<ShellRedirect, { cwd: string | null; known: boolean; names?: WordNames }>();

export function shellRedirect(operator: string, fd: string | null, target: string, known: boolean, cwd: string | null, names?: WordNames): ShellRedirect {
  let op: ShellRedirect["op"];
  if (operator === ">&" || operator === "<&") op = /^(\d+|-)$/.test(target) ? "dup" : operator === ">&" ? "&>" : "<";
  else op = operator as ShellRedirect["op"];
  const redirect: ShellRedirect = op === "dup" && operator === "<&" ? { op, fd, target, input: true } : { op, fd, target };
  opener.set(redirect, { cwd, known, names });
  return redirect;
}

/** The names of the target of `r` as the shell reads it, and the folder it is opened in. */
export function targetFacts(r: ShellRedirect): TargetFacts {
  const at = opener.get(r);
  return { names: at?.names, cwd: at?.cwd, read: r.op === "<", dup: r.op === "dup" };
}

/**
 * The names of the target of `r` a check can place: literal but for wildcards (or a `$FOREMAN_SCRATCH` form), absolute or under a known folder. Each is decided on its own: an open
 * name in a list hides no other. A name behind an unquoted `~` is never placed (`unreadTarget`).
 */
export function placedNames(r: ShellRedirect, seg: ShellSegment): WordName[] {
  const out: WordName[] = [];
  for (const n of opener.get(r)?.names?.list ?? []) {
    if (n.opens.some((o) => !o.glob && (seg.harnessRebound?.includes("FOREMAN_SCRATCH") || !/^\$\{?FOREMAN_SCRATCH\}?$/.test(n.text.slice(o.at, o.end))))) continue;
    if (!n.tilde && n.text !== "" && (seg.cwd !== null || path.isAbsolute(n.text) || path.win32.isAbsolute(n.text))) out.push(n);
  }
  return out;
}

/** The shell reads a name in the target of `r` that no check can place, however the word is quoted: one that starts with an unquoted `~`, or one behind the limit of a brace list. */
export function unreadTarget(r: ShellRedirect): boolean {
  const names = opener.get(r)?.names;
  return !!names && (names.cut || names.list.some((n) => n.tilde));
}

/** `r` with a target the caller resolved (one variant of its brace list); the opener's cwd goes with it. A target that still holds a glob stays unknown (`glob`: the caller knows whether it does). */
export function withTarget(r: ShellRedirect, target: string, glob = /[*?[]/.test(target)): ShellRedirect {
  const out = { ...r, target };
  const at = opener.get(r);
  if (at) opener.set(out, { cwd: at.cwd, known: at.known || !glob });
  return out;
}

/** A child may pass the outside-write fence on `..` only when downstream checks use the opener's cwd. */
export function redirectContained(r: ShellRedirect, s: ShellSegment, ec: EffectCtx, env: { cwd: string; platform: string; roots: GateRoots }): boolean {
  const cwd = s.cwd ?? env.cwd;
  if (env.roots.child && r.target.split(/[\\/]/).includes("..")) {
    const at = opener.get(r);
    if (s.cwd === null || !at?.known || at.cwd !== s.cwd) return false;
    const text = resolveWord(env.platform, cwd, r.target);
    const physical = physicalTarget(env.platform, cwd, r.target, env.roots.realpath);
    return text !== null && physical !== null && contained(ec, env.cwd, text, true) && contained(ec, env.cwd, physical, true);
  }
  return redirectOk(r as Redirect, ec, cwd, ec.scratch ?? [], env.platform) || contained(ec, cwd, r.target, true);
}

/** One write word that does not resolve (see `unresolvedShellWriteWords` in defaults.ts); a `$FOREMAN_SCRATCH` form without another variable or brace counts as resolved. */
export function unresolvedWord(seg: ShellSegment, platform: string, word: string): boolean {
  // the variable is the scratch dir only while the line has not rebound it (`harnessRebound`); after that it is unknown
  const w = seg.harnessRebound?.includes("FOREMAN_SCRATCH") ? word : word.replace(/\$\{?FOREMAN_SCRATCH\}?/g, "");
  const open = /[$`]|\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(w);
  if (w !== word && !open) return false;
  return open || (seg.cwd === null && !path.isAbsolute(w) && !path.win32.isAbsolute(w)) || resolveWord(platform, seg.cwd ?? "/", w) === null;
}

/** `unresolvedWord` of a word that may be a comma brace list: one variant that does not resolve is enough, and so is a list cut at the limit. */
export function unresolvedList(seg: ShellSegment, platform: string, word: string): boolean {
  const vs = braceVariants(word);
  return vs.length > 1 && vs.length < BRACE_LIMIT ? vs.some((v) => unresolvedWord(seg, platform, v)) : unresolvedWord(seg, platform, word);
}

/**
 * The spellings of a write redirect the outside check reads: the target as written, and each variant of a comma brace list (zsh writes them all) when all of them resolve.
 * `known` segments are always read as written; of any other segment a target that does not resolve is left to the judge (`danger-write-outside`). The names the shell makes of the
 * target come in addition, each on its own (`placedNames`).
 */
export function redirectSpellings(r: ShellRedirect, s: ShellSegment, platform: string, known: boolean): ShellRedirect[] {
  const names = placedNames(r, s).map((n) => withTarget(r, n.text, n.opens.some((o) => o.glob)));
  const vs = braceVariants(r.target);
  if (vs.length > 1 && vs.length < BRACE_LIMIT && !vs.some((v) => unresolvedWord(s, platform, v))) return [known ? r : withTarget(r, r.target), ...vs.map((v) => withTarget(r, v)), ...names];
  return known || !unresolvedWord(s, platform, r.target) ? [r, ...names] : names;
}

const quote = (w: string): string => (/^[A-Za-z0-9_./,:@%+=^-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`);

export function toChain(seg: ShellSegment): Segment | null {
  if (seg.redirects.some((r) => r.op === ">|" || r.op === "<>")) return null;
  const words = [seg.program, ...seg.argv];
  return { words, redirects: seg.redirects as Redirect[], text: words.map(quote).join(" ") };
}
