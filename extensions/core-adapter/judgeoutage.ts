// UI-only permission judge outage notices and the small on-disk mailbox for helper notices.
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { PROVIDER_AUTH_ERROR } from "./review.ts";

const WORDS = {
  limit: "usage limit reached",
  network: "network error",
  login: "login failed",
  "too-large": "request too large",
  unknown: "unknown provider error",
} as const;
type Category = keyof typeof WORDS;
export type JudgeOutage = { provider: string; modelId: string; category: Category };
type Helper = { role: string; launchId: string };
type OutageRecord = JudgeOutage & Helper & { at: number };

export function outageCategory(message: string): Category {
  if (PROVIDER_AUTH_ERROR.test(message) || /oauth session expired|sign-in is no longer valid|run \/login\b/i.test(message)) return "login";
  if (/\b429\b|rate.?limit|quota|usage limit|weekly limit|resource.?exhausted|too many requests/i.test(message)) return "limit";
  if (/\b413\b|too large|too long|context length|maximum context|context window/i.test(message)) return "too-large";
  if (/ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|socket hang up|fetch failed|network|websocket/i.test(message)) return "network";
  return "unknown";
}

const clean = (s: string): string => s.replace(/\p{Cc}/gu, "");
export function judgeOutageText({ provider, modelId, category, helper }: JudgeOutage & { helper?: Helper }): string {
  const prefix = helper ? `Helper ${clean(helper.role).slice(0, 40)} (launch ${clean(helper.launchId).slice(0, 40)}): ` : "";
  return `${prefix}pi-foreman: the permission judge model "${clean(provider)}/${clean(modelId)}" fails (${WORDS[category]}). Until it works, every command that needs the judge is refused and nobody is asked. Way out (by hand): set providers.<p>.roles.review.model in foreman.json to a working model and restart the session (the config is read at session start), or switch to a provider whose judge works.`;
}

const safe = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80).replace(/^\.+$/, "_") || "_";
const digest = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 16);
export const judgeOutageKey = ({ provider, modelId }: JudgeOutage): string => `judge-outage:${provider}/${modelId}`;
export const judgeOutageDir = (agentDir: string, sessionId: string): string => path.join(agentDir, "pi-foreman", "state", "judge-outage", safe(sessionId));
export const judgeOutageMarker = (dir: string, key: string): string => path.join(dir, `shown-${digest(key)}`);

export function writeJudgeOutage(dir: string, rec: OutageRecord): void {
  const key = judgeOutageKey(rec);
  const file = path.join(dir, `rec-${digest(key)}-${safe(rec.launchId)}.json`);
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const { provider, modelId, category, role, launchId, at } = rec;
    fs.writeFileSync(tmp, JSON.stringify({ provider, modelId, category, role, launchId, at }));
    fs.renameSync(tmp, file);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
  }
}

function isRecord(v: unknown): v is OutageRecord {
  if (!v || typeof v !== "object") return false;
  const { provider, modelId, category, role, launchId, at } = v as Partial<OutageRecord>;
  return typeof provider === "string" && typeof modelId === "string" && typeof category === "string" && Object.hasOwn(WORDS, category)
    && typeof role === "string" && typeof launchId === "string" && typeof at === "number" && Number.isFinite(at);
}

const MAX_RECORD_BYTES = 4096;
export function* scanJudgeOutages(dir: string): Generator<{ file: string; rec: OutageRecord }> {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith("rec-") || !entry.name.endsWith(".json")) continue;
    const file = path.join(dir, entry.name);
    let rec: unknown;
    try {
      if (fs.statSync(file).size > MAX_RECORD_BYTES) continue;
      const data = fs.readFileSync(file);
      if (data.length > MAX_RECORD_BYTES) continue;
      rec = JSON.parse(data.toString("utf8")) as unknown;
    } catch { continue; }
    if (isRecord(rec)) yield { file, rec };
  }
}
