// Live parity of the TypeScript Stop gate (ledger-guard-stop.ts `main`) with core/scripts/ledger_guard_stop.py: same stdin payload, env and file tree through both,
// compared on stdout bytes, stderr, exit code and every file written (metrics, marker, stop sidecar). Entry flag sets: `-X utf8 -E -s` and `-I`.
// Every case runs under the env buildGuardEnv gives the guard (FABLE_ORCH_SWARM_CLEANUP=0, FABLE_ORCH_TEAMMATE_STOP=1): the sweep and the `ps` walk are not ported (dead under Pi).
import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, test } from "node:test";
import { main } from "../ledger-guard-stop.ts";
import { needPython } from "./_parity.ts";
import { runGuardCase, type GuardCase } from "./_guard-parity.ts";

const SCRIPT = path.resolve(import.meta.dirname, "..", "..", "..", "core", "scripts", "ledger_guard_stop.py");
const MODULE = "ledger_guard_stop";

const PI_ENV = { FABLE_ORCH_SWARM_CLEANUP: "0", FABLE_ORCH_TEAMMATE_STOP: "1" };
const GIT = { ".git/HEAD": "ref: refs/heads/main\n" };
const OPEN = "# L\n\n- [ ] 1. a\n- [~] 2. deferred: x\n- [ ] V. v\n";
const CLOSED = "# L\n\n- [x] 1. a\n- [x] V. v\n";
const FENCED = "# L\n\n```\n- [ ] 1. a\n```\n- [x] 2. b\n";
const LEDGER = ".workflow/LEDGER-x.md";
const MARKER = (s: string): string => `../tmp/fable-orch-model-${s}.json`;
const STOP = (s: string): string => `../tmp/fable-orch-stop-${s}.json`;
const stop = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ session_id: "s1", ...extra });
const c = (name: string, stdin: unknown, more: Partial<GuardCase> = {}): GuardCase => ({ name, stdin, ...more, env: { ...PI_ENV, ...more.env }, files: { ...(more.noGit ? {} : GIT), ...more.files } });
const many = (n: number): string => Array.from({ length: n }, (_, i) => `- [ ] ${i + 1}. item ${i + 1}`).join("\n") + "\n";

const LOOP_FILES = { "a/.workflow/LEDGER-a.md": OPEN, "a/b/f": "" };
const LOOP_LINKS = { loop: "loop", lnk: "a/b" };
const LINK_CHAIN: Record<string, string> = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`.workflow/LEDGER-c${i}.md`, i === 44 ? "LEDGER-real.md" : `LEDGER-c${i + 1}.md`]));

