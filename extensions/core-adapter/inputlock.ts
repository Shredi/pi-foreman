// D279: the command that runs is the command the permission gate checked. The gate takes a snapshot of the tool input at its entry, compares it
// at its end (an async change during a judge wait blocks the call) and locks the fields it read with non-writable, non-configurable
// properties, so a later `tool_call` handler or the tool itself cannot change what runs: a strict-mode write throws (Pi turns it into an error
// result and the tool does not run), a sloppy-mode write is dropped. The input object is the one Pi passes on to `execute` (pi-agent-core
// agent-loop.js prepareToolCall: `args: validatedArgs` goes to `beforeToolCall` and to `tool.execute`).
//
// Fields the decision reads: every top-level field of every tool (the line checks read every text field, the judge sees the whole JSON input,
// the path tools' fields are the paths), except the shell tools' `timeout`: the decision never reads it and pi-foreman's own handler writes it.
// pi-foreman's own rewrites of a tool's input after the gate (the second `tool_call` handler: launch task, cwd, bindings, the question prefix)
// are harness code and trusted: the tools it rewrites (REWRITTEN_TOOLS) are locked when that handler ends, the others at the end of the gate.

import { isDeepStrictEqual } from "node:util";
import { ADDON_BG_TOOL } from "./toolmap.ts";

/** Tools the second `tool_call` handler rewrites in place (launch fields, question prefix): locked when that handler ends, not at the gate's end. */
export const REWRITTEN_TOOLS: ReadonlySet<string> = new Set(["subagent", "ask_user_question"]);

const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", ADDON_BG_TOOL]);

/** A shell tool's field that the decision never reads and a harness handler writes (the child bash timeout). */
const UNREAD_SHELL_FIELD = "timeout";

const asRecord = (input: unknown): Record<string, unknown> | null => (input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null);

/** The top-level fields of this tool's input that the decision reads. */
export function lockedFields(tool: string, input: unknown): string[] {
  const o = asRecord(input);
  if (!o) return [];
  return Object.keys(o).filter((k) => !(SHELL_TOOLS.has(tool) && k === UNREAD_SHELL_FIELD));
}

/** The first own string-keyed property that is an accessor (getter/setter) or not enumerable, or null: such a field can show the gate one value and the tool another, so the call is refused. */
export function unsafeField(input: unknown): string | null {
  const o = asRecord(input);
  if (!o) return null;
  for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(o))) if (d.get || d.set || !d.enumerable) return k;
  return null;
}

export interface InputSnapshot {
  readonly tool: string;
  readonly input: Record<string, unknown>;
  readonly values: ReadonlyMap<string, unknown>;
}

function copyOf(v: unknown): unknown {
  try {
    return structuredClone(v);
  } catch {
    return JSON.parse(JSON.stringify(v) ?? "null") as unknown;
  }
}

/** The snapshot of the fields the decision reads; null for an input that is not a plain object. Taken synchronously at handler entry. */
export function snapshotInput(tool: string, input: unknown): InputSnapshot | null {
  const o = asRecord(input);
  if (!o) return null;
  const values = new Map<string, unknown>();
  // data properties only (an accessor or non-enumerable field is refused by the gate, see unsafeField): the value is read from the descriptor, never through a getter
  for (const k of lockedFields(tool, o)) {
    const d = Object.getOwnPropertyDescriptor(o, k);
    if (d && "value" in d) values.set(k, copyOf(d.value));
  }
  return { tool, input: o, values };
}

/** The first field whose value (or presence) differs from the snapshot, or null when the input is as checked. */
export function changedField(snap: InputSnapshot | null): string | null {
  if (!snap) return null;
  const unsafe = unsafeField(snap.input);
  if (unsafe !== null) return unsafe;
  const now = new Set(lockedFields(snap.tool, snap.input));
  for (const k of now) if (!snap.values.has(k)) return k;
  for (const [k, v] of snap.values) {
    if (!now.has(k)) return k;
    if (!isDeepStrictEqual(v, snap.input[k])) return k;
  }
  return null;
}

/** The refusal text of an input with an accessor or non-enumerable field. */
export function unsafeText(field: string): string {
  return `pi-foreman: refused: the \`${field}\` field of this call is a getter/setter or not enumerable, so what runs could differ from what the permission gate checks; the call is not run. Report this to the owner (another extension built the call).`;
}

/** The refusal text of a changed input. */
export function changedText(field: string): string {
  return `pi-foreman: refused: the \`${field}\` field of this call changed after the permission gate checked it, so the call is not run: what runs must be what was checked. Report this to the owner (another extension changed the call).`;
}

function deepFreeze(v: unknown, seen = new Set<unknown>()): void {
  if (!v || typeof v !== "object" || seen.has(v)) return;
  seen.add(v);
  for (const x of Object.values(v)) deepFreeze(x, seen);
  Object.freeze(v);
}

/**
 * Lock the fields the decision read: non-writable, non-configurable, values deep-frozen. Idempotent. Fields it did not read stay writable.
 * Returns the first field it could not lock (a sealed or non-configurable field that is still writable is locked by redefining it non-writable;
 * a field that is already non-writable with another value cannot be fixed), or null: the caller blocks the call then.
 */
export function lockInput(tool: string, input: unknown, snap?: InputSnapshot | null): string | null {
  const o = asRecord(input);
  if (!o) return null;
  for (const k of lockedFields(tool, o)) {
    const d = Object.getOwnPropertyDescriptor(o, k);
    if (!d) continue;
    if (!("value" in d)) return k;
    // the gate's lock uses the value it checked (snapshot, never a re-read); the later lock, after the handler's rewrites, the current data value
    const value = snap && snap.values.has(k) ? snap.values.get(k) : d.value;
    // already locked with the checked value: nothing to do
    if (d.writable === false && d.configurable === false && isDeepStrictEqual(d.value, value)) {
      deepFreeze(d.value);
      continue;
    }
    deepFreeze(value);
    try {
      Object.defineProperty(o, k, { value, writable: false, configurable: false, enumerable: true });
    } catch {
      return k;
    }
  }
  // a tool whose every field is read gets no new field either; bash is left open: the harness adds the child `timeout` after the gate (an unread field)
  if (tool !== "bash") Object.preventExtensions(o);
  return null;
}

/** The snapshot of a call, by its input object: the gate's, read again at the start of the second handler (a handler between the two could change a rewritten tool's input). */
const gateSnapshots = new WeakMap<object, InputSnapshot>();
export const noteGateSnapshot = (snap: InputSnapshot | null): void => {
  if (snap) gateSnapshots.set(snap.input, snap);
};
export const gateSnapshotOf = (input: unknown): InputSnapshot | null => (input && typeof input === "object" ? gateSnapshots.get(input) ?? null : null);
