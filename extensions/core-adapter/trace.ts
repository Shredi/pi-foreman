// Opt-in trace (design §10): one JSONL file per session in the state dir or `trace.dir`.
// Only allowlisted keys with primitive values are written; everything else is dropped, so a
// prompt, a tool argument, a path or an output can never reach the file through a new caller.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const TRACE_FIELDS = ["ts", "event", "role", "toolFamily", "guard", "decision", "latencyMs", "model", "tokensIn", "tokensOut", "cost", "exit", "tier", "precondition", "errorKind", "cause", "cacheRead", "cacheWrite", "requested", "wakeKinds", "pollBash", "from", "to", "files", "lines", "newFiles", "missing", "kind", "mode", "reason", "by", "phase", "count", "action", "runId", "outcome", "ms", "codemode", "after", "allowed", "items", "attested", "agent", "signals", "policy", "foreman", "turns", "rung", "cmd", "chars", "cut", "climb_available", "trimmed_lines", "skipped", "bytes", "segments", "class", "family", "rule", "item", "hits", "policy_override", "note", "findingId", "gate", "file", "line", "primary", "models", "ready", "removed", "handover", "occasion", "thinking", "model_overridden", "marker", "pack", "op", "limit", "command", "tool", "message", "width", "reasons", "level"] as const;
export type TraceField = (typeof TRACE_FIELDS)[number];
export type TraceRecord = Partial<Record<TraceField, string | number | boolean | null>>;

