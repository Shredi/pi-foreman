import { createReadStream } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

const DAY_MS = 86_400_000;
const LIMITS = ["judge-limit-row", "judge-limit-total"];
// These are display labels, not rules the gate uses. No string from a row is used as a label.
const PROGRAMS = [
  "awk", "bash", "bun", "cargo", "cat", "cd", "chmod", "cmp", "cp", "curl", "cut", "date", "diff", "docker", "du", "echo", "env", "export", "file", "find", "for", "go", "grep", "gzip", "head", "if", "jq", "kill", "kubectl", "ln", "ls", "make", "mkdir", "mktemp", "mv", "node", "npm", "npx", "patch", "pip", "pnpm", "podman", "powershell", "printf", "ps", "pwd", "pwsh", "python", "python3", "rg", "rm", "rsync", "sed", "sh", "sleep", "sort", "ssh", "stat", "tail", "tar", "tee", "test", "touch", "tr", "tsc", "uname", "uniq", "unzip", "uv", "wc", "wget", "which", "while", "xargs", "yarn", "zip", "zsh",
];
const COMMANDS = new Map([
  ["git", ["add", "branch", "checkout", "clean", "clone", "commit", "config", "diff", "fetch", "log", "merge", "pull", "push", "rebase", "remote", "reset", "restore", "rev-parse", "show", "stash", "status", "switch", "tag", "worktree"]],
  ["gh", ["api", "auth", "issue", "pr", "release", "repo", "run", "workflow"]],
  ["foreman", ["doctor", "features", "ledger", "prs", "reports", "retro", "rounds", "session", "setup", "status", "test-run", "update-check"]],
]);
const SUBCOMMANDS = new Map([
  ["gh pr", ["checks", "close", "comment", "create", "diff", "edit", "list", "merge", "ready", "view"]],
  ["gh run", ["cancel", "download", "list", "rerun", "view", "watch"]],
  ["gh workflow", ["list", "run", "view"]],
  ["foreman session", ["close", "list", "open", "resume"]],
  ["foreman reports", ["expire", "import", "list", "migrate", "set", "show"]],
]);
const LAYERS = ["floor", "default", "review", "dialog", "cache", "child-ask", "classifier", "rule", "mode", "protected"];
const KINDS = ["owner", "round", "child", "headless"];
// These dialogs go straight to decideByDialog in index.ts, not through the
// classifier's question-row writer. Protected-target dialogs do the same.
const DIRECT_ASKS = ["floor-policy-file", "floor-config-keys", "self-modification", "install-root-write"];
const JUDGE_DENIALS = ["judge:invalid_verdict", "judge:model", "judge:no_model", "judge:provider_error", "judge:timeout"];
const RULES = [
  ...LIMITS, ...DIRECT_ASKS, "ask", "gate-error", "no-rule", "ps-nesting", "tool-path-unreadable", "user-stop",
  "child-pr-create", "child-pr-merge", "child-protect", "child-readonly-write", "child-reviewer-write", "child-write-outside",
  "danger-config-keys", "danger-delete-unknown-target", "danger-disk-wipe", "danger-download-shell", "danger-fs-scan", "danger-git", "danger-git-config", "danger-git-push", "danger-inject", "danger-inline-code", "danger-install", "danger-kill-pattern", "danger-login-file", "danger-net-write", "danger-policy-file", "danger-publish", "danger-remote", "danger-remote-command", "danger-unclassified", "danger-unknown-program", "danger-unknown-write-target", "danger-unparsed", "danger-write-outside",
  "floor-builtin-deny", "floor-chmod-system", "floor-delete-outside", "floor-disk", "floor-download-shell", "floor-git-attributes-file", "floor-git-push-child", "floor-git-push-protected", "floor-overwrite-outside", "floor-privilege", "floor-publish", "floor-rm-system", "floor-secret-path", "floor-shutdown",
  "judge", ...JUDGE_DENIALS,
  "judge:owner:data-loss", "judge:owner:default-branch", "judge:owner:global-install", "judge:owner:outbound", "judge:owner:outside-write", "judge:owner:secrets",
  "selfmod-agent-dir", "selfmod-agent-harness", "selfmod-agent-settings", "selfmod-identity", "selfmod-project-claude", "selfmod-project-pi", "selfmod-project-settings", "selfmod-session-dir", "selfmod-state", "selfmod-state-read", "selfmod-user-config",
];
const ANSWERED = ["allow-once", "parent-allow", "comment", "stop"];
const NEVER_SHOWN = ["no-ui", "no-parent"];
const LEGACY_ALLOW = ["allow-once", "parent-allow"];
const note = "Crossings without a question are not known.";

