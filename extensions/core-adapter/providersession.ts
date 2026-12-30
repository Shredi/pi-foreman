import * as fs from "node:fs";

const MAX_TAIL = 256 * 1024;
const CONTENT_STOP_CODES = new Set(["refusal", "sensitive", "content_filter", "content_filtered", "guardrail_intervened", "safety", "prohibited_content", "blocklist", "spii", "model_armor"]);
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string => typeof v === "string" && v.trim() ? v : "";

export interface ProviderSession {
  role: string;
  provider: string;
  model: string;
  error: string | null;
  /** Absent when Pi did not record a code for the error. */
  contentStop?: boolean;
  aborted: boolean;
  workflowKey?: string;
  completed?: boolean;
}

export const tracksChildProvider = (role: string): boolean => role === "builder" || role === "explorer";

/** Only the final assistant message is evidence. A partial boundary line may not be parsed as a record. */
function assistantTail(file: string): Record<string, unknown> | null {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size === 0) return null;
      const start = Math.max(0, st.size - MAX_TAIL);
      const lookBehind = start > 0 ? 1 : 0;
      const bytes = Buffer.alloc(st.size - start + lookBehind);
      if (fs.readSync(fd, bytes, 0, bytes.length, start - lookBehind) !== bytes.length || bytes.at(-1) !== 10) return null;
      const lines = bytes.toString("utf8", lookBehind).split("\n");
      const first = lookBehind && bytes[0] !== 10 ? 1 : 0;
      for (let i = lines.length - 2; i >= first; i--) {
        if (!lines[i].trim()) continue;
        const row: unknown = JSON.parse(lines[i]);
        if (obj(row) && row.type === "message" && obj(row.message) && row.message.role === "assistant") return row.message;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch { /* Missing, unreadable or cut: no evidence. */ }
  return null;
}

/** The run end supplies the session path, not the provider error. A foreground completion names one step directly. */
export function providerSessions(data: unknown): ProviderSession[] {
  if (!obj(data)) return [];
  const results = Array.isArray(data.results) ? data.results : data.source === "foreground" ? [data] : [];
  const workflow = data.mode === "workflow";
  const group = workflow || data.mode === "parallel" || data.mode === "chain";
  return results.flatMap((step: unknown) => {
    if (!obj(step) || typeof step.sessionFile !== "string") return [];
    // workflowResultChildren emits success only for settled children, and timeout in terminalOutcome.
    if (workflow && (typeof step.success !== "boolean" || step.detached === true || step.interrupted === true || step.stopped === true ||
      (obj(step.terminalOutcome) && step.terminalOutcome.reason === "timeout"))) return [];
    const role = str(step.agent) || str(data.agent);
    if (data.success === true && role !== "reviewer" && !tracksChildProvider(role)) return [];
    const last = assistantTail(step.sessionFile);
    if (!last) return [];
    const provider = str(last.provider);
    const model = str(last.model);
    if (!provider || !model) return [];
    const rawCode = last.stopReason === "error" ? str(last.rawStopReason) : "";
    return [{ role, provider, model, error: last.stopReason === "error" ? str(last.errorMessage) || null : null,
      ...(rawCode ? { contentStop: CONTENT_STOP_CODES.has(rawCode.slice(rawCode.lastIndexOf(".") + 1).toLowerCase()) } : {}),
      aborted: data.state === "aborted" || data.state === "paused" || data.aborted === true || data.interrupted === true || data.timedOut === true || !!data.processSignal || step.aborted === true || step.stopped === true || step.interrupted === true || step.timedOut === true || !!step.processSignal,
      ...(workflow && str(step.workflowKey) ? { workflowKey: str(step.workflowKey) } : {}),
      ...(tracksChildProvider(role) ? { completed: (step.success ?? data.success) === true }
        : role === "reviewer" && group ? { completed: step.success === true } : {}) }];
  });
}