// `surface` (R18 `dialog` records: permission|child|checkpoint|pressure_override|ask_user|drift) is allowed beside the pinned TRACE_FIELDS list.
// `code` and `attempts` (`hint_write_failed`: the rename error code and the attempts made) likewise.
// The warm-policy fields (budget, presence, self-warm source, compaction trigger) are allowed the same way: the pinned list stays as it is.
// `triage` (decision lowered) key `risks` (the recorded risk kinds, comma-joined); `from`, `to`, `reason` and `tags` (triage_escalated) are allowed already.
// R39 `launch_sizing` keys likewise (base rung, declared and measured sizes, risk tags, files outside the workspace).
// Model report join keys: `callId` (short hash in `launch_sizing` and `launch_bound`), `builderRunId` (`review_done`).
// R52 `point` (the runtime compaction point in `compaction_point` and `compaction` records).
// R46 `allowance` (the child's read deny for its launch in `child_read_budget`).
// R62 `remote_pull` keys `machine`, `label`, `entries` and `error` (`skipped` and `ms` are pinned fields already).
// R72 `mcp_child_direct` keys `provider` and `servers` (`count` is a pinned field already).
// `mcp_child_direct_capped` key `cap` (`provider` and `count` as above); `mcp_child_named_capped` likewise.
// `blocked_open` / `blocked_closed` (a dialog opened or answered): `on` (owner|parent), `waitedMs`; `kind` and `label` are allowed already. `child_blocked_notice` / `child_blocked_cleared` carry `label` and `waitedMs`.
// `mcp_launch` key `upfront` (the named-tool count of a launch; `role` and `servers` as above), `mcp_launch_whole` (`role`, `servers`, `cap`).
// Protected-target check `protected_check`: `kinds`, `globs`, `classes`, `remoteClasses`, `opaque`, `effect`, `confidence`, `accepted`, `away`, `cached`, `entry` (the cited D entry); `entries` the matched P ids; `cause` (why the gate asks: a failure of the check or what the acceptance table changed, absent on allow and deny) and `mode` (the effective check mode) are pinned fields already.
// Token diet `tools_deferred` (`names`, comma-joined tool names) and `tool_found` (`name`, `unhidden`; `kind` is a pinned field already).
// Owner scripts (`script`, `script_fix`, `script_run`): `async` (propose returned at once), `leftovers` (count of processes ended in the group), `hash` (short), `added`, `seconds` (`removed`, `exit`, `kind`, `from`, `to` are pinned fields already).
// `supervisor_reply` keys `replyTo` (the reply names a request id) and `isError`; `role` and `outcome` are pinned fields already.
// Steward events: `launch_top` boolean `ranked`; the `steward` wake counts `fresh` and `open` (counts and booleans only, never report text).
// `reports_import` (numbers and booleans only, never report text): `known`, `malformed`, `notReport`, `otherRepo`, `invalid` (skip counts), `oversized` and `failed` (booleans); `lines`, `added` and `from` are allowed already.
// `test_runs_stopped` (an ended child's owner-tagged test runs): `launch`, counts `stopped`, `before`, `still`, and `names` (the run ids stopped or stopped before); `error` and `runId` as above.
// `active_limit_reached` (`limit_ms`, `active_ms`, `queue_wait_ms`, `test_ms`) and `launch_timeout` (`requested_ms`, `written_ms`): millisecond counts.
const ALLOWED = new Set<string>([...TRACE_FIELDS, "launch", "stopped", "before", "still", "ranked", "fresh", "open", "hash", "added", "seconds", "machine", "label", "entries", "error", "surface", "code", "attempts", "source", "spent", "cold", "share", "idleSeconds", "presence", "activity", "trigger", "tokens", "min", "base", "declaredLines", "modules", "declaredModules", "rated", "risk", "outside", "point", "allowance", "provider", "servers", "names", "name", "unhidden", "pin", "verdict", "head", "why", "via", "ttl", "kinds", "globs", "classes", "remoteClasses", "opaque", "effect", "confidence", "accepted", "away", "cached", "entry", "tags", "paths", "model_applied", "cap", "upfront", "reasoning", "on", "waitedMs", "replyTo", "isError", "roots", "subject", "id", "known", "malformed", "notReport", "otherRepo", "invalid", "oversized", "failed", "reads", "rounds", "async", "leftovers", "risks", "risksBefore", "risksAfter", "droppedRisks", "released", "scope", "foldedDone", "foldedDecisions", "foldedConstraints", "overBudget", "keepFileLists", "limit_ms", "active_ms", "queue_wait_ms", "test_ms", "requested_ms", "written_ms", "callId", "builderRunId"]);
const MAX_STRING = 120;
const MAX_NAMES = 600; // the deferred tool names of one session
const MAX_COMMAND = 200; // a denied command (lane 3h)
/** `command` is kept only on a deny trace: a refused launch, a read/recheck budget deny, an overlay deny. */
const DENY_EVENTS = new Set(["read_budget", "recheck_budget", "child_read_budget", "overlay", "launch_refused"]);
const MAX_MESSAGE = 200; // a tool_error message (lane 7f)
const UNSCRUBBED = new Set(["model", "models", "primary", "from", "to"]);
const isDeny = (rec: Record<string, unknown>): boolean => (DENY_EVENTS.has(String(rec.event)) && (rec.event === "launch_refused" || rec.action === "deny" || rec.decision === "deny")) || (rec.event === "guard" && rec.guard === "self_ruling" && rec.decision === "blocked") || (rec.event === "overlay" && typeof rec.decision === "string" && rec.decision.startsWith("ask-")) || rec.event === "auto_review_allow" || rec.event === "protected_check" || (rec.event === "guard" && (rec.decision === "deny" || rec.decision === "blocked")); // the overlay's ask dialogs and the auto reviewer's allows (R16) keep their command (`/foreman dialogs`)
/** R41 item 15: a blocking dialog (a `dialog` record, an overlay `ask-*`) and the owner's flagged ask keep the COMPLETE command, only secret-looking values masked by redactCommand. */
const fullCommand = (rec: Record<string, unknown>): boolean => rec.event === "ask_flag" || rec.event === "dialog" || (rec.event === "overlay" && typeof rec.decision === "string" && rec.decision.startsWith("ask-"));
const MAX_REASON = 320; // a deny reason keeps its rule pattern, which sits after the lead-in