// Same agent-dir rule as core-adapter/env.ts: homeFor and piAgentDir.
function agentDir() {
  const home = (process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME) || homedir();
  const raw = process.env.PI_CODING_AGENT_DIR;
  if (!raw) return join(home, ".pi", "agent");
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(home, raw.slice(2));
  return raw;
}

const fixed = (list, value) => list.find((entry) => entry === value) ?? "other";
const string = (value) => typeof value === "string" ? value : null;
const protectedDialog = (row) => row.layer === "dialog" && typeof row.rule === "string" && /^P[1-9]\d*$/.test(row.rule);

function ruleLabel(row) {
  if (protectedDialog(row)) return "protected";
  if (row.layer === "protected" && typeof row.rule === "string" && /^protected:P[1-9]\d*(?:,P[1-9]\d*)*(?:;classifier\.deny:D[1-9]\d*)?$/.test(row.rule)) {
    return row.rule.includes(";") ? "protected;classifier.deny" : "protected";
  }
  return fixed(RULES, row.rule);
}

function shapeLabel(row) {
  if (!["bash", "powershell", "bg_run"].includes(row.tool) || typeof row.shape !== "string") return null;
  const words = row.shape.trim().split(/\s+/);
  let at = 0;
  while (words[at] === "cd" || words[at] === "set") {
    let end = at + 1;
    while (end < words.length && !/[;&|]/.test(words[end])) end++;
    const sep = words[end] ?? "";
    const attached = /^[^;&|]+(?:;|&&)$/.test(sep);
    const operands = end - at - 1 + Number(attached);
    const cd = words[at] === "cd";
    if (cd && !sep && operands <= 1) break;
    if (!(attached || sep === "&&" || sep === ";") || (cd ? operands !== 1 : !operands || !/^[+-]/.test(words[at + 1]))) return null;
    at = end + 1;
  }
  const [first, second, third] = words.slice(at, at + 3);
  for (const [program, commands] of COMMANDS) {
    if (program !== first) continue;
    const command = commands.find((name) => name === second);
    if (!command) return null;
    const label = `${program} ${command}`;
    const subcommand = SUBCOMMANDS.get(label)?.find((name) => name === third);
    return subcommand ? `${label} ${subcommand}` : label;
  }
  return PROGRAMS.find((name) => name === first) ?? null;
}

function timestamp(ts) {
  if (typeof ts !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(ts)) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) && new Date(ms).toISOString() === ts ? ms : null;
}

const columns = () => ({ count: 0, answered: 0, neverShown: 0, unknown: 0 });
const newGroup = (layer, rule, kind, label) => ({ layer, rule, kind, label, ...columns(), sessions: new Set(), ids: [], waitSum: 0, waited: 0, waitUnknown: 0 });
const byCount = (a, b) => b.count - a.count;

function addIds(group, ids) {
  for (const id of ids) if (group.ids.length < 3 && !group.ids.includes(id)) group.ids.push(id);
}

function summarize({ sessions, waitSum, waited, waitUnknown, ...g }) {
  return { ...g, sessions: sessions.size, wait: { averageMs: waited ? Math.round(waitSum / waited) : null, unknown: waitUnknown } };
}

function foldSingletons(groups) {
  const folded = new Map();
  const rows = [];
  for (const g of groups) {
    if (g.count !== 1) { rows.push(g); continue; }
    const key = JSON.stringify([g.layer, g.rule, g.kind]);
    let row = folded.get(key);
    if (!row) {
      row = newGroup(g.layer, g.rule, g.kind, g.label);
      folded.set(key, row);
      rows.push(row);
    }
    for (const column of ["count", "answered", "neverShown", "unknown", "waitSum", "waited", "waitUnknown"]) row[column] += g[column];
    if (row.count > 1) row.label = "single calls";
    for (const session of g.sessions) row.sessions.add(session);
    addIds(row, g.ids);
  }
  return rows.sort(byCount);
}

