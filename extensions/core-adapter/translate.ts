// Core script result -> Pi `tool_call` / settle result (design §7).
import { NO_PYTHON_FIX } from "./python.ts";
import type { GuardRun } from "./runguard.ts";
import type { GuardName } from "./toolmap.ts";

export interface HookDecision {
  decision: "allow" | "deny" | "ask" | "none";
  reason?: string;
  updatedInput?: Record<string, unknown>;
}

export type GuardOutcome = { kind: "decision"; d: HookDecision } | { kind: "failure"; message: string };

/**
 * What happens when a script cannot give an answer (no Python, timeout, crash, garbage):
 *   ledger_guard_spawn  closed: the gate IS the ledger rule's enforcement; a silent pass drops it
 *   ledger_guard_write  closed only when the target is a live ledger under .workflow/ (the only
 *                       files the gate protects); every other write passes so a missing Python
 *                       does not freeze all editing
 *   ledger_bind         open: side effect only; the user is notified
 *   ledger_guard_stop   open: a broken gate must not trap the session in a continue loop
 *   shell_write_guard   closed: the foreman's bash may not write project files (plan D3)
 */
export type FailPolicy = "closed" | "open" | "closed-if-ledger-target";
export const FAIL_POLICY: Record<GuardName, FailPolicy> = {
  ledger_guard_spawn: "closed",
  ledger_guard_write: "closed-if-ledger-target",
  ledger_bind: "open",
  ledger_guard_stop: "open",
  shell_write_guard: "closed",
};

const LABEL: Record<GuardName, string> = {
  ledger_guard_spawn: "spawn gate",
  ledger_guard_write: "ledger write gate",
  ledger_bind: "ledger binding",
  ledger_guard_stop: "stop gate",
  shell_write_guard: "shell write guard",
};

function parseJsonLoose(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const last = lines[lines.length - 1];
    if (last === undefined) return undefined;
    try {
      return JSON.parse(last);
    } catch {
      return undefined;
    }
  }
}

/** Parse a core script's stdout. Empty stdout = no decision. Non-JSON = not ok. */
export function parseHookStdout(stdout: string): { ok: true; d: HookDecision } | { ok: false } {
  const text = stdout.trim();
  if (!text) return { ok: true, d: { decision: "none" } };
  const data = parseJsonLoose(text);
  if (!data || typeof data !== "object" || Array.isArray(data)) return { ok: false };
  const obj = data as Record<string, unknown>;
  const hso = obj.hookSpecificOutput;
  if (hso && typeof hso === "object") {
    const h = hso as Record<string, unknown>;
    const pd = h.permissionDecision;
    // an unknown or wrong-case decision ("Deny", "block") is unreadable output: the guard's fail
    // policy applies (closed guards block), never a silent allow (U15)
    if (pd !== undefined && pd !== null && pd !== "deny" && pd !== "ask" && pd !== "allow") return { ok: false };
    const decision = pd === "deny" || pd === "ask" || pd === "allow" ? pd : "none";
    const d: HookDecision = { decision };
    if (typeof h.permissionDecisionReason === "string") d.reason = h.permissionDecisionReason;
    if (h.updatedInput && typeof h.updatedInput === "object") d.updatedInput = h.updatedInput as Record<string, unknown>;
    return { ok: true, d };
  }
  if (obj.decision === "block") return { ok: true, d: { decision: "deny", reason: typeof obj.reason === "string" ? obj.reason : "" } };
  return { ok: true, d: { decision: "none" } };
}

export function failureMessage(guard: GuardName, run: GuardRun, python: string | null): string {
  const what = `pi-foreman: ${LABEL[guard]} could not run`;
  if (run.status === "failed") {
    if (run.failure === "no-python") return `${what} (no Python ≥ 3.13 found). ${NO_PYTHON_FIX}`;
    if (run.failure === "timeout") return `${what} (${run.detail}). Check that ${python ?? "Python"} starts quickly (antivirus scans, slow disk) and run /foreman doctor.`;
    return `${what} (could not start ${python ?? "Python"}: ${run.detail}). Set python.path or PI_FOREMAN_PYTHON to a working interpreter; run /foreman doctor.`;
  }
  const err = run.stderr.trim().split(/\r?\n/).slice(-1)[0] ?? "";
  if (run.code !== 0) return `${what} (exit ${run.code} without a decision${err ? `: ${err.slice(0, 200)}` : ""}). Check that core/scripts is complete (reinstall pi-foreman) and run /foreman doctor.`;
  return `${what} (unreadable output). Check that core/scripts is the package's own core and run /foreman doctor.`;
}

