// Triage enforced (plan D10): the foreman records a tier before it changes workspace files
// itself, and only a trivial task lets it do so. `foreman_triage` records the tier; the gate in
// the tool_call hook refuses write, edit, foreman_move (source and destination) and foreman_copy
// (destination) on paths inside the workspace while the tier is untriaged (config default or
// only escalated by a signal) or standard/heavy. `.workflow/**` (ledger, notes) stays writable.
//
// Paths: as given (including Pi's edit fallbacks) and with symlinks resolved (fs.realpathSync.native, so Windows
// short names and `\\?\` forms compare too; deepest existing ancestor plus the missing tail), each checked against the workspace root as given and resolved. Either one
// inside counts, so a symlink cannot carry a write into the workspace. The `.workflow` exemption
// holds only when the resolved target is below the resolved root's real `.workflow` folder, so a
// link inside `.workflow` cannot carry a write out of it.
//
// LIMIT (documented, design/architecture.md): shell writes are not gated here but by
// scripts/shell_write_guard.py (string scan, blind spots listed there); the OS boundary covers the rest.
import * as fs from "node:fs";
import * as path from "node:path";
import type { CeremonyState, Tier } from "./ceremony.ts";
import { resolveToolPath } from "./payload.ts";
import { toolPath, toolPathCandidates } from "./pathnorm.ts";
import { floorOf, isRisk, riskSet } from "./tierfloor.ts";
import { cleanDialogText } from "./dialogtext.ts";
import { workspaceOf } from "./python.ts";

export const TRIAGE_TOOL = "foreman_triage";
export const GATED_TOOLS = new Set(["write", "edit", "foreman_move", "foreman_copy"]);
/** Tools that act outward (no workspace path): refused untriaged. */
export const OUTWARD_TOOLS = new Set(["pr_create", "pr_attach"]);
const RANK: Record<Tier, number> = { trivial: 0, standard: 1, heavy: 2 };

/** A tier counts as triaged once the foreman, the user or a ledger header recorded one (a later escalation keeps it). */
export function isTriaged(c: CeremonyState): boolean {
  return c.triaged === true || c.source === "foreman" || c.source === "user" || c.source === "ledger";
}

/** Why `foreman_triage` refused a call (a trace and test key; a refused call changes nothing). */
export type TriageRefusal = "risk_required" | "user_tier" | "below_floor" | "review_failed" | "review_running" | "checkpoint_pending";

/** What the session knows that a lowering depends on: the review state and the checkpoint record (index.ts reads them, this module only decides). */
export interface TriageFacts {
  /** The `risk` field of the call: undefined = absent, an empty list = the explicit "none". Already checked against the closed list. */
  risk?: readonly string[];
  /** A checkout's last review is FAIL, or a `[review_loop]` stop stands. */
  reviewFailed: boolean;
  /** A reviewer run launched by this session has not ended (its verdict may still be FAIL). Unset = false. */
  reviewRunning?: boolean;
  /** `ok`: no checkpoint record, or an approved current plan version; `pending`: the owner was asked and has not approved (pending, revise, rejected); `changed`: approved, but the plan changed or is gone. */
  checkpoint: "ok" | "pending" | "changed";
}

export const SCOPE_MAX = 300;

/** A supplied scope is either valid and cleaned, or rejected before any decision. */
export function triageScope(raw: unknown, risk: readonly string[] | undefined) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some((k) => k !== "what" && k !== "why" && k !== "risks")) return null;
  const { what, why, risks } = raw as Record<string, unknown>;
  if (typeof what !== "string" || typeof why !== "string") return null;
  const cleanWhat = cleanDialogText(what);
  const cleanWhy = cleanDialogText(why);
  if (!cleanWhat || !cleanWhy || Array.from(cleanWhat).length > SCOPE_MAX || Array.from(cleanWhy).length > SCOPE_MAX) return null;
  if (risks !== undefined && (!Array.isArray(risks) || !risks.every((r) => isRisk(r) && !risk?.includes(r)))) return null;
  return { what: cleanWhat, why: cleanWhy, risks: riskSet((risks ?? []) as string[]) };
}