/** The value of a secret-named `name=value` / `name: value`; `$1` is the name and separator. File text (`fileText`: the token-shape and long-run rules are `maskKeys`' own) keeps a bare `key=` and a camelCase `...Key=` visible. */
const SECRET_VALUE = String.raw`(?:"[^"]*"?|'[^']*'?|[^\s'"&;]+)`;
/** The words that make a name secret in file text (no bare `key`); `maskKeys` tests a whole name against them. */
export const SECRET_NAME_WORDS = String.raw`token|password|passwd|secret|pwd|[_-]key|api-?key|access-?key|private-?key`;
/** File text: an unquoted value also ends at a shell operator (`|<>`), so the command after it stays visible. */
const SECRET_VALUE_TEXT = String.raw`(?:"[^"]*"?|'[^']*'?|[^\s'"&;|<>]+)`;
const SECRET_NAME_TEXT = String.raw`[A-Za-z0-9_-]*(?:${SECRET_NAME_WORDS})`;
const SECRET_ASSIGN = new RegExp(String.raw`(?<![A-Za-z0-9_-])((?:[A-Za-z0-9_-]*(?:token|key|password|passwd|secret|pwd))\s*[=:]\s*)${SECRET_VALUE}`, "gi");
// Capture a bare literal without changing how much of the value the original pattern consumes.
const FILE_LITERAL = String.raw`\$?(?:null|true|false)`;
export const FILE_BARE_LITERAL = String.raw`(?=(${FILE_LITERAL})(?:$|\s|[,;)\]}&|<>]+(?:$|[\s"']))|)`;
const SECRET_ASSIGN_TEXT = new RegExp(String.raw`(?<![A-Za-z0-9_-])((?:${SECRET_NAME_TEXT})\s*[=:]\s*)${FILE_BARE_LITERAL}${SECRET_VALUE_TEXT}`, "gi");
const PASSWORD_FLAG = String.raw`((?:^|[\s;|&(])--(?:http-|ftp-|proxy-)?password(?:\s{1,8}|=))`;
const PASSWORD_VALUE = String.raw`(?:"[^"]*"?|'[^']*'?|[^\s'"]+)`;
const PASSWORD_FLAG_TEXT = new RegExp(`${PASSWORD_FLAG}${FILE_BARE_LITERAL}${PASSWORD_VALUE}`, "g");
const PASSWORD_FLAG_COMMAND = new RegExp(`${PASSWORD_FLAG}${PASSWORD_VALUE}`, "g");

/**
 * A denied command with secret-shaped tokens removed (before the 200-char cut):
 * auth headers, `token=` / `key=` / `password=` / `secret=` values, URL userinfo, `AKIA…` / `AIza…` / `ghp_` / `npm_` / `glpat-` / `sk-` style keys,
 * and base64 / hex runs of 24+ characters; the home directory becomes `~`.
 */
export function redactCommand(cmd: string): string {
  return redactWith(cmd, false);
}

/** The per-line rules of file text (`maskKeys`): `redactCommand`'s per-line rules without its token-shape and long-run rules; a bare `key=` and a camelCase `...Key=` stay visible. */
export function redactFileTextLine(line: string): string {
  return redactWith(line, true);
}

