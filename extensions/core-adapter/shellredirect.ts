import * as path from "node:path";
import { contained, redirectOk, type EffectCtx } from "./effects.ts";
import { physicalTarget, resolveWord, type GateRoots } from "./pathrules.ts";
import type { ShellRedirect, ShellSegment } from "./shellast.ts";
import type { Redirect, Segment } from "./shellchain.ts";

// Keep the opener's cwd, even when a nested segment inherits the redirect, and whether the parse knows the target.
const opener = new WeakMap<ShellRedirect, { cwd: string; known: boolean }>();

export function shellRedirect(operator: string, fd: string | null, target: string, known: boolean, cwd: string | null): ShellRedirect {
  let op: ShellRedirect["op"];
  if (operator === ">&" || operator === "<&") op = /^(\d+|-)$/.test(target) ? "dup" : operator === ">&" ? "&>" : "<";
  else op = operator as ShellRedirect["op"];
  const redirect: ShellRedirect = op === "dup" && operator === "<&" ? { op, fd, target, input: true } : { op, fd, target };
  if (cwd !== null) opener.set(redirect, { cwd, known });
  return redirect;
}

/** `r` with a target the caller resolved (one variant of its brace list); the opener's cwd goes with it. A target that still holds a glob stays unknown. */
export function withTarget(r: ShellRedirect, target: string): ShellRedirect {
  const out = { ...r, target };
  const at = opener.get(r);
  if (at) opener.set(out, { cwd: at.cwd, known: at.known || !/[*?[]/.test(target) });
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

const quote = (w: string): string => (/^[A-Za-z0-9_./,:@%+=^-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`);

export function toChain(seg: ShellSegment): Segment | null {
  if (seg.redirects.some((r) => r.op === ">|" || r.op === "<>")) return null;
  const words = [seg.program, ...seg.argv];
  return { words, redirects: seg.redirects as Redirect[], text: words.map(quote).join(" ") };
}
