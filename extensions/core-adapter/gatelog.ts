// Gate decision log (plan 2.6): one JSON line per decision in <agentDir>/pi-foreman/state/gate/log.jsonl.
// A line never carries a raw value: the command shape is normalised (paths to a class token, URLs to scheme and host,
// quoted strings and secret-grammar values to `<v>`), every other string is redacted and capped. Every line has its own `id`
// (12 hex chars). Best effort, like the trace.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { redactCommand, scrubReason } from "./trace.ts";
import { normalizeShape, type ShapeRoots } from "./gatelogshape.ts";
export { normalizeShape, type ShapeRoots } from "./gatelogshape.ts";

export const GATE_LOG_MAX_BYTES = 20 * 1024 * 1024;
export const GATE_KINDS = ["owner", "round", "child", "headless"] as const;
// r79: `classifier` replaces `review` in new lines (the old values stay readable); `rule` (pattern, danger-* name or prose:<id>) and `mode` are the new gate layers
export const GATE_LAYERS = ["floor", "default", "review", "dialog", "cache", "child-ask", "classifier", "rule", "mode", "protected"] as const;
export type GateKind = (typeof GATE_KINDS)[number];
export type GateLayer = (typeof GATE_LAYERS)[number];

const GATE_ANSWERS = ["allow-once", "parent-allow", "no-ui", "no-parent", "parent-gone", "parent-timeout", "parent-aborted", "parent-deny", "comment", "stop", "dismissed", "cancelled", "away", "aborted"] as const;
export type GateAnswer = (typeof GATE_ANSWERS)[number];

const MAX_FIELD = 120;
const MAX_REASON = 320;
/** `gate.log.fullCommand`: the cap of the `input` field. */
const MAX_FULL = 20_000;

export interface GateRecord {
  tool: string;
  layer: GateLayer;
  verdict: string;
  /** Rule id or policy entry id. */
  rule?: string;
  reason?: string;
  /** How a dialog ended, for reporting only. */
  answer?: GateAnswer;
  /** The text a floor matched (the denial's `matched:` part); written through the redacting field writer, like the tool name. */
  fragment?: string;
  /** The raw command or target text; written only as its normalised shape (and, with `gate.log.fullCommand`, as `input` with credentials masked). */
  input?: string;
  /** The start of a judge reply that was not a valid verdict; written as the first `MAX_REASON` characters of its shape (credentials-only masking with `gate.log.fullCommand`). */
  raw?: string;
  /** The stop reason of the judge's last model call when its reply was not a valid verdict (`length`: cut off). */
  stopReason?: string;
  role?: string;
  kind?: GateKind;
  latencyMs?: number;
  /** The owner's allow sentence a judge clear cited, `A<n>#<hash>` (the hash is the first 8 hex of the sha256 of its text, so the row stays meaningful after renumbering). Logged only. */
  sentence?: string;
  /** The review model, `provider/id`, when a model decided. */
  model?: string;
  /** The verdict came from the decision cache. */
  cached?: boolean;
  /** The `id` of an earlier row that belongs to the same call (a read-clear row follows the classifier row of the same call). */
  follows?: string;
  /** The reasoning level the model call ran with (the read question). */
  reasoning?: string;
  /** The judge's user message length, in characters. */
  promptChars?: number;
  /** The time limit of the judge's model call. */
  timeoutMs?: number;
  /** The paths the judge read (root label, relative tail, `:outcome` unless shown); never content. */
  reads?: string[];
  /** The characters of file text sent to the judge. */
  readBytes?: number;
  /** The read rounds the judge used. */
  rounds?: number;
}

export interface GateLogOptions {
  agentDir: string;
  session: string;
  kind: GateKind;
  role?: string;
  cwd?: string;
  roots?: ShapeRoots;
  /** `gate.logMaxBytes`; default 20 MB. */
  maxBytes?: unknown;
  /** `gate.log.fullCommand`, read on every row: true adds the input with credentials masked; default off. */
  fullCommand?: () => boolean;
  now?: () => Date;
}