function redactWith(cmd: string, fileText: boolean): string {
  const R = "[redacted]";
  // a run of few distinct characters ("xxxx…") is padding, not a key
  const keyish = (t: string): string => (new Set(t).size >= 6 ? R : t);
  const maskedAssignment = (m: string, pre: string, bare?: string): string => fileText && bare && bare === bare.toLowerCase() ? m : `${pre}${R}`;
  let out = cmd
    // file text keeps a value that starts a command substitution (`$(`, `${`, a backtick) visible whole: it is code, not a secret
    .replace(/(authorization\s*[:=]\s*)((?:(?:bearer|basic|token)\s*)?)([^\s'"]+)/gi, (m: string, pre: string, _scheme: string, val: string) => (fileText && /^(?:\$\(|\$\{|`)/.test(val) ? m : `${pre}${R}`))
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${R}`)
    .replace(fileText ? SECRET_ASSIGN_TEXT : SECRET_ASSIGN, maskedAssignment)
    .replace(/(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]+@/gi, `${R}@`) // the scheme is only checked behind the userinfo: a start per letter of a long scheme run would be quadratic
    .replace(/((?:^|[\s;|&(])(?:-[A-Za-z]{0,8}[uU]\s{0,8}|--(?:proxy-)?user(?:\s{1,8}|=)))(?:("[^"\s:]{0,256}:)[^"]*|('[^'\s:]{0,256}:)[^']*|((?:"[^"\s:]{0,256}"|'[^'\s:]{0,256}'|[^\s:'"]{0,256}):)(?:"[^"]*"?|'[^']*'?|(?:\\.|[^\s'"\\])+))/g, (_m: string, p: string, a?: string, b?: string, c?: string) => p + (a ?? b ?? c ?? "") + R) // curl/wget `-u`/`-U`/`-vu user:pass` (quoted or not), `--user[=]`, `--proxy-user[=]`
    .replace(fileText ? PASSWORD_FLAG_TEXT : PASSWORD_FLAG_COMMAND, maskedAssignment); // wget --password, with a space or equals
  // file text: the token shapes and the long-run rules are `maskKeys`' own (a long run is no key by its length); on an Authorization line the Digest `response=` and AWS4 `Signature=` values are the credential
  if (fileText) return out.replace(/(authorization\s*[:=][^\n]{0,300}?\b(?:response|signature)\s*=\s*)(?:"[^"]*"?|'[^']*'?|[^\s'",;]+)/gi, `$1${R}`);
  out = out
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{12,}\b/g, R)
    .replace(/\b(?:gh[pousr]_|github_pat_|npm_|glpat-|sk-|xox[abprs]-)[A-Za-z0-9_-]{6,}/g, R)
    .replace(/\bAIza[A-Za-z0-9_-]{6,}/g, R)
    .replace(/\b[0-9a-fA-F]{24,}\b/g, keyish);
  const home = os.homedir();
  if (home && home.length > 1) out = out.split(home).join("~");
  return out.replace(/[A-Za-z0-9+]{24,}={0,2}/g, keyish);
}

/** Verbs whose operands are file names (read or exec); the pattern verbs keep their first operand. */
const OPERAND_VERBS = new Set(["cat", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg", "sed", "awk", "node", "python", "python3", "bash", "sh", "zsh", "source"]);
const PATTERN_VERBS = new Set(["grep", "egrep", "fgrep", "rg", "sed", "awk"]);

/**
 * A text with path-like tokens replaced by `[path]`: absolute paths, `~/…`, `./…`, any token with a `/` or a backslash
 * (relative paths, URLs), bare file names with an extension (`b.txt`), dot-leading names (`.env`, `.eslintrc.json`) and
 * every operand of a read/exec verb (`cat Makefile id_rsa`; for grep/sed/awk/rg the first operand is the pattern or
 * script and stays). An extensionless word outside an operand position stays. Run after `redactCommand`.
 */
export function scrubPaths(text: string): string {
  const file = /^(?:[A-Za-z0-9_@+-][\w@+.-]*\.[A-Za-z][A-Za-z0-9]{1,9}|\.[A-Za-z_][\w@+.-]*)$/;
  // null: not after a verb; else whether the verb's first operand (a pattern or script) is still to be kept
  let operand: null | { keepFirst: boolean } = null;
  let last = 0;
  return text.replace(/[^\s'"`()<>[\]{},;]+/g, (tok: string, at: number) => {
    if (/[;<>\n]/.test(text.slice(last, at))) operand = null; // a shell separator or redirect ends the operands
    last = at + tok.length;
    if (/^[|&]+$/.test(tok)) {
      operand = null;
      return tok;
    }
    const core = /^(.*?)([.:!?]*)$/.exec(tok) ?? [tok, tok, ""];
    const t = core[1];
    const op = operand as null | { keepFirst: boolean };
    let isOperand = false;
    if (op && t && !t.startsWith("-")) {
      if (op.keepFirst) op.keepFirst = false;
      else isOperand = true;
    }
    if (core[2]) operand = null; // `cat: x:` is an error text, not a command; a sentence end closes the operands
    else if (op === null && OPERAND_VERBS.has(t)) {
      operand = { keepFirst: PATTERN_VERBS.has(t) };
      return tok;
    }
    const pathLike = isOperand || /[/\\]/.test(t) || t === "~" || file.test(t.replace(/(:\d+)+$/, ""));
    if (pathLike) return `[path]${core[2]}`;
    // `key=file.ext`: the value is a file name, the key stays
    const eq = t.indexOf("=");
    return eq > 0 && file.test(t.slice(eq + 1).replace(/(:\d+)+$/, "")) ? `${t.slice(0, eq + 1)}[path]${core[2]}` : tok;
  });
}

/**
 * A deny reason with its rule patterns kept (`rule '<repo>/config/foreman.defaults.json'`): the pattern is a rule id, not content.
 * Home paths in a pattern become `~`, any other absolute pattern `[path]`; the rest of the text is scrubbed like any trace string.
 */
export function scrubReason(text: string): string {
  const kept: string[] = [];
  const masked = text.replace(/\b(rules? ')([^'\n]{1,200})(')/g, (_m, a: string, pat: string, z: string) => {
    const p = redactCommand(pat);
    kept.push(/^(?:[A-Za-z]:)?[\\/]/.test(p) ? "[path]" : p);
    return `${a}\u0000${kept.length - 1}\u0000${z}`;
  });
  return scrubPaths(redactCommand(masked)).replace(/\u0000(\d+)\u0000/g, (_m, i: string) => kept[Number(i)]);
}

