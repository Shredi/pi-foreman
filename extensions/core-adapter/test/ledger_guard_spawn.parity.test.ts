// Live parity of the TypeScript spawn gate (ledger-guard-spawn.ts `main`) with core/scripts/ledger_guard_spawn.py: the same stdin payload, env and file tree through both,
// compared on stdout bytes, stderr, exit code and every file written (metrics, marker, task sidecar). Entry flag sets: `-X utf8 -E -s` and `-I`. Skips cleanly without Python.
import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, test } from "node:test";
import { main } from "../ledger-guard-spawn.ts";
import { needPython, pyUnidataVersion } from "./_parity.ts";
import { runGuardCase, type GuardCase } from "./_guard-parity.ts";

const SCRIPT = path.resolve(import.meta.dirname, "..", "..", "..", "core", "scripts", "ledger_guard_spawn.py");
const MODULE = "ledger_guard_spawn";

const GIT = { ".git/HEAD": "ref: refs/heads/main\n" };
const OPEN = "# L\n\n- [ ] 1. a\n- [ ] V. v\n";
const CLOSED = "# L\n\n- [x] 1. a\n- [x] V. v\n";
const FENCED = "# L\n\n```\n- [ ] 1. a\n```\n";
const LEDGER = ".workflow/LEDGER-x.md";
const MARKER = (s: string): string => `../tmp/fable-orch-model-${s}.json`;
const B = (extra = ""): string => `{"ledger": "${LEDGER}"${extra ? `, ${extra}` : ""}}`;
const big = (n: number): string => "x".repeat(n);
const agent = (prompt: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ tool_name: "Agent", tool_input: { prompt }, session_id: "s1", ...extra });
const c = (name: string, stdin: unknown, more: Partial<GuardCase> = {}): GuardCase => ({ name, stdin, ...more, files: { ...(more.noGit ? {} : GIT), ...more.files } });

const LOOP_FILES = { "a/.workflow/LEDGER-a.md": OPEN, "a/b/f": "" };
const LOOP_LINKS = { loop: "loop", lnk: "a/b" };
const LINK_CHAIN: Record<string, string> = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`.workflow/LEDGER-c${i}.md`, i === 44 ? "LEDGER-real.md" : `LEDGER-c${i + 1}.md`]));

