import * as fs from "node:fs";

const MAX_TAIL = 256 * 1024;
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string => typeof v === "string" && v.trim() ? v : "";

export interface ProviderSession {
  role: string;
  provider: string;
  model: string;
  error: string | null;
  aborted: boolean;
  requested?: string;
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

/** The detached (or foreground) step result supplies the session path, not the provider error. */
export function providerSessions(data: unknown): ProviderSession[] {
  if (!obj(data) || !Array.isArray(data.results)) return [];
  return data.results.flatMap((step: unknown) => {
    if (!obj(step) || typeof step.sessionFile !== "string") return [];
    const role = str(step.agent) || str(data.agent);
    if (data.success === true && role !== "reviewer" && !tracksChildProvider(role)) return [];
    const last = assistantTail(step.sessionFile);
    if (!last) return [];
    const provider = str(last.provider);
    const model = str(last.model);
    if (!provider || !model) return [];
    return [{ role, provider, model, error: last.stopReason === "error" ? str(last.errorMessage) || null : null,
      aborted: data.state === "aborted" || data.state === "paused" || data.aborted === true || data.interrupted === true || data.timedOut === true || !!data.processSignal || step.aborted === true || step.stopped === true || step.interrupted === true || step.timedOut === true || !!step.processSignal,
      ...(tracksChildProvider(role) ? { requested: str(step.requestedModel) || undefined, completed: (step.success ?? data.success) === true }
        : role === "reviewer" && (data.mode === "parallel" || data.mode === "chain") ? { completed: step.success === true } : {}) }];
  });
}