/** Deny trace fields (lane 3h): the reason, the command (a bash command, else the tool name; 200 chars at the writer) and the role. */
export function denyFields(reason: unknown, toolName: string, input: unknown, role: string, repoRoots: string[] = []): { reason: string; command: string; role: string } {
  const c = input && typeof input === "object" ? (input as { command?: unknown }).command : undefined;
  // the matched rule keeps its place in the repository: the package root and the project root read `<repo>` (scrubReason keeps `<repo>/…`)
  let text = typeof reason === "string" ? reason : "";
  for (const root of [...repoRoots].filter((r) => r.length > 1).sort((a, b) => b.length - a.length)) text = text.split(root.split(path.sep).join("/")).join("<repo>").split(root).join("<repo>");
  return { reason: text, command: typeof c === "string" && c ? c : toolName, role };
}

/** Keep allowlisted keys whose value is a primitive; cap string length. */
export function sanitizeTrace(rec: Record<string, unknown>): TraceRecord {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (!ALLOWED.has(k)) continue;
    if (k === "command" && !isDeny(rec) && !fullCommand(rec)) continue; // never a command outside a deny (and the owner's flagged ask, R31c)
    if (k === "message" && ((rec.event !== "tool_error" && !(rec.event === "keepalive" && rec.outcome === "window_end") && rec.event !== "doctor_warm") || typeof v !== "string")) continue; // free text: only a tool_error's or a failed warm's redacted message
    if (k === "error") {
      if (typeof v === "string") out[k] = scrubPaths(redactCommand(v)).slice(0, MAX_STRING);
      continue;
    }
    if (k === "message") {
      out[k] = scrubPaths(redactCommand(String(v))).slice(0, MAX_MESSAGE);
      continue;
    }
    if (k === "note" && rec.event !== "ask_flag" && rec.event !== "launch_sizing") continue; // free text: only the scrubbed ask_flag note (and launch_sizing's fixed flag words)
    if (k === "file" && rec.event !== "finding") continue; // a path: only a finding's file, as its base name
    if (k === "file" && typeof v === "string") {
      out[k] = (v.split(/[\\/]/).pop() ?? "").slice(0, MAX_STRING);
      continue;
    }
    if (v === null || typeof v === "boolean") out[k] = v as null | boolean;
    else if (typeof v === "number") {
      if (Number.isFinite(v)) out[k] = v;
    } else if (typeof v === "string") {
      // every string field: secrets redacted, then every path, URL and file name replaced by `[path]` (a URL whole); model ids (`model`, `models`, a panel's `primary`, a climb's `from`/`to`) are config, not content
      // R31c (owner ruling): a flagged ask keeps its COMPLETE command, only secret-looking values masked by redactCommand (no path scrub, no length cap)
      if (k === "command" && fullCommand(rec)) {
        out[k] = redactCommand(v);
        continue;
      }
      const s = UNSCRUBBED.has(k) ? v : k === "reason" && isDeny(rec) ? scrubReason(v) : scrubPaths(redactCommand(v));
      out[k] = s.slice(0, k === "command" ? MAX_COMMAND : k === "scope" || (k === "reason" && isDeny(rec)) ? MAX_REASON : k === "names" ? MAX_NAMES : MAX_STRING);
    }
  }
  return out as TraceRecord;
}

