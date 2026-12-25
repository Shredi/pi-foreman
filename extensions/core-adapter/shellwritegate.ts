// The adapter side of the shell write guard for the main session's shell calls (`shellwriteguard.ts` runs the script): the gate handler checks a line
// first, the later tool_call handler takes that answer once, so the script runs once per line. A line refused only for targets the script cannot read
// goes to the permission judge in between (index.ts `judgeDanger`); without a clear for this very call it is refused.
import { allowedShellDirs, editModeAdvice, type EditMode } from "./editmode.ts";
import { buildGuardEnv } from "./env.ts";
import { HANDOFF_CHILD_NAMES } from "./pathrules.ts";
import type { PayloadContext } from "./payload.ts";
import { branchMove, chainHint, runShellWriteGuard, shellWriteGuardPayload, shellWriteVerdict, type ShellWriteVerdict } from "./shellwriteguard.ts";
import type { Spawner } from "./spawn.ts";

type Block = { block: true; reason: string };
type Danger = { name: string; reason: string };
interface ShellCall { toolName: string; input: unknown }

/** What the guard needs of the session a call belongs to. */
export interface ShellWriteFacts {
  isChild: boolean;
  markerDir: string;
  mode: EditMode;
  scratchDir: string;
  /** The handoff dir where this session is the child side. */
  ownHandoff: string | undefined;
  python: string | null;
  payload: PayloadContext;
  workspace: string;
  /** Absolute dirs the session owns; a write strictly inside one never counts. */
  ownedDirs: string[];
  trace: (rec: { event: string } & Record<string, unknown>) => void;
  /** Traces a refused project change; the text it adds to the refusal. */
  editRefused: () => string;
}

interface Deps<C> {
  facts: (ctx: C) => Promise<ShellWriteFacts>;
  pkgRoot: string;
  coreDir: string;
  platform: string;
  spawner: Spawner;
}

/** The guard's answer for one call, held by the gate handler until it decided the call. */
export interface CheckedShellWrite {
  /** Refused only for targets the script cannot read: the judge may clear it. */
  unreadable: boolean;
  /** The judge cleared this call. */
  clear(): void;
  /** The refusal, or undefined when the line may run (no project write, an allowed branch move). */
  block(): Promise<Block | undefined>;
}

const LABEL = "danger-write-outside";
const UNREADABLE = "the main session's shell line writes to a target the code cannot read (a variable, a substitution or a changed directory). The main session may not write project files through the shell; clear only when the line itself shows that every such target lies outside the project files, for example in a folder made by `mktemp -d` on the same line, also when a `cd` fails; else refuse";

/** The danger the judge reads for an unreadable shell write: an existing danger keeps its name and comes first, so one clear covers both. */
export function unreadableDanger(danger: Danger | null | undefined, labels: string[] | undefined): [danger: Danger, labels: string[]] {
  if (!danger) return [{ name: LABEL, reason: UNREADABLE }, [LABEL]];
  return [{ name: danger.name, reason: `${danger.reason}; also ${LABEL}: ${UNREADABLE}` }, [...new Set([...(labels ?? [danger.name]), LABEL])]];
}

const shellOf = (call: ShellCall): "bash" | "powershell" => (call.toolName === "powershell" ? "powershell" : "bash");
const commandOf = (call: ShellCall): unknown => (call.input as { command?: unknown } | undefined)?.command;
const adapterError = (err: unknown): string => `pi-foreman: adapter error in the shell write guard (${(err as Error).message}); the call is blocked. Run /foreman doctor.`;

export class ShellWriteGate<C extends { cwd: string }> {
  /** By tool call id, in memory only: a reload keeps no clear, and index.ts empties it at a session's start and end (resume and fork may keep this instance). */
  private readonly seen = new Map<string, { command: unknown; shell: string; verdict: ShellWriteVerdict | undefined; cleared: boolean }>();
  private readonly deps: Deps<C>;

  constructor(deps: Deps<C>) {
    this.deps = deps;
  }

  /** The gate handler's look at a main-session shell call: runs the script and keeps its answer for `take`. */
  async check(ctx: C, id: string, call: ShellCall): Promise<CheckedShellWrite> {
    const entry = { command: commandOf(call), shell: shellOf(call), verdict: undefined as ShellWriteVerdict | undefined, cleared: false };
    this.seen.set(id, entry); // before the script runs: a `clear()` or `forget` from here on drops it for good, and a late verdict or clear reaches nobody
    const v = (entry.verdict = await this.run(ctx, call));
    return {
      unreadable: v.decision === "refuse" && v.unresolvedOnly === true && v.handoffOnly !== true,
      clear: () => void (entry.cleared = true),
      block: () => this.block(ctx, call, v),
    };
  }

