import { contained, redirectOk, type EffectCtx } from "./effects.ts";
import { physicalTarget, resolveWord, type GateRoots } from "./pathrules.ts";
import type { ShellRedirect, ShellSegment } from "./shellast.ts";
import type { Redirect, Segment } from "./shellchain.ts";

// Keep the opener's cwd for a known target, even when a nested segment inherits the redirect.
const opener = new WeakMap<ShellRedirect, string>();

export function shellRedirect(operator: string, fd: string | null, target: string, known: boolean, cwd: string | null): ShellRedirect {
  let op: ShellRedirect["op"];
  if (operator === ">&" || operator === "<&") op = /^(\d+|-)$/.test(target) ? "dup" : operator === ">&" ? "&>" : "<";
  else op = operator as ShellRedirect["op"];
  const redirect: ShellRedirect = op === "dup" && operator === "<&" ? { op, fd, target, input: true } : { op, fd, target };
  if (known && cwd !== null) opener.set(redirect, cwd);
  return redirect;
}

/** A child may pass the outside-write fence on `..` only when downstream checks use the opener's cwd. */
export function redirectContained(r: ShellRedirect, s: ShellSegment, ec: EffectCtx, env: { cwd: string; platform: string; roots: GateRoots }): boolean {
  const cwd = s.cwd ?? env.cwd;
  if (env.roots.child && r.target.split(/[\\/]/).includes("..")) {
    if (s.cwd === null || opener.get(r) !== s.cwd) return false;
    const text = resolveWord(env.platform, cwd, r.target);
    const physical = physicalTarget(env.platform, cwd, r.target, env.roots.realpath);
    return text !== null && physical !== null && contained(ec, env.cwd, text, true) && contained(ec, env.cwd, physical, true);
  }
  return redirectOk(r as Redirect, ec, cwd, ec.scratch ?? [], env.platform) || contained(ec, cwd, r.target, true);
}

const quote = (w: string): string => (/^[A-Za-z0-9_./,:@%+=^-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`);

export function toChain(seg: ShellSegment): Segment | null {
  if (seg.redirects.some((r) => r.op === ">|" || r.op === "<>")) return null;
  const words = [seg.program, ...seg.argv];
  return { words, redirects: seg.redirects as Redirect[], text: words.map(quote).join(" ") };
}