const CASES: GuardCase[] = [
  // payload shape
  c("malformed json", "{nope"),
  c("empty stdin", ""),
  c("json list", "[]"),
  c("json null", "null"),
  c("empty object", {}),
  c("stop_hook_active", stop({ stop_hook_active: true }), { files: { [LEDGER]: OPEN, [MARKER("s1")]: `{"ledger": "${LEDGER}"}` } }),
  c("stop_hook_active is 0", stop({ stop_hook_active: 0 }), { files: { [LEDGER]: OPEN } }),
  c("stop_hook_active is a string", stop({ stop_hook_active: "no" }), { files: { [LEDGER]: OPEN } }),
  c("duplicate keys", '{"session_id":"s1","session_id":"s2"}', { files: { [LEDGER]: OPEN } }),
  // missing ledger and open/closed items
  c("missing ledger", stop()),
  c("open items block", stop(), { files: { [LEDGER]: OPEN } }),
  c("closed ledger passes", stop(), { files: { [LEDGER]: CLOSED } }),
  c("fenced open item is not counted", stop(), { files: { [LEDGER]: FENCED } }),
  c("open item after a fence closes", stop(), { files: { [LEDGER]: "```\n- [ ] 9. a\n```\n- [ ] 1. b\n" } }),
  c("open item inside an unclosed fence", stop(), { files: { [LEDGER]: "- [x] 1. a\n```\n- [ ] 2. b\n" } }),
  c("tilde fence", stop(), { files: { [LEDGER]: "~~~\n- [ ] 2. b\n~~~\n" } }),
  c("indented fence", stop(), { files: { [LEDGER]: "  ```text\n- [ ] 2. b\n  ```\n- [ ] 3. c\n" } }),
  c("longer closing fence", stop(), { files: { [LEDGER]: "```\n- [ ] 2. b\n````\n- [ ] 3. c\n" } }),
  c("shorter closing fence", stop(), { files: { [LEDGER]: "````\n- [ ] 2. b\n```\n- [ ] 3. c\n" } }),
  c("empty ledger", stop(), { files: { [LEDGER]: "" } }),
  c("11 open items", stop(), { files: { [LEDGER]: many(11) } }),
  c("10 open items", stop(), { files: { [LEDGER]: many(10) } }),
  c("12 open items with long lines", stop(), { files: { [LEDGER]: Array.from({ length: 12 }, (_, i) => `- [ ] ${i + 1}. ${"é".repeat(250)}`).join("\n") + "\n" } }),
  c("astral chars in a long line", stop(), { files: { [LEDGER]: `- [ ] 1. ${"😀".repeat(300)}\n` } }),
  c("star bullet and indent", stop(), { files: { [LEDGER]: "  * [ ] 1. a\n\t- [ ] 2. b\n" } }),
  c("unicode space before the bullet", stop(), { files: { [LEDGER]: "　- [ ] 1. a\n * [ ] 2. b\n\u0085- [ ] 3. c\n" } }),
  c("x1c separator inside an item line", stop(), { files: { [LEDGER]: "- [ ] 1. a\x1cb\n- [ ] 2. c\x1f\n" } }),
  c("line separators u2028", stop(), { files: { [LEDGER]: "- [ ] 1. a - [ ] 2. b\n" } }),
  c("CR-only newlines", stop(), { files: { [LEDGER]: "- [ ] 1. a\r- [ ] 2. b\r" } }),
  c("CRLF newlines", stop(), { files: { [LEDGER]: OPEN.replace(/\n/g, "\r\n") } }),
  c("no final newline", stop(), { files: { [LEDGER]: "- [ ] 1. a" } }),
  c("box without item id", stop(), { files: { [LEDGER]: "- [ ] no id\n- [ ]1. x\n" } }),
  c("box with several spaces", stop(), { files: { [LEDGER]: "-  [ ] 1. a\n- [ ]  2. b\n" } }),
  c("invalid utf8 replaced", stop(), { files: { [LEDGER]: "- [ ] 1. a�\n" } }),
  c("ledger is a directory", stop(), { files: { ".workflow/LEDGER-d.md/x": "" } }),
  c("non-ledger names ignored", stop(), { files: { ".workflow/NOTES.md": OPEN, ".workflow/LEDGER-a-archive.md": OPEN, ".workflow/LEDGER-a.done.md": OPEN } }),
  c("marker binds a done.md name: drops binding", stop(), { files: { ".workflow/LEDGER-a.done.md": OPEN, [MARKER("s1")]: '{"ledger": ".workflow/LEDGER-a.done.md"}' } }),
  c("two ledgers, newest wins", stop(), { files: { ".workflow/LEDGER-a.md": CLOSED, ".workflow/LEDGER-b.md": OPEN }, ago: { ".workflow/LEDGER-a.md": 10, ".workflow/LEDGER-b.md": 100 } }),
  c("payload cwd subdir", stop({ cwd: "sub" }), { files: { [LEDGER]: OPEN, "sub/f": "" } }),
  c("payload cwd not a string", stop({ cwd: 3 }), { files: { [LEDGER]: OPEN } }),
  c("payload cwd empty", stop({ cwd: "" }), { files: { [LEDGER]: OPEN } }),
  c("no session id", {}, { files: { [LEDGER]: OPEN } }),
  c("session id not a string", { session_id: 4 }, { files: { [LEDGER]: OPEN } }),
  // once per session (the sidecar)
  c("second stop is suppressed", stop(), { files: { [LEDGER]: OPEN, [STOP("s1")]: `{"blocked": {"${LEDGER}": 1.5}}` } }),
  c("sidecar holds another ledger", stop(), { files: { [LEDGER]: OPEN, [STOP("s1")]: '{"blocked": {"other": 1.5}}' } }),
  c("sidecar corrupt", stop(), { files: { [LEDGER]: OPEN, [STOP("s1")]: "{oops" } }),
  c("sidecar is a list", stop(), { files: { [LEDGER]: OPEN, [STOP("s1")]: "[]" } }),
  c("sidecar blocked is a list", stop(), { files: { [LEDGER]: OPEN, [STOP("s1")]: '{"blocked": []}' } }),
  c("sidecar keeps other entries, drops other keys", stop(), { files: { [LEDGER]: OPEN, [STOP("s1")]: '{"zz": 1, "blocked": {"o": 2}}' } }),
  c("every-turn mode blocks again", stop(), { env: { LEDGER_GUARD_STOP_MODE: " Every-Turn " }, files: { [LEDGER]: OPEN, [STOP("s1")]: `{"blocked": {"${LEDGER}": 1.5}}` } }),
  c("every-turn mode writes no sidecar", stop(), { env: { LEDGER_GUARD_STOP_MODE: "every-turn" }, files: { [LEDGER]: OPEN } }),
  c("other mode value is once-per-session", stop(), { env: { LEDGER_GUARD_STOP_MODE: "weird" }, files: { [LEDGER]: OPEN } }),
  c("empty mode value", stop(), { env: { LEDGER_GUARD_STOP_MODE: "" }, files: { [LEDGER]: OPEN } }),
  c("bound ledger: second stop is suppressed (sidecar key is the bound path)", stop(), { files: { [LEDGER]: OPEN, [MARKER("s1")]: `{"ledger": "${LEDGER}"}`, [STOP("s1")]: `{"blocked": {"${LEDGER}": 1.5}}` } }),
  c("bound ledger: first stop records the bound path", stop(), { files: { [LEDGER]: OPEN, [MARKER("s1")]: `{"ledger": "${LEDGER}"}` } }),
  c("bound ledger: sidecar names another ledger", stop(), { files: { [LEDGER]: OPEN, [MARKER("s1")]: `{"ledger": "${LEDGER}"}`, [STOP("s1")]: '{"blocked": {"x": 1}}' } }),
  c("bound ledger, every-turn, sidecar present", stop(), { env: { LEDGER_GUARD_STOP_MODE: "every-turn" }, files: { [LEDGER]: OPEN, [MARKER("s1")]: `{"ledger": "${LEDGER}"}`, [STOP("s1")]: `{"blocked": {"${LEDGER}": 1.5}}` } }),
  c("a directory named like a ledger", stop(), { files: { ".workflow/LEDGER-d.md/x": "" } }),
  c("no .git: the search climbs to the root", stop(), { noGit: true }),
  ...["ledgers.md", "LEDGER.md", "LEDGER_topic.md", "LEDGER-x_archive.md", "LEDGER-archive-migration.md"].map((n) => c(`name ${n}`, stop(), { files: { [`.workflow/${n}`]: OPEN } })),
  // plain mode
  c("plain mode", stop(), { env: { FABLE_ORCH_MODE: "plain" }, files: { [LEDGER]: OPEN, [MARKER("s1")]: "{}" } }),
  c("plain mode, mixed case with spaces", stop(), { env: { FABLE_ORCH_MODE: "  PlAiN " }, files: { [LEDGER]: OPEN } }),
  c("other mode", stop(), { env: { FABLE_ORCH_MODE: "full" }, files: { [LEDGER]: OPEN } }),
  // marker / session binding
  c("marker binds a ledger", stop(), { files: { [LEDGER]: OPEN, [MARKER("s1")]: `{"ledger": "${LEDGER}"}` } }),
  c("marker binds a closed ledger", stop(), { files: { [LEDGER]: CLOSED, [MARKER("s1")]: `{"ledger": "${LEDGER}"}` } }),
  c("marker without ledger never blocks", stop(), { files: { [LEDGER]: OPEN, [MARKER("s1")]: "{}" } }),
  c("marker unbound, no ledger found", stop(), { files: { [MARKER("s1")]: "{}" } }),
  c("marker binds a missing ledger", stop(), { files: { [MARKER("s1")]: `{"ledger": ".workflow/LEDGER-gone.md", "k": [1, 2]}` } }),
  c("marker binds a non-live name", stop(), { files: { ".workflow/NOTES.md": OPEN, [MARKER("s1")]: '{"ledger": ".workflow/NOTES.md"}' } }),
  c("marker ledger is a number", stop(), { files: { [LEDGER]: OPEN, [MARKER("s1")]: '{"ledger": 5}' } }),
  c("marker corrupt", stop(), { files: { [LEDGER]: OPEN, [MARKER("s1")]: "{oops" } }),
  c("marker is a list", stop(), { files: { [LEDGER]: OPEN, [MARKER("s1")]: "[1]" } }),
  c("marker of another session", stop(), { files: { [LEDGER]: OPEN, [MARKER("s2")]: `{"ledger": "${LEDGER}"}` } }),
  c("session id with odd characters", stop({ session_id: "a/b ../c" }), { files: { [LEDGER]: OPEN, "../tmp/fable-orch-model-abc.json": "{}" } }),
  c("plugin install, no marker", stop(), { env: { CLAUDE_PLUGIN_ROOT: "/p" }, files: { [LEDGER]: OPEN } }),
  c("plugin install, no marker, no ledger", stop(), { env: { CLAUDE_PLUGIN_ROOT: "/p" } }),
  c("plugin install, no session id", {}, { env: { CLAUDE_PLUGIN_ROOT: "/p" }, files: { [LEDGER]: OPEN } }),
  c("session binding env", stop(), { env: { FABLE_ORCH_SESSION_BINDING: "1" }, files: { [LEDGER]: OPEN } }),
  c("session binding env other value", stop(), { env: { FABLE_ORCH_SESSION_BINDING: "0" }, files: { [LEDGER]: OPEN } }),
  c("plugin install with marker bound", stop(), { env: { CLAUDE_PLUGIN_ROOT: "/p" }, files: { [LEDGER]: OPEN, [MARKER("s1")]: `{"ledger": "${LEDGER}"}` } }),
  // finally block: marker stamps and wake prompts
  c("stamp last_stop on a marker", stop(), { files: { [MARKER("s1")]: '{"started": 5, "x": "y"}' } }),
  c("no marker: none created", stop()),
  c("session_crons mirrored", stop({ session_crons: [{ prompt: " do a " }, { prompt: "do a" }, { prompt: "b" }, { prompt: 5 }, "x", { id: 1 }] }), { files: { [MARKER("s1")]: "{}" } }),
  c("session_crons empty list clears", stop({ session_crons: [] }), { files: { [MARKER("s1")]: '{"wake_prompts": ["old"]}' } }),
  c("session_crons absent keeps the old list", stop(), { files: { [MARKER("s1")]: '{"wake_prompts": ["old"]}' } }),
  c("session_crons not a list keeps the old list", stop({ session_crons: "x" }), { files: { [MARKER("s1")]: '{"wake_prompts": ["old"]}' } }),
  c("session_crons over the cap of 20", stop({ session_crons: Array.from({ length: 25 }, (_, i) => ({ prompt: `p${i}` })) }), { files: { [MARKER("s1")]: "{}" } }),
  c("session_crons non-ascii prompt", stop({ session_crons: [{ prompt: "wäkë 😀 — ü" }] }), { files: { [MARKER("s1")]: "{}" } }),
  c("marker stamped on a block too", stop(), { files: { [LEDGER]: OPEN, [MARKER("s1")]: `{"ledger": "${LEDGER}", "keep": {"b": 1, "a": 2}}` } }),
  c("marker key order and unicode kept", stop(), { files: { [MARKER("s1")]: '{"z": "é😀", "a": 1.50, "n": null, "t": true, "big": 12345678901234567890, "f": 1e400}' } }),
  c("marker corrupt is rewritten as a dict", stop(), { files: { [MARKER("s1")]: "{oops" } }),
  c("stop_hook_active still stamps", stop({ stop_hook_active: 1 }), { files: { [MARKER("s1")]: "{}" } }),
  c("plain mode skips the stamp", stop(), { env: { FABLE_ORCH_MODE: "plain" }, files: { [MARKER("s1")]: "{}" } }),
  c("malformed stdin stamps nothing", "{nope", { files: { [MARKER("s1")]: "{}" } }),
  // metrics env
  c("metrics off", stop(), { env: { FABLE_ORCH_METRICS: "0" }, files: { [LEDGER]: OPEN } }),
  c("metrics dir", stop(), { env: { FABLE_ORCH_METRICS_DIR: "m/dir" }, files: { [LEDGER]: OPEN } }),
  c("metrics dir with tilde", stop(), { env: { FABLE_ORCH_METRICS_DIR: "~/mm" }, files: { [LEDGER]: OPEN } }),
  c("metrics harness", stop(), { env: { FABLE_ORCH_HARNESS: "pi" }, files: { [LEDGER]: OPEN } }),
  c("metrics suppressed line", stop(), { env: { FABLE_ORCH_HARNESS: "pi" }, files: { [LEDGER]: OPEN, [STOP("s1")]: `{"blocked": {"${LEDGER}": 1}}` } }),
  c("metrics unbound line", stop(), { files: { [LEDGER]: OPEN, [MARKER("s1")]: "{}" } }),
  c("metrics no-marker line", stop(), { env: { CLAUDE_PLUGIN_ROOT: "/p" }, files: { [LEDGER]: OPEN } }),
  c("metrics appends to an existing file", stop(), { files: { [LEDGER]: OPEN, "../home/.claude/fable-orch/metrics.jsonl": '{"old":1}\n' } }),
  c("metrics dir is a file", stop(), { env: { FABLE_ORCH_METRICS_DIR: "m" }, files: { m: "x", [LEDGER]: OPEN } }),
  c("metrics dir dotdot through a missing folder", stop(), { env: { FABLE_ORCH_METRICS_DIR: "a/b/../c" }, files: { [LEDGER]: OPEN } }),
  c("metrics dir dotdot through an existing folder", stop(), { files: { "a/b/keep": "x", [LEDGER]: OPEN }, env: { FABLE_ORCH_METRICS_DIR: "a/b/../c" } }),
  c("metrics session truncated", stop({ session_id: "abcdefghijkl" }), { files: { [LEDGER]: OPEN } }),
  // started text with U+001C-U+001F in the marker (the stop gate does not read it: pinned as unchanged decisions)
  ...["\u001c7", "7\u001f", "\u001f4102444800\u001f", "\u00a07"].map((st) =>
    c(`marker started ${JSON.stringify(st)}`, stop(), { files: { [LEDGER]: OPEN, [MARKER("s1")]: `{"ledger": "${LEDGER}", "started": ${JSON.stringify(st)}}` } }),
  ),
  // NUL in the payload cwd: os.path.realpath raises ValueError, the hook fails open
  c("cwd NUL, legacy discovery, open ledger in the parent", stop({ cwd: "sub\u0000x" }), { files: { [LEDGER]: OPEN, "sub/f": "" } }),
  c("cwd NUL deeper", stop({ cwd: "sub/a\u0000x/b" }), { files: { [LEDGER]: OPEN, "sub/f": "" } }),
  c("cwd NUL, no ledger in reach", stop({ cwd: "sub\u0000x" }), { files: { "sub/f": "" } }),
  c("cwd NUL, unbound marker", stop({ cwd: "sub\u0000x" }), { files: { [LEDGER]: OPEN, "sub/f": "", [MARKER("s1")]: "{}" } }),
  c("cwd NUL, plugin install without marker", stop({ cwd: "sub\u0000x" }), { env: { CLAUDE_PLUGIN_ROOT: "/p" }, files: { [LEDGER]: OPEN, "sub/f": "" } }),
  // `..` in a path: the kernel resolves the part before it first
  c("marker ledger dotdot through an existing dir", stop(), { files: { [LEDGER]: OPEN, "sub/f": "", [MARKER("s1")]: `{"ledger": "sub/../${LEDGER}"}` } }),
  c("marker ledger dotdot through a missing dir", stop(), { files: { [LEDGER]: OPEN, [MARKER("s1")]: `{"ledger": "missing/../${LEDGER}", "o": 1}` } }),
  c("marker ledger dotdot through a link", stop(), { files: { "sub/.workflow/LEDGER-x.md": OPEN, "sub/deep/f": "", [MARKER("s1")]: '{"ledger": "lnk/../.workflow/LEDGER-x.md"}' }, links: { lnk: "sub/deep" } }),
  c("payload cwd dotdot through a link", stop({ cwd: "lnk/.." }), { files: { "sub/.workflow/LEDGER-x.md": OPEN, "sub/deep/f": "" }, links: { lnk: "sub/deep" } }),
  c("payload cwd dotdot through a missing dir", stop({ cwd: "missing/.." }), { files: { [LEDGER]: OPEN } }),
  c("payload cwd through a link", stop({ cwd: "lnk" }), { files: { "sub/.workflow/LEDGER-x.md": OPEN }, links: { lnk: "sub" } }),
  // a link whose target the kernel refuses (`..` after a missing part, a trailing `/` or `/.` on a file, more than 40 links): not a file, the same as in Python
  ...[["missing dotdot", "missing/../LEDGER-real.md"], ["trailing slash", "LEDGER-real.md/"], ["trailing dot", "LEDGER-real.md/."], ["dotdot after a file", "LEDGER-real.md/../LEDGER-real.md"]].flatMap(([n, t]) => [
    c(`bound ledger is a link: ${n}`, stop(), { files: { ".workflow/LEDGER-real.md": OPEN, [MARKER("s1")]: `{"ledger": "${LEDGER}"}` }, links: { [LEDGER]: t } }),
    c(`legacy ledger is a link: ${n}`, stop(), { files: { ".workflow/real.txt": OPEN }, links: { [LEDGER]: t.replace("LEDGER-real.md", "real.txt") } }),
  ]),
  c("bound ledger: chain of 45 links", stop(), { files: { ".workflow/LEDGER-real.md": OPEN, [MARKER("s1")]: '{"ledger": ".workflow/LEDGER-c0.md"}' }, links: LINK_CHAIN }),
  c("bound ledger: chain of 20 links (control)", stop(), { files: { ".workflow/LEDGER-real.md": OPEN, [MARKER("s1")]: '{"ledger": ".workflow/LEDGER-c25.md"}' }, links: LINK_CHAIN }),
  c("marker is a link: missing dotdot", stop(), { files: { [LEDGER]: OPEN, "../tmp/real-marker.json": `{"ledger": "${LEDGER}"}` }, links: { [MARKER("s1")]: "missing/../real-marker.json" } }),
  // CPython 3.13 realpath keeps resolving the parts after a link loop (3.12 stopped at the loop): `loop/../lnk` is `<root>/a/b`, where the ledger one level up is found
  c("payload cwd: loop, dotdot, link (legacy discovery)", { cwd: "loop/../lnk" }, { files: LOOP_FILES, links: LOOP_LINKS }),
  c("payload cwd: link without a loop (control)", { cwd: "lnk" }, { files: LOOP_FILES, links: LOOP_LINKS }),
  // expanduser without HOME asks the passwd entry (metrics off: the passwd home is the real one)
  c("HOME unset", stop(), { unsetHome: true, env: { FABLE_ORCH_METRICS: "0" }, files: { [LEDGER]: OPEN } }),
  c("HOME unset, no git, discovery climbs", stop(), { unsetHome: true, noGit: true, env: { FABLE_ORCH_METRICS: "0" }, files: { [LEDGER]: OPEN } }),
  // stale / old ledgers (the stop guard has no staleness rule: pinned)
  c("old open ledger still blocks", stop(), { files: { [LEDGER]: OPEN }, ago: { [LEDGER]: 1_000_000 } }),
];

describe("ledger_guard_stop.py parity", () => {
  for (const k of CASES) {
    test(k.name, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      for (const r of await runGuardCase(py, SCRIPT, main, MODULE, k)) assert.equal(r.equal, true, `${r.flags.join(" ")}: ${r.detail}`);
    });
  }
});