export function evaluateRun(guard: GuardName, run: GuardRun, python: string | null): GuardOutcome {
  if (run.status === "failed") return { kind: "failure", message: failureMessage(guard, run, python) };
  const parsed = parseHookStdout(run.stdout);
  if (!parsed.ok) return { kind: "failure", message: failureMessage(guard, run, python) };
  if (parsed.d.decision === "none" && run.code !== 0) return { kind: "failure", message: failureMessage(guard, run, python) };
  return { kind: "decision", d: parsed.d };
}

/**
 * Plan mode (R41 item 18): a Pi plan-mode package appends a `plan-mode` custom entry `{ enabled }` to the session at each toggle; the latest
 * one on the branch decides. Plan mode lets a session write only under `.workflow/`, so it cannot write a ledger first: a read-only explorer
 * launch then passes the spawn gate without one (the core gate's `permission_mode: plan` exemption); every other launch is unchanged.
 */
export function planModeOn(entries: readonly unknown[]): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as { type?: unknown; customType?: unknown; data?: { enabled?: unknown } } | null;
    if (e && e.type === "custom" && e.customType === "plan-mode") return e.data?.enabled === true;
  }
  return false;
}

/** `permission_mode` of the spawn gate's payload: `plan` only in plan mode and only when every launched agent is the read-only explorer. */
export function spawnPermissionMode(planMode: boolean, agents: readonly string[]): "plan" | "default" {
  return planMode && agents.length > 0 && agents.every((a) => a === "explorer") ? "plan" : "default";
}

export interface AskEnv {
  /** True inside a pi-subagents child (PI_SUBAGENT_CHILD=1). */
  isChild: boolean;
  mode: string;
  hasUI: boolean;
  confirm?: (title: string, message: string) => Promise<boolean>;
}

export interface ToolCallTranslation {
  result?: { block: true; reason: string };
  /** Set when a fail-open guard could not run; the caller notifies. */
  openFailure?: string;
}

export interface TranslateInput {
  guard: GuardName;
  outcome: GuardOutcome;
  piTool: string;
  /** The live `event.input`; mutated in place for updatedInput. */
  input: Record<string, unknown>;
  ask: AskEnv;
  /** For the write gate: the target is a live ledger under .workflow/. */
  ledgerTarget?: boolean;
}

function block(reason: string): ToolCallTranslation {
  return { result: { block: true, reason } };
}

export async function translateToolCall(t: TranslateInput): Promise<ToolCallTranslation> {
  if (t.outcome.kind === "failure") {
    const policy = FAIL_POLICY[t.guard];
    if (policy === "closed" || (policy === "closed-if-ledger-target" && t.ledgerTarget)) return block(t.outcome.message);
    return { openFailure: t.outcome.message };
  }
  const d = t.outcome.d;
  const reason = d.reason || `pi-foreman: blocked by the ${LABEL[t.guard]}`;
  if (d.decision === "deny") return block(reason);
  if (d.decision === "ask") {
    if (t.ask.isChild) return block(`${reason} — this needs approval: ask the foreman (core-guard asks are not forwarded from children).`);
    if ((t.ask.mode === "tui" || t.ask.mode === "rpc") && t.ask.hasUI && t.ask.confirm) {
      let ok = false;
      try {
        ok = await t.ask.confirm("pi-foreman: approval needed", reason);
      } catch {
        ok = false;
      }
      if (!ok) return block(`Denied by the user. ${reason}`);
    } else {
      return block(`${reason} — needs approval, no UI (mode: ${t.ask.mode}).`);
    }
  }
  const locked = applyUpdatedInput(t.piTool, t.input, d.updatedInput);
  if (locked) return block(locked);
  return {};
}

/**
 * Apply a core `updatedInput` to the Pi input in place. Only `bash` takes it: the
 * legacy destructive guard's rewrite (gone now) was a POSIX `export PATH=...;` prefix that would have broken a
 * PowerShell command.
 */
export function applyUpdatedInput(piTool: string, input: Record<string, unknown>, updated?: Record<string, unknown>): string | undefined {
  if (!updated) return undefined;
  if ((piTool === "bash" || piTool === "bg_run") && typeof updated.command === "string") {
    // D279: the permission gate locked `command` after it checked it; a guard's rewrite would run a command nobody checked
    if (Object.getOwnPropertyDescriptor(input, "command")?.writable === false) return "pi-foreman: refused: a guard rewrote the `command` of this call after the permission gate checked and locked it, so the call is not run: what runs must be what was checked. Report this to the user.";
    input.command = updated.command;
  }
  return undefined;
}

/** Stop gate: hold the settle (continue + reason) or let it settle. */
export function translateStop(outcome: GuardOutcome): { hold: boolean; reason?: string; openFailure?: string } {
  if (outcome.kind === "failure") return { hold: false, openFailure: outcome.message };
  if (outcome.d.decision === "deny") return { hold: true, reason: outcome.d.reason || "pi-foreman: the ledger still has open items." };
  return { hold: false };
}