async function collect(days) {
  const since = Date.now() - days * DAY_MS;
  const result = {
    days, files: 0, invalidJson: 0, unusableRows: 0, coverage: { first: null, last: null },
    allowedCalls: 0, notJoined: 0, parentDeny: 0, userStop: 0, gateError: 0,
    groups: [], limits: LIMITS.map((rule) => ({ rule, ...columns() })), note,
  };
  const groups = new Map();
  const pending = new Map();
  const provisional = new Map();
  let first = Infinity;
  let last = -Infinity;
  let other = 0;

  function groupRow(row, column, wait, question) {
    const layer = fixed(LAYERS, row.layer);
    const rule = ruleLabel(row);
    const kind = fixed(KINDS, row.kind);
    const label = shapeLabel(row);
    const key = JSON.stringify([layer, string(row.rule), kind, label ?? [string(row.tool), string(row.shape)]]);
    let g = groups.get(key);
    if (!g) {
      g = newGroup(layer, rule, kind, label ?? `other ${++other}`);
      groups.set(key, g);
    }
    g.count++;
    if (column) g[column]++;
    if (row.session && typeof row.session === "string") g.sessions.add(row.session);
    if (wait !== undefined) {
      if (wait === null) g.waitUnknown++;
      else { g.waitSum += wait; g.waited++; }
    }
    const ids = question ? [row.id, question.id] : [row.id];
    addIds(g, ids.map((id) => typeof id === "string" && id.length === 12 && /^[0-9a-f]{12}$/.test(id) ? id : "other"));
  }

  function questionOrDecision(row, ms, key) {
    if (row.layer === "child-ask") return;
    const inPeriod = ms >= since;
    if (row.layer === "dialog" && row.rule === "user-stop") { if (inPeriod) result.userStop++; return; }
    const gateError = row.layer === "floor" && row.rule === "gate-error";
    if (!gateError && row.verdict === "ask") {
      if (key === null) { if (inPeriod) groupRow(row, "unknown", null); return; }
      let open = pending.get(key);
      if (!open) pending.set(key, (open = { questions: [], outstanding: 0, ambiguous: false }));
      open.questions.push({ row, ms });
      if (++open.outstanding > 1) open.ambiguous = true;
      return;
    }
    const dialog = row.layer === "dialog" && (row.verdict === "allow" || row.verdict === "deny");
    if (!dialog && !gateError) {
      if (inPeriod && row.verdict === "allow" && row.layer !== "protected") result.allowedCalls++;
      if (inPeriod && row.verdict === "deny") groupRow(row);
      return;
    }
    const direct = !gateError && (LIMITS.includes(row.rule) || DIRECT_ASKS.includes(row.rule) || protectedDialog(row));
    const open = direct ? undefined : pending.get(key);
    const question = open && !open.ambiguous ? open.questions[0] : undefined;
    if (open && --open.outstanding === 0) {
      pending.delete(key);
      // None of these questions can be attributed to a specific answer.
      if (open.ambiguous) for (const q of open.questions) if (q.ms >= since) groupRow(q.row, "unknown", null);
    }
    if (!inPeriod) return;
    if (gateError) {
      result.gateError++;
      if (question) groupRow(question.row, "unknown", null);
      return;
    }
    if (row.verdict === "allow") result.allowedCalls++;
    if (!question) result.notJoined++;
    const answer = row.answer === undefined && row.verdict === "allow" ? fixed(LEGACY_ALLOW, row.reason) : row.answer;
    const column = ANSWERED.includes(answer) ? "answered" : NEVER_SHOWN.includes(answer) ? "neverShown" : "unknown";
    if (answer === "parent-deny") result.parentDeny++;
    const wait = question && ms >= question.ms ? ms - question.ms : null;
    groupRow(row, column, wait, question?.row);
    const limit = result.limits.find((l) => l.rule === row.rule);
    if (limit) { limit.count++; limit[column]++; }
  }

  function recordRow(row, ms) {
    const key = typeof row.session === "string" && row.session && typeof row.tool === "string" && row.tool && typeof row.shape === "string"
      ? JSON.stringify([row.session, row.tool, row.shape]) : null;
    // judgeDanger can immediately finalize a child judge row as an unreadable-write refusal.
    // Hold only a candidate predecessor per key, before it can count or make an ask ambiguous.
    const child = key !== null && row.kind === "child";
    const previous = provisional.get(key);
    if (previous) {
      provisional.delete(key);
      if (!(child && row.layer === "rule" && row.verdict === "deny" && row.rule === "danger-write-outside")) {
        questionOrDecision(previous.row, previous.ms, key);
      }
    }
    if (child && row.layer === "classifier" && (row.verdict === "ask" && row.rule === "judge:owner:outside-write" || row.verdict === "deny" && JUDGE_DENIALS.includes(row.rule))) {
      provisional.set(key, { row, ms });
    } else questionOrDecision(row, ms, key);
  }

  // Read the older file first so an open question can end in the current file.
  for (const name of ["log.1.jsonl", "log.jsonl"]) {
    const input = createReadStream(join(agentDir(), "pi-foreman", "state", "gate", name), { encoding: "utf8", flags: "r" });
    input.on("open", () => { result.files++; });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        let row;
        try { row = JSON.parse(line); } catch { result.invalidJson++; continue; }
        const ms = timestamp(row?.ts);
        if (ms === null) { result.unusableRows++; continue; }
        first = Math.min(first, ms);
        last = Math.max(last, ms);
        recordRow(row, ms);
      }
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    } finally { lines.close(); input.destroy(); }
  }
  for (const [key, { row, ms }] of provisional) questionOrDecision(row, ms, key);
  for (const open of pending.values()) {
    for (const q of open.questions) if (q.ms >= since) groupRow(q.row, "unknown", null);
  }
  if (first !== Infinity) result.coverage = { first: new Date(first).toISOString(), last: new Date(last).toISOString() };
  result.groups = [...groups.values()];
  return result;
}