/**
 * `foreman_triage` refusals in this order; a refused call changes nothing:
 *   risk_required       a lowering (the tier's source is not the config default) without the `risk` field (an empty list is allowed)
 *   user_tier           the user set the tier with /ceremony: the foreman neither raises above it nor lowers it
 *   below_floor         the target is below the floor of a declared or earlier recorded risk tag (tierfloor.ts)
 *   review_failed       a lowering while the last review failed or a review-loop stop stands
 *   review_running      a lowering while a reviewer run of this session is still active (its verdict is not in yet)
 *   checkpoint_pending  a lowering while the owner was asked to approve a plan and has not approved its current version
 * "Lowering" for the last three is a target below the current tier, the first triage from the default included: a lower tier is never a way around a check.
 */
export function triageRefusals(c: CeremonyState, tier: Tier, f: TriageFacts): { error: string; code: TriageRefusal }[] {
  const lower = RANK[tier] < RANK[c.tier];
  const fail = (code: TriageRefusal, error: string) => ({ error: `pi-foreman: ${error}`, code });
  if (c.source !== "default" && lower && f.risk === undefined) {
    return [fail("risk_required", `foreman_triage refused [risk_required]: the tier is ${c.tier}; lowering it to ${tier} needs the \`risk\` field, the risk kinds of this task (guard, permission, security, parser, concurrency, design, format, migration, delete; an empty list [] says none). Call it again with \`risk\`.`)];
  }
  if (c.userTier && (RANK[tier] > Math.max(RANK[c.userTier], RANK[c.tier]) || lower)) {
    return [fail("user_tier", `foreman_triage refused [user_tier]: the user set the tier to ${c.userTier} with /ceremony; foreman_triage neither raises it above that nor lowers it. Go on at ${c.tier}, or ask the user, who can set the tier with /ceremony.`)];
  }
  const refusals: ReturnType<typeof triageRefusals> = [];
  const hint = " If part of the task dropped, call again with `scope` and the owner decides.";
  const floor = floorOf(riskSet(c.risks, f.risk ?? []));
  if (floor && RANK[tier] < RANK[floor.tier]) {
    refusals.push(fail("below_floor", `foreman_triage refused [below_floor]: the risk kind \`${floor.tag}\` keeps the tier at ${floor.tier} or higher, so ${tier} is not possible. Triage at ${floor.tier}, or leave \`${floor.tag}\` out of \`risk\` if the task does not touch it (a kind recorded earlier stays).${hint}`));
  }
  if (lower && f.reviewFailed) {
    refusals.push(fail("review_failed", `foreman_triage refused [review_failed]: the last review failed or a review-loop stop stands, so the tier stays ${c.tier} (a lower tier is no way around a failed review). Fix the findings and get a PASS, or ask the user.${hint}`));
  }
  if (lower && f.reviewRunning) {
    refusals.push(fail("review_running", `foreman_triage refused [review_running]: a reviewer run of this session is still active, so the tier stays ${c.tier} (a lower tier is no way around a review that may still fail). Wait for the reviewer's verdict, then triage again.${hint}`));
  }
  if (lower && f.checkpoint !== "ok") {
    refusals.push(fail("checkpoint_pending", (f.checkpoint === "pending"
      ? `foreman_triage refused [checkpoint_pending]: the owner was asked to approve the plan and has not approved it, so the tier stays ${c.tier}. Wait for the answer (call foreman_checkpoint again if it is pending), then triage again.`
      : `foreman_triage refused [checkpoint_pending]: the plan changed after the owner approved it (or its file is gone), so the tier stays ${c.tier}. Run foreman_checkpoint on the current plan, then triage again.`) + hint));
  }
  return refusals;
}