const CASES: GuardCase[] = [
  // threshold
  c("1499 chars passes", agent(big(1499))),
  c("1500 chars passes (not over)", agent(big(1500))),
  c("1501 chars is denied", agent(big(1501))),
  c("multi-byte chars count as characters", agent("é".repeat(1500))),
  c("astral chars count as one", agent("😀".repeat(1500))),
  c("astral chars over", agent("😀".repeat(1501))),
  c("threshold env 10", agent(big(11)), { env: { LEDGER_GUARD_THRESHOLD: "10" } }),
  c("threshold env negative clamps to 0", agent("a"), { env: { LEDGER_GUARD_THRESHOLD: "-5" } }),
  c("threshold env garbage falls back", agent(big(1501)), { env: { LEDGER_GUARD_THRESHOLD: "abc" } }),
  c("threshold env with spaces and underscore", agent(big(11)), { env: { LEDGER_GUARD_THRESHOLD: " 1_0 " } }),
  c("threshold env empty", agent(big(1501)), { env: { LEDGER_GUARD_THRESHOLD: "" } }),
  c("threshold huge", agent(big(1501)), { env: { LEDGER_GUARD_THRESHOLD: "9".repeat(40) } }),
  // payload shape
  c("malformed json", "{not json"),
  c("empty stdin", ""),
  c("json list", "[1,2]"),
  c("json null", "null"),
  c("no tool_input", { tool_name: "Agent", session_id: "s1" }),
  c("tool_input not a dict", { tool_name: "Agent", tool_input: "x" }),
  c("prompt not a string", { tool_name: "Agent", tool_input: { prompt: 5 }, session_id: "s1" }),
  c("unknown tool", { tool_name: "Bash", tool_input: { prompt: big(2000) } }),
  c("no session id", { tool_name: "Agent", tool_input: { prompt: big(2000) } }),
  c("fork passes", agent(big(2000), {}) && { tool_name: "Agent", tool_input: { prompt: big(2000), subagent_type: " Fork " }, session_id: "s1" }),
  c("fork with non-string subagent_type", { tool_name: "Agent", tool_input: { prompt: big(2000), subagent_type: 5 }, session_id: "s1" }),
  c("Workflow script over threshold", { tool_name: "Workflow", tool_input: { script: big(1501) }, session_id: "s1" }),
  c("Workflow script under threshold", { tool_name: "Workflow", tool_input: { script: big(1500), prompt: big(2000) }, session_id: "s1" }),
  c("Task tool", { tool_name: "Task", tool_input: { prompt: big(1501) }, session_id: "s1" }),
  c("duplicate keys", '{"tool_name":"Agent","tool_name":"Task","tool_input":{"prompt":"' + big(1501) + '"},"session_id":"s1"}'),
  // plan mode and plain mode
  c("plan mode passes with a notice", agent(big(1501), { permission_mode: " plan " })),
  c("plan mode with a ledger passes silently", agent(big(1501), { permission_mode: "plan" }), { files: { [LEDGER]: OPEN } }),
  c("permission_mode not a string", agent(big(1501), { permission_mode: 7 })),
  c("plain mode", agent(big(1501)), { env: { FABLE_ORCH_MODE: " PLAIN " } }),
  c("plain mode, TaskCreate", { tool_name: "TaskCreate", session_id: "s1" }, { env: { FABLE_ORCH_MODE: "plain", LEDGER_GUARD_TASKS: "1" } }),
  c("other mode", agent(big(1501)), { env: { FABLE_ORCH_MODE: "full" } }),
  // ledger discovery
  c("open ledger in cwd passes", agent(big(1501)), { files: { [LEDGER]: OPEN } }),
  c("open ledger passes, metrics line", agent(big(1501)), { files: { [LEDGER]: OPEN } }),
  c("closed ledger, fresh, passes", agent(big(1501)), { files: { [LEDGER]: CLOSED } }),
  c("fenced-only open item counts as closed", agent(big(1501)), { files: { [LEDGER]: FENCED }, ago: { [LEDGER]: 0 } }),
  c("non-ledger name ignored", agent(big(1501)), { files: { ".workflow/NOTES.md": OPEN } }),
  c("archive name ignored", agent(big(1501)), { files: { ".workflow/LEDGER-x-archive.md": OPEN } }),
  c("done.md name ignored", agent(big(1501)), { files: { ".workflow/LEDGER-x.done.md": OPEN } }),
  c("marker binds a done.md name: drops binding", agent(big(1501)), { files: { ".workflow/LEDGER-x.done.md": OPEN, [MARKER("s1")]: '{"ledger": ".workflow/LEDGER-x.done.md"}' } }),
  c("empty ledger file", agent(big(1501)), { files: { [LEDGER]: "" } }),
  c("two ledgers, newest wins", agent(big(1501)), { files: { ".workflow/LEDGER-a.md": CLOSED, ".workflow/LEDGER-b.md": OPEN }, ago: { ".workflow/LEDGER-a.md": 100, ".workflow/LEDGER-b.md": 10 } }),
  c("payload cwd names a subdir", agent(big(1501), { cwd: "sub" }), { files: { [LEDGER]: OPEN, "sub/f": "" } }),
  c("payload cwd empty", agent(big(1501), { cwd: "" }), { files: { [LEDGER]: OPEN } }),
  c("payload cwd not a string", agent(big(1501), { cwd: 5 }), { files: { [LEDGER]: OPEN } }),
  c("payload cwd missing dir", agent(big(1501), { cwd: "nope" }), { files: { [LEDGER]: OPEN } }),
  c("ledger with CRLF", agent(big(1501)), { files: { [LEDGER]: OPEN.replace(/\n/g, "\r\n") } }),
  c("ledger with invalid utf8 replaced", agent(big(1501)), { files: { [LEDGER]: "- [ ] 1. a�\n" } }),
  // stale complete ledgers (the marker must bind the ledger, or no ledger counts at all)
  c("stale closed ledger is ignored", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B(`"started": 5000000000`) }, ago: { [LEDGER]: 100000 } }),
  c("stale closed ledger, started in the past", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B(`"started": 1000`) }, ago: { [LEDGER]: 100000 } }),
  c("closed ledger older than the session (mtime start)", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B() }, ago: { [LEDGER]: 100000, [MARKER("s1")]: 10 } }),
  c("closed ledger touched since the session started", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B() }, ago: { [LEDGER]: 5, [MARKER("s1")]: 100 } }),
  c("closed ledger, no started and a fresh marker", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B() }, ago: { [LEDGER]: 100000 } }),
  c("stale closed ledger, no marker (legacy discovery)", agent(big(1501)), { files: { [LEDGER]: CLOSED }, ago: { [LEDGER]: 100000 } }),
  c("started is a numeric string", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B(`"started": "5000000000"`) }, ago: { [LEDGER]: 100000 } }),
  c("started is a non-numeric string (falls back to the mtime)", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B(`"started": "soon"`) }, ago: { [LEDGER]: 100000, [MARKER("s1")]: 10 } }),
  c("started is null", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B(`"started": null`) }, ago: { [LEDGER]: 100000, [MARKER("s1")]: 10 } }),
  c("started is a bool", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B(`"started": true`) }, ago: { [LEDGER]: 100000 } }),
  c("started is a list (float() fails: mtime)", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B(`"started": [1]`) }, ago: { [LEDGER]: 100000, [MARKER("s1")]: 10 } }),
  c("started is nan", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B(`"started": NaN`) }, ago: { [LEDGER]: 100000 } }),
  c("started is infinite", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B(`"started": Infinity`) }, ago: { [LEDGER]: 100000 } }),
  c("started within the 5 s slack", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B() }, ago: { [LEDGER]: 12, [MARKER("s1")]: 10 } }),
  c("started just outside the 5 s slack", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B() }, ago: { [LEDGER]: 20, [MARKER("s1")]: 10 } }),
  c("stale ledger and plan mode", agent(big(1501), { permission_mode: "plan" }), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B(`"started": 5000000000`) }, ago: { [LEDGER]: 100000 } }),
  c("open ledger is never stale", agent(big(1501)), { files: { [LEDGER]: OPEN, [MARKER("s1")]: B(`"started": 5000000000`) }, ago: { [LEDGER]: 100000 } }),
  c("accented text in a closed stale ledger", agent(big(1501)), { files: { [LEDGER]: "\xff\xfe- [x] 1. a\n", [MARKER("s1")]: B(`"started": 5000000000`) }, ago: { [LEDGER]: 100000 } }),
  c("closed ledger, empty session id (no started time)", agent(big(1501), { session_id: "" }), { files: { [LEDGER]: CLOSED }, ago: { [LEDGER]: 100000 } }),
  // ledger names and directories
  ...["ledgers.md", "ledgerish.md", "LEDGER.md", "LEDGER_topic.md", "ledger-x.md", "LEDGER-x_archive.md", "LEDGER-archive-migration.md", "LEDGER-x.MD", "LEDGER"].map((n) => c(`name ${n}`, agent(big(1501)), { files: { [`.workflow/${n}`]: OPEN } })),
  c("a directory named like a ledger", agent(big(1501)), { files: { ".workflow/LEDGER-d.md/x": "" } }),
  c("no .git: the search climbs to the root", agent(big(1501)), { noGit: true }),
  // marker / session binding
  c("marker binds an existing ledger", agent(big(1501)), { files: { [LEDGER]: OPEN, [MARKER("s1")]: `{"ledger": "${LEDGER}"}` } }),
  c("marker without ledger: nothing counts", agent(big(1501)), { files: { [LEDGER]: OPEN, [MARKER("s1")]: "{}" } }),
  c("marker binds a missing ledger: drops the binding", agent(big(1501)), { files: { [MARKER("s1")]: `{"ledger": ".workflow/LEDGER-gone.md", "k": 1}` } }),
  c("marker binds a non-live name", agent(big(1501)), { files: { ".workflow/NOTES.md": OPEN, [MARKER("s1")]: '{"ledger": ".workflow/NOTES.md"}' } }),
  c("marker ledger not a string", agent(big(1501)), { files: { [LEDGER]: OPEN, [MARKER("s1")]: '{"ledger": 5}' } }),
  c("marker corrupt", agent(big(1501)), { files: { [LEDGER]: OPEN, [MARKER("s1")]: "{oops" } }),
  c("marker is a list", agent(big(1501)), { files: { [LEDGER]: OPEN, [MARKER("s1")]: "[]" } }),
  c("marker of another session", agent(big(1501)), { files: { [LEDGER]: OPEN, [MARKER("s2")]: `{"ledger": "${LEDGER}"}` } }),
  c("session id with odd characters", agent(big(1501), { session_id: "a/b ../c" }), { files: { [LEDGER]: OPEN, "../tmp/fable-orch-model-abc.json": "{}" } }),
  c("session id not a string", agent(big(1501), { session_id: 12 }), { files: { [LEDGER]: OPEN } }),
  c("session id empty", agent(big(1501), { session_id: "" }), { files: { [LEDGER]: OPEN } }),
  c("plugin install, no marker: nothing counts", agent(big(1501)), { files: { [LEDGER]: OPEN }, env: { CLAUDE_PLUGIN_ROOT: "/p" } }),
  c("plugin install, no session id: discovery", agent(big(1501), { session_id: "" }), { files: { [LEDGER]: OPEN }, env: { CLAUDE_PLUGIN_ROOT: "/p" } }),
  c("session binding env", agent(big(1501)), { files: { [LEDGER]: OPEN }, env: { FABLE_ORCH_SESSION_BINDING: "1" } }),
  c("session binding env other value", agent(big(1501)), { files: { [LEDGER]: OPEN }, env: { FABLE_ORCH_SESSION_BINDING: "yes" } }),
  c("plugin install with marker bound", agent(big(1501)), { files: { [LEDGER]: OPEN, [MARKER("s1")]: `{"ledger": "${LEDGER}"}` }, env: { CLAUDE_PLUGIN_ROOT: "/p" } }),
  // metrics env
  c("metrics off", agent(big(1501)), { env: { FABLE_ORCH_METRICS: "0" } }),
  c("metrics dir", agent(big(1501)), { env: { FABLE_ORCH_METRICS_DIR: "m/dir" } }),
  c("metrics dir with tilde", agent(big(1501)), { env: { FABLE_ORCH_METRICS_DIR: "~/mm" } }),
  c("metrics harness", agent(big(1501)), { env: { FABLE_ORCH_HARNESS: " pi " } }),
  c("metrics pass line", agent(big(1501)), { files: { [LEDGER]: OPEN }, env: { FABLE_ORCH_HARNESS: "pi" } }),
  c("metrics dir is a file", agent(big(1501)), { files: { "m": "x" }, env: { FABLE_ORCH_METRICS_DIR: "m" } }),
  c("metrics dir dotdot through a missing folder", agent(big(1501)), { env: { FABLE_ORCH_METRICS_DIR: "a/b/../c" } }),
  c("metrics dir dotdot through an existing folder", agent(big(1501)), { files: { "a/b/keep": "x" }, env: { FABLE_ORCH_METRICS_DIR: "a/b/../c" } }),
  c("metrics appends to an existing file", agent(big(1501)), { files: { "../home/.claude/fable-orch/metrics.jsonl": '{"old":1}\n' } }),
  c("metrics session truncated to 8", agent(big(1501), { session_id: "abcdefghijkl" })),
  c("metrics non-ascii session", agent(big(1501), { session_id: "ünï😀cödé-xyz" })),
  // CPython float() strips only the Unicode White_Space set: U+001C-U+001F are not stripped (a started text with one falls back to the marker mtime)
  ...["\u001c7", "\u001f7 ", "7\u001f", "7\u001c", " \u001d7", "\u001e4102444800", "4102444800\u001d", "\u001f4102444800\u001f", "\u00a07", "7\u2003", "\u00857\u3000", " 7 "].map((st) =>
    c(`started ${JSON.stringify(st)}`, agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: `{"ledger": "${LEDGER}", "started": ${JSON.stringify(st)}}` }, ago: { [LEDGER]: 100 } }),
  ),
  c("started with U+001F, stale ledger denied by the mtime fallback", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: `{"ledger": "${LEDGER}", "started": "\u001f7 "}` }, ago: { [LEDGER]: 100, [MARKER("s1")]: 10 } }),
  // NUL in the payload cwd: os.path.realpath raises ValueError, the hook fails open (no metrics line either)
  c("cwd NUL, legacy discovery, open ledger in the parent", agent(big(1501), { cwd: "sub\u0000x" }), { files: { [LEDGER]: OPEN, "sub/f": "" } }),
  c("cwd NUL, no session id", { tool_name: "Agent", tool_input: { prompt: big(1501) }, cwd: "sub/\u0000" }, { files: { [LEDGER]: OPEN, "sub/f": "" } }),
  c("cwd NUL deeper", agent(big(1501), { cwd: "sub/a\u0000x/b" }), { files: { [LEDGER]: OPEN, "sub/f": "" } }),
  c("cwd NUL, no ledger in reach", agent(big(1501), { cwd: "sub\u0000x" }), { files: { "sub/f": "" } }),
  c("cwd NUL, session id empty (discovery)", agent(big(1501), { cwd: "x\u0000", session_id: "" }), { files: { [LEDGER]: OPEN } }),
  // `..` in a path: the kernel resolves the part before it first (a missing part fails, a link is followed)
  c("marker ledger dotdot through an existing dir", agent(big(1501)), { files: { [LEDGER]: OPEN, "sub/f": "", [MARKER("s1")]: `{"ledger": "sub/../${LEDGER}"}` } }),
  c("marker ledger dotdot through a missing dir", agent(big(1501)), { files: { [LEDGER]: OPEN, [MARKER("s1")]: `{"ledger": "missing/../${LEDGER}", "o": 1}` } }),
  c("marker ledger dotdot through a link", agent(big(1501)), { files: { "sub/.workflow/LEDGER-x.md": OPEN, "sub/deep/f": "", [MARKER("s1")]: '{"ledger": "lnk/../.workflow/LEDGER-x.md"}' }, links: { lnk: "sub/deep" } }),
  c("payload cwd dotdot through a link", agent(big(1501), { cwd: "lnk/.." , session_id: "" }), { files: { "sub/.workflow/LEDGER-x.md": OPEN, "sub/deep/f": "" }, links: { lnk: "sub/deep" } }),
  c("payload cwd dotdot through a missing dir", agent(big(1501), { cwd: "missing/..", session_id: "" }), { files: { [LEDGER]: OPEN } }),
  c("payload cwd through a link", agent(big(1501), { cwd: "lnk", session_id: "" }), { files: { "sub/.workflow/LEDGER-x.md": OPEN }, links: { lnk: "sub" } }),
  // a link whose target the kernel refuses (`..` after a missing part, a trailing `/` or `/.` on a file, more than 40 links): not a file, the same as in Python
  ...[["missing dotdot", "missing/../LEDGER-real.md"], ["trailing slash", "LEDGER-real.md/"], ["trailing dot", "LEDGER-real.md/."], ["dotdot after a file", "LEDGER-real.md/../LEDGER-real.md"]].flatMap(([n, t]) => [
    c(`bound ledger is a link: ${n}`, agent(big(1501)), { files: { ".workflow/LEDGER-real.md": OPEN, [MARKER("s1")]: `{"ledger": "${LEDGER}"}` }, links: { [LEDGER]: t } }),
    c(`legacy ledger is a link: ${n}`, agent(big(1501)), { files: { ".workflow/real.txt": OPEN }, links: { [LEDGER]: t.replace("LEDGER-real.md", "real.txt") } }),
  ]),
  c("bound ledger: chain of 45 links", agent(big(1501)), { files: { ".workflow/LEDGER-real.md": OPEN, [MARKER("s1")]: '{"ledger": ".workflow/LEDGER-c0.md"}' }, links: LINK_CHAIN }),
  c("bound ledger: chain of 20 links (control)", agent(big(1501)), { files: { ".workflow/LEDGER-real.md": OPEN, [MARKER("s1")]: '{"ledger": ".workflow/LEDGER-c25.md"}' }, links: LINK_CHAIN }),
  c("marker is a link: missing dotdot", agent(big(1501)), { files: { [LEDGER]: OPEN, "../tmp/real-marker.json": `{"ledger": "${LEDGER}"}` }, links: { [MARKER("s1")]: "missing/../real-marker.json" } }),
  c("task sidecar is a link: missing dotdot", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "1" }, links: { "../tmp/fable-orch-tasks-s1.json": "missing/../real-tasks.json" } }),
  // CPython 3.13 realpath keeps resolving the parts after a link loop (3.12 stopped at the loop): `loop/../lnk` is `<root>/a/b`, where the ledger one level up is found
  c("payload cwd: loop, dotdot, link (legacy discovery)", { tool_name: "Agent", tool_input: { prompt: big(1501) }, cwd: "loop/../lnk" }, { files: LOOP_FILES, links: LOOP_LINKS }),
  c("payload cwd: link without a loop (control)", { tool_name: "Agent", tool_input: { prompt: big(1501) }, cwd: "lnk" }, { files: LOOP_FILES, links: LOOP_LINKS }),
  // decimal digits: CPython 3.13 knows Unicode 15.1, Node more (U+11BF1 Sunuwar, U+11BF2 Sunuwar are Nd only from Unicode 16)
  c("marker started is a Unicode 16 digit (float() raises)", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: JSON.stringify({ ledger: LEDGER, started: "\u{11BF1}" }) }, ago: { [LEDGER]: 100 } }),
  c("marker started is a Unicode 15 digit (control)", agent(big(1501)), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: JSON.stringify({ ledger: LEDGER, started: "\u{1D7D8}" }) }, ago: { [LEDGER]: 100 } }),
  c("task sidecar count is two Unicode 16 digits (int() raises)", { tool_name: "TaskCreate", session_id: "s1" }, { files: { "../tmp/fable-orch-tasks-s1.json": JSON.stringify({ count: "\u{11BF2}\u{11BF2}" }) } }),
  // expanduser without HOME asks the passwd entry (metrics off: the passwd home is the real one)
  c("HOME unset", agent(big(1501)), { unsetHome: true, env: { FABLE_ORCH_METRICS: "0" }, files: { [LEDGER]: OPEN } }),
  c("HOME unset, no git, discovery climbs", agent(big(1501), { session_id: "" }), { unsetHome: true, noGit: true, env: { FABLE_ORCH_METRICS: "0" } }),
  // TaskCreate
  c("TaskCreate 1st", { tool_name: "TaskCreate", session_id: "s1" }),
  c("TaskCreate 2nd", { tool_name: "TaskCreate", session_id: "s1" }, { files: { "../tmp/fable-orch-tasks-s1.json": '{"count": 1, "denied": false}' } }),
  c("TaskCreate 3rd is denied", { tool_name: "TaskCreate", session_id: "s1" }, { files: { "../tmp/fable-orch-tasks-s1.json": '{"count": 2, "denied": false}' } }),
  c("TaskCreate 3rd already denied", { tool_name: "TaskCreate", session_id: "s1" }, { files: { "../tmp/fable-orch-tasks-s1.json": '{"count": 2, "denied": true}' } }),
  c("TaskCreate 4th after the deny", { tool_name: "TaskCreate", session_id: "s1" }, { files: { "../tmp/fable-orch-tasks-s1.json": '{"count": 3, "denied": true}' } }),
  c("TaskCreate with a ledger", { tool_name: "TaskCreate", session_id: "s1" }, { files: { [LEDGER]: OPEN, "../tmp/fable-orch-tasks-s1.json": '{"count": 5}' } }),
  c("TaskCreate with a stale ledger", { tool_name: "TaskCreate", session_id: "s1" }, { files: { [LEDGER]: CLOSED, [MARKER("s1")]: B(), "../tmp/fable-orch-tasks-s1.json": '{"count": 2}' }, ago: { [LEDGER]: 100000, [MARKER("s1")]: 10 } }),
  c("TaskCreate limit 2", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "2" }, files: { "../tmp/fable-orch-tasks-s1.json": '{"count": 1}' } }),
  c("TaskCreate limit 0 disables", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "0" } }),
  c("TaskCreate limit negative", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "-1" } }),
  c("TaskCreate limit garbage", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "x" }, files: { "../tmp/fable-orch-tasks-s1.json": '{"count": 2}' } }),
  c("TaskCreate limit 1", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "1" } }),
  c("TaskCreate no session id", { tool_name: "TaskCreate" }, { env: { LEDGER_GUARD_TASKS: "1" } }),
  c("TaskCreate corrupt sidecar", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "1" }, files: { "../tmp/fable-orch-tasks-s1.json": "{oops" } }),
  c("TaskCreate sidecar is a list", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "1" }, files: { "../tmp/fable-orch-tasks-s1.json": "[1]" } }),
  c("TaskCreate count is a string", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "5" }, files: { "../tmp/fable-orch-tasks-s1.json": '{"count": "4"}' } }),
  c("TaskCreate count is a float", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "5" }, files: { "../tmp/fable-orch-tasks-s1.json": '{"count": 3.9}' } }),
  c("TaskCreate count is a list", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "5" }, files: { "../tmp/fable-orch-tasks-s1.json": '{"count": [1]}' } }),
  c("TaskCreate count is a bool", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "5" }, files: { "../tmp/fable-orch-tasks-s1.json": '{"count": true}' } }),
  c("TaskCreate count is zero", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "5" }, files: { "../tmp/fable-orch-tasks-s1.json": '{"count": 0, "denied": 0}' } }),
  c("TaskCreate denied is a string", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "1" }, files: { "../tmp/fable-orch-tasks-s1.json": '{"count": 0, "denied": "no"}' } }),
  c("TaskCreate extra keys dropped", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "9" }, files: { "../tmp/fable-orch-tasks-s1.json": '{"zz": 1, "count": 1}' } }),
  c("TaskCreate in plan mode still denies", { tool_name: "TaskCreate", session_id: "s1", permission_mode: "plan" }, { env: { LEDGER_GUARD_TASKS: "1" } }),
  c("TaskCreate metrics suppressed", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "1" }, files: { "../tmp/fable-orch-tasks-s1.json": '{"count": 4, "denied": true}' } }),
  c("TaskCreate large count", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "1" }, files: { "../tmp/fable-orch-tasks-s1.json": `{"count": ${"9".repeat(30)}}` } }),
  // sidecar that Python's open(path, "a+") cannot open: the hook passes (returns None) and keeps passing
  c("TaskCreate read-only sidecar passes", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "1" }, files: { "../tmp/fable-orch-tasks-s1.json": '{"count": 5}' }, modes: { "../tmp/fable-orch-tasks-s1.json": 0o444 } }),
  c("TaskCreate read-only sidecar, below the limit", { tool_name: "TaskCreate", session_id: "s1" }, { files: { "../tmp/fable-orch-tasks-s1.json": '{"count": 0}' }, modes: { "../tmp/fable-orch-tasks-s1.json": 0o444 } }),
  c("TaskCreate sidecar is a directory passes", { tool_name: "TaskCreate", session_id: "s1" }, { env: { LEDGER_GUARD_TASKS: "1" }, files: { "../tmp/fable-orch-tasks-s1.json/x": "" } }),
];

// The port's digit table is CPython 3.13's (Unicode 15.1.0); an interpreter with newer unicodedata (the Windows `py -3` pick) accepts these digits.
const UNICODE_16_CASES = new Set(["marker started is a Unicode 16 digit (float() raises)", "task sidecar count is two Unicode 16 digits (int() raises)"]);

describe("ledger_guard_spawn.py parity", () => {
  for (const k of CASES) {
    test(k.name, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      if (UNICODE_16_CASES.has(k.name)) {
        const ver = pyUnidataVersion(py);
        if (ver !== "15.1.0") {
          t.skip(`the interpreter's unicodedata.unidata_version is ${ver}, the digit table is Unicode 15.1.0 (CPython 3.13)`);
          return;
        }
      }
      for (const r of await runGuardCase(py, SCRIPT, main, MODULE, k)) assert.equal(r.equal, true, `${r.flags.join(" ")}: ${r.detail}`);
    });
  }
});