export interface GateLog {
  readonly file: string;
  /** Writes one row; returns its `id` (also when the write failed, then no row carries it). */
  record(rec: GateRecord): string;
}

export const gateLogFile = (agentDir: string): string => path.join(agentDir, "pi-foreman", "state", "gate", "log.jsonl");

const field = (v: unknown): string => redactCommand(typeof v === "string" ? v : "").slice(0, MAX_FIELD);

/** The log writer. `record` never throws: a failed write drops the line. */
export function openGateLog(opts: GateLogOptions): GateLog {
  const file = gateLogFile(opts.agentDir);
  const max = typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? Math.floor(opts.maxBytes) : GATE_LOG_MAX_BYTES;
  const now = opts.now ?? (() => new Date());
  const cwdHash = opts.cwd ? crypto.createHash("sha256").update(opts.cwd).digest("hex").slice(0, 12) : "";
  let ready = false;
  return {
    file,
    record(rec) {
      const id = crypto.randomBytes(6).toString("hex");
      try {
        if (!ready) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          ready = true;
        }
        const full = opts.fullCommand?.() === true;
        const line =
          JSON.stringify({
            id,
            ts: now().toISOString(),
            session: field(opts.session),
            kind: rec.kind ?? opts.kind,
            role: field(rec.role ?? opts.role),
            tool: field(rec.tool),
            layer: rec.layer,
            verdict: field(rec.verdict),
            rule: field(rec.rule),
            reason: scrubReason(redactCommand(normalizeShape(redactCommand(typeof rec.reason === "string" ? rec.reason : ""), opts.roots, true))).slice(0, MAX_REASON),
            ...(rec.layer === "dialog" && rec.rule !== "user-stop" && (rec.verdict === "allow" || rec.verdict === "deny") && rec.answer !== undefined && GATE_ANSWERS.includes(rec.answer) ? { answer: rec.answer } : {}),
            ...(rec.fragment ? { fragment: field(rec.fragment) } : {}),
            ...(typeof rec.latencyMs === "number" ? { latencyMs: Math.round(rec.latencyMs) } : {}),
            ...(rec.model ? { model: field(rec.model) } : {}),
            ...(rec.cached ? { cached: true } : {}),
            ...(rec.sentence ? { sentence: field(rec.sentence) } : {}),
            ...(rec.follows ? { follows: field(rec.follows) } : {}),
            ...(rec.reasoning ? { reasoning: field(rec.reasoning) } : {}),
            ...(typeof rec.promptChars === "number" ? { promptChars: Math.round(rec.promptChars) } : {}),
            ...(typeof rec.timeoutMs === "number" ? { timeoutMs: Math.round(rec.timeoutMs) } : {}),
            ...(rec.reads?.length ? { reads: rec.reads.slice(0, 16).map((r) => redactCommand(String(r)).slice(0, 200)) } : {}),
            ...(rec.reads?.length && typeof rec.readBytes === "number" ? { readBytes: Math.round(rec.readBytes) } : {}),
            ...(rec.reads?.length && typeof rec.rounds === "number" ? { rounds: Math.round(rec.rounds) } : {}),
            ...(rec.raw ? { raw: normalizeShape(rec.raw, opts.roots, full).slice(0, MAX_REASON) } : {}),
            ...(rec.stopReason ? { stopReason: field(rec.stopReason) } : {}),
            ...(full && rec.input ? { input: normalizeShape(rec.input, opts.roots, true, MAX_FULL) } : {}),
            shape: normalizeShape(rec.input ?? "", opts.roots),
            cwdHash,
          }) + "\n";
        let size = 0;
        try {
          size = fs.statSync(file).size;
        } catch {
          // no file yet
        }
        if (size > 0 && size + Buffer.byteLength(line) > max) {
          const old = path.join(path.dirname(file), "log.1.jsonl");
          try {
            fs.rmSync(old, { force: true });
          } catch {
            // rename below replaces it where it can
          }
          fs.renameSync(file, old);
        }
        fs.appendFileSync(file, line, "utf8");
      } catch {
        // the log is best effort
      }
      return id;
    },
  };
}