function duration(ms) {
  const [scale, unit] = ms >= 3_600_000 ? [3_600_000, "h"] : ms >= 60_000 ? [60_000, "min"] : [1000, "s"];
  return `${Number((ms / scale).toFixed(3))} ${unit}`;
}

function print(r) {
  const table = (values) => `| ${values.join(" | ")} |`;
  console.log(`Permission review: last ${r.days} days`);
  console.log(r.coverage.first ? `Log coverage: ${r.coverage.first} to ${r.coverage.last}` : r.files ? "Log coverage: no dated rows" : "Log coverage: no log files");
  console.log(`Invalid JSON: ${r.invalidJson}; unusable rows: ${r.unusableRows}; allowed calls: ${r.allowedCalls}; not joined: ${r.notJoined}`);
  console.log(`Parent deny (unknown): ${r.parentDeny}; user-stop: ${r.userStop}; gate-error: ${r.gateError}\n`);
  console.log(table(["Layer", "Rule", "Kind", "Shape label", "Count", "Sessions", "Answered", "Never shown", "Unknown", "Wait", "Example row ids"]));
  console.log(table(Array(11).fill("---")));
  for (const g of foldSingletons(r.groups).map(summarize)) {
    const average = g.wait.averageMs === null ? "" : `${duration(g.wait.averageMs)} mean`;
    const wait = [average, g.wait.unknown ? `unknown (${g.wait.unknown})` : ""].filter(Boolean).join("; ") || "—";
    console.log(table([g.layer, g.rule, g.kind, g.label, g.count, g.sessions, g.answered, g.neverShown, g.unknown, wait, g.ids.join(", ")]));
  }
  console.log("\nLimit questions:");
  console.log(table(["Rule", "Count", "Answered", "Never shown", "Unknown"]));
  console.log(table(Array(5).fill("---")));
  for (const l of r.limits) console.log(table([l.rule, l.count, l.answered, l.neverShown, l.unknown]));
  console.log(`\n${r.note}`);
}

let opts;
try {
  opts = parseArgs({ options: { days: { type: "string", default: "7" }, json: { type: "boolean" } } }).values;
  if (!/^\d+$/.test(opts.days) || !Number.isSafeInteger(Number(opts.days)) || Number(opts.days) < 1) throw new Error();
} catch {
  console.error("Usage: node permission-counts.mjs [--days POSITIVE_INTEGER] [--json]");
  process.exitCode = 2;
}
if (opts && !process.exitCode) {
  try {
    const result = await collect(Number(opts.days));
    if (opts.json) console.log(JSON.stringify({ ...result, groups: result.groups.sort(byCount).map(summarize) }, null, 2));
    else print(result);
  } catch {
    console.error("Permission review could not read the gate log.");
    process.exitCode = 1;
  }
}