/** Record a tier, up or down, only if none of its checks refuse. */
export function foremanTriage(c: CeremonyState, tier: Tier, reason: string, f: TriageFacts = { reviewFailed: false, checkpoint: "ok" }): { state: CeremonyState; lowered: boolean } | { error: string; code: TriageRefusal } {
  const refusal = triageRefusals(c, tier, f)[0];
  if (refusal) return refusal;
  const risks = riskSet(c.risks, f.risk ?? []);
  return { state: { ...c, tier, source: "foreman", reasons: [...c.reasons, `foreman triage ${tier}: ${reason}`], risks, triaged: true }, lowered: c.source !== "default" && RANK[tier] < RANK[c.tier] };
}

export const SCOPED_LOWERING_RULE = "If part of the task dropped and a block refuses lowering, call again with `scope` (what drops and why the new tier is enough): the owner decides in a dialog, a failure alone is no reason, and a tier set by the user still holds.";

/** Tier rules appended to every `foreman_triage` answer (instructions/foreman.md Triage states the same). */
export const TRIAGE_RULES = "Tier rules: you judge the tier and may change it as you learn. Trivial only if easy to oversee and undo, with small consequences if wrong. Weigh reach, sensitivity, how binding the result is, and effects on function and control mechanisms in context. File type and size alone decide nothing. For bumps: a version or hash bump is trivial when CI is green on the commit it bumps and it meets the trivial condition; otherwise standard at least. In general, security hardening inside one component is standard, not heavy; at standard you may skip the explorer when your builder brief lists the files and symbols itself. Lowering needs `risk` (the risk kinds, [] for none); guard, permission, security, parser and concurrency keep at least standard, format, migration and delete keep heavy. " + SCOPED_LOWERING_RULE;

/** What the foreman may do next at this tier (the tool's answer). */
export function triageAdvice(tier: Tier): string {
  return tier === "trivial"
    ? "You may make this small change yourself; at most one short explorer launch."
    : `Write the ledger .workflow/LEDGER-<topic>.md with the line \`Tier: ${tier}\` first, then delegate workspace edits to a builder; you do not edit workspace files yourself at this tier.`;
}

/** The answer at trivial on the builder path (trivial.ts). */
export function trivialPathAdvice(bounded: boolean): string {
  return `Write the ledger with the line \`Tier: trivial\` (no V item), then ${bounded ? "make the change yourself, or " : ""}launch one builder on its default model; no explorer or reviewer. At finish the harness checks the diff for a schema, migration or wire-format file; if one is there the tier becomes standard and a reviewer must pass. The review before a pull request still applies.`;
}

/** `\\?\C:\x` ->`C:\x` (Win32 verbatim prefix); `\\?\UNC\...` is left as is. */
export function stripVerbatim(p: string): string {
  return /^\\\\\?\\(?!UNC\\)/i.test(p) ? p.slice(4) : p;
}

/** The OS's own resolution (expands Windows 8.3 short names), else the JS one. */
function realpath(p: string): string {
  try {
    return stripVerbatim(fs.realpathSync.native(p));
  } catch {
    return stripVerbatim(fs.realpathSync(p));
  }
}