  /**
   * The later handler takes the entry of its call out first, before anything can end that handler, so no early return or throw leaves a clear behind.
   * The returned function gives the answer: a clear passes for the same command text only; any other line is judged by the script's answer.
   */
  take(id: string): (ctx: C, call: ShellCall) => Promise<Block | undefined> {
    const entry = this.seen.get(id);
    this.seen.delete(id);
    return async (ctx, call) => {
      const same = entry?.command === commandOf(call) && entry?.shell === shellOf(call) ? entry : undefined;
      return same?.cleared ? undefined : this.block(ctx, call, same?.verdict);
    };
  }

  forget(id: string): void {
    this.seen.delete(id);
  }

  clear(): void {
    this.seen.clear();
  }

  private async run(ctx: C, call: ShellCall): Promise<ShellWriteVerdict> {
    try {
      const f = await this.deps.facts(ctx);
      const { pkgRoot, coreDir, platform, spawner } = this.deps;
      const env = buildGuardEnv({ base: process.env, coreDir, sessionId: f.payload.sessionId, guard: "shell_write_guard", markerDir: f.markerDir });
      const payload = shellWriteGuardPayload(call.input as Record<string, unknown>, f.payload, f.workspace, shellOf(call), allowedShellDirs(f.mode, f.scratchDir, ctx.cwd, platform), f.ownedDirs, f.ownHandoff ? { handoffDir: f.ownHandoff } : {});
      return shellWriteVerdict(await runShellWriteGuard({ python: f.python, pkgRoot, payload, env, cwd: ctx.cwd, spawner, onRetry: () => f.trace({ event: "guard_retry", guard: "shell_write_guard" }) }), f.python);
    } catch (err) {
      return { decision: "failure", reason: adapterError(err) };
    }
  }

  /** Plan D3: the foreman's bash/powershell may not write project files, at any tier (subagent children are not checked here; their writes meet the gate's child floor; a session-level child runs it with its handoff dir). */
  private async block(ctx: C, call: ShellCall, known: ShellWriteVerdict | undefined): Promise<Block | undefined> {
    try {
      const f = await this.deps.facts(ctx);
      if (f.isChild) return undefined;
      const v = known ?? (await this.run(ctx, call));
      if (v.decision === "allow") return undefined;
      if (v.decision !== "refuse") return { block: true, reason: v.reason };
      // r29: the foreman's branch-only git on a clean tree (a refusal names the precondition that failed)
      const text = commandOf(call);
      const command = typeof text === "string" ? text : "";
      const move = await branchMove(command, ctx.cwd, !f.isChild);
      if (move?.allow) {
        f.trace({ event: "shell_write_allow", reason: move.reason ?? "branch_move", cmd: command });
        return undefined;
      }
      const precondition = move && "precondition" in move ? move.precondition : undefined;
      const hint = move ? null : chainHint(command, !f.isChild);
      const reason = precondition ? `${v.reason} branch move refused: ${precondition}.` : hint ? `${v.reason} ${hint}.` : v.reason;
      f.trace({ event: "shell_write_refused", role: "foreman", kind: v.kind, mode: f.mode, ...(precondition ? { precondition } : {}) });
      // a refusal caused only by a parent-owned name in the own handoff dir, or only by a target the guard cannot resolve, is not traced and adds no plan-phase text (a shell refusal never changes the tier)
      const more = v.handoffOnly || v.unresolvedOnly ? "" : f.editRefused();
      if (v.handoffOnly) return { block: true, reason: `${reason} pi-foreman: the handoff dir${f.ownHandoff ? ` ${f.ownHandoff}` : ""} takes only ${HANDOFF_CHILD_NAMES.filter((n) => !n.startsWith(".")).join(", ")}, ask-<n>.md and anything below work/; other names there belong to the parent.` };
      return { block: true, reason: f.mode === "bounded" ? reason : `${reason} pi-foreman: ${editModeAdvice(f.mode, f.scratchDir)}.${more}` };
    } catch (err) {
      return { block: true, reason: adapterError(err) };
    }
  }
}