/** The `tool_error` record of a tool result with `isError`: tool name, the redacted, path-scrubbed first 200 characters of its text, and `exit` when `structured.exit_code` is a finite number (the cut can drop the status line). */
export function toolErrorRecord(tool: string, content: { type?: string; text?: string }[] | undefined, structured?: { exit_code?: unknown }): Record<string, unknown> {
  const text = (content ?? []).map((c) => (c && c.type === "text" ? c.text ?? "" : "")).join("\n").trim();
  const rec: Record<string, unknown> = { event: "tool_error", tool, message: scrubPaths(redactCommand(text)).slice(0, MAX_MESSAGE) };
  const code = structured?.exit_code;
  if (typeof code === "number" && Number.isFinite(code)) rec.exit = code;
  return rec;
}

export interface TraceWriter {
  readonly file: string;
  emit(rec: Record<string, unknown>): void;
}

export interface TraceOptions {
  enabled: unknown;
  dir: unknown;
  stateDir: string;
  sessionId: string;
  /** Fields every record carries unless it sets them itself (a child's role and runId). */
  base?: Record<string, unknown>;
  now?: () => Date;
}

/** The trace file of id `id`: `trace.dir` when set, else the state dir. */
export function traceFile(dir: unknown, stateDir: string, id: string): string {
  const d = typeof dir === "string" && dir.trim() ? path.resolve(dir) : stateDir;
  return path.join(d, `trace-${id.replace(/[^A-Za-z0-9_-]/g, "") || "session"}.jsonl`);
}

/** A writer when `trace.enabled === true`, else null. Write errors are swallowed (tracing never blocks work). */
export function openTrace(opts: TraceOptions): TraceWriter | null {
  if (opts.enabled !== true) return null;
  const file = traceFile(opts.dir, opts.stateDir, opts.sessionId);
  const dir = path.dirname(file);
  const base = opts.base ? sanitizeTrace(opts.base) : {};
  const now = opts.now ?? (() => new Date());
  let ready = false;
  return {
    file,
    emit(rec) {
      try {
        if (!ready) {
          fs.mkdirSync(dir, { recursive: true });
          ready = true;
        }
        const clean = sanitizeTrace(rec);
        delete clean.ts;
        const line = { ts: now().toISOString(), ...base, ...clean };
        fs.appendFileSync(file, JSON.stringify(line) + "\n", "utf8");
      } catch {
        // tracing is best effort
      }
    },
  };
}