/** Symlinks and short names resolved; a missing tail is kept below its nearest existing ancestor. */
export function realDeep(abs: string): string {
  const tail: string[] = [];
  let cur = stripVerbatim(abs);
  for (let n = 0; n < 128; n++) {
    try {
      const real = realpath(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  return abs;
}

export function under(root: string, p: string, platform: string): boolean {
  const fold = platform === "win32" || platform === "darwin" ? (s: string) => s.toLowerCase() : (s: string) => s;
  const rel = path.relative(fold(root), fold(p));
  const outside = rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || path.isAbsolute(rel);
  return rel === "" || !outside;
}

/** The paths a gated tool could change, without picking an existing edit target. */
export function resolvedChangedPaths(toolName: string, input: Record<string, unknown>, cwd: string, home: string, platform: string): { raw: string; abs: string }[] {
  const extra = toolName === "foreman_move" ? [input.src, input.dst] : toolName === "foreman_copy" ? [input.dst] : [input.file_path, input.filePath];
  const paths = extra.flatMap((raw) => {
    const abs = resolveToolPath(raw, cwd, home);
    return typeof raw === "string" && abs ? [{ raw, abs }] : [];
  });
  const raw = input.path;
  if (typeof raw !== "string") return paths;
  const candidates = toolName === "edit" ? toolPathCandidates(raw, cwd, home, platform) : toolName === "write" ? [toolPath(raw, cwd, home, platform)] : [];
  return [...(candidates ?? []).flatMap((abs) => abs ? [{ raw, abs }] : []), ...paths];
}

/**
 * The real `.workflow` folders that stay writable: the root's, plus the one of each directory
 * from the (real) cwd up to the root, so a foreman started in a subdirectory can write the
 * cwd-relative ledger the core points it to.
 */
export function workflowDirs(realCwd: string, realRoot: string, platform: string): string[] {
  const dirs = [path.join(realRoot, ".workflow")];
  if (!under(realRoot, realCwd, platform)) return dirs;
  for (let cur = realCwd, n = 0; n < 128 && cur !== realRoot && under(realRoot, cur, platform); n++) {
    dirs.push(path.join(cur, ".workflow"));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

/** The first changed path inside the workspace and outside the writable `.workflow/` folders, or null. */
export function workspaceTarget(toolName: string, input: Record<string, unknown>, cwd: string, home: string, platform: string): string | null {
  return workspaceTargets(toolName, input, cwd, home, platform)[0]?.raw ?? null;
}

/** Every changed path inside the workspace and outside the writable `.workflow/` folders: as given and resolved. */
export function workspaceTargets(toolName: string, input: Record<string, unknown>, cwd: string, home: string, platform: string): { raw: string; abs: string }[] {
  return workspaceTargetsOf(resolvedChangedPaths(toolName, input, cwd, home, platform), cwd, platform);
}

/** Filter targets already resolved by the caller, without interpreting their names as tool inputs. */
export function workspaceTargetsOf<T extends { abs: string; real?: string }>(targets: readonly T[], cwd: string, platform: string): T[] {
  const out: T[] = [];
  const root = workspaceOf(cwd).root;
  const roots = [path.resolve(root), realDeep(path.resolve(root))];
  const workflows = workflowDirs(realDeep(path.resolve(cwd)), roots[1], platform);
  for (const target of targets) {
    const real = target.real ?? realDeep(target.abs);
    if (!roots.some((r) => under(r, target.abs, platform) || under(r, real, platform))) continue;
    if (workflows.some((w) => under(w, real, platform) && real !== w)) continue;
    out.push(target);
  }
  return out;
}

/** Block reason for a foreman file-tool call, or undefined. */
export function triageGateBlock(toolName: string, input: Record<string, unknown>, c: CeremonyState, opts: { cwd: string; home: string; platform: string }): string | undefined {
  if (OUTWARD_TOOLS.has(toolName)) return isTriaged(c) ? undefined : `pi-foreman: ${toolName} refused: no tier recorded yet. Call ${TRIAGE_TOOL}({tier, reason}) first.`;
  if (!GATED_TOOLS.has(toolName)) return undefined;
  const triaged = isTriaged(c);
  if (triaged && c.tier === "trivial") return undefined;
  const target = workspaceTarget(toolName, input, opts.cwd, opts.home, opts.platform);
  if (target === null) return undefined;
  if (!triaged) {
    return `pi-foreman: ${toolName} on '${target}' refused: no tier recorded yet (current: ${c.tier}, ${c.source === "auto" ? "escalated by a signal" : "config default"}). Call ${TRIAGE_TOOL}({tier, reason}) first. For trivial you may then make the change yourself; for standard or heavy write the ledger and launch a builder. Writes under .workflow/ stay open.`;
  }
  return `pi-foreman: ${toolName} on '${target}' refused: the tier is ${c.tier}, and at standard and heavy the foreman does not change workspace files itself. Launch a builder with the ledger item instead. Writes under .workflow/ (ledger, notes) stay open.`;
}
