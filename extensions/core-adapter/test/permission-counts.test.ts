import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { mkTestTmp } from "./_tmpbase.ts";

const SCRIPT = path.resolve(import.meta.dirname, "../../../skills/reviewing-permissions/scripts/permission-counts.mjs");
const DAY = 86_400_000;
const NOW = Date.now() - 10_000;
const iso = (ms: number) => new Date(ms).toISOString();
const sample = (ms: number, fields: Record<string, unknown> = {}) => ({
  ts: iso(NOW + ms), id: (10000 + ms).toString(16).padStart(12, "0"), session: "fixture-one", tool: "bash", kind: "owner", role: "foreman", shape: "git branch topic", layer: "dialog", rule: "danger-git", verdict: "deny", ...fields,
});
const question = (ms: number, fields: Record<string, unknown> = {}) => sample(ms, { layer: "classifier", rule: "judge:owner:data-loss", verdict: "ask", ...fields });

function fixture(t: TestContext, override?: string) {
  const tmp = mkTestTmp("pf-permission-counts-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home space");
  const root = path.join(home, override === undefined ? ".pi/agent" : "agent space");
  const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: override ?? "" };
  const dir = path.join(root, "pi-foreman", "state", "gate");
  const write = (current: unknown[], rotated?: unknown[]) => {
    fs.mkdirSync(dir, { recursive: true });
    const lines = (rows: unknown[]) => rows.map((r) => typeof r === "string" ? r : JSON.stringify(r)).join("\r\n");
    fs.writeFileSync(path.join(dir, "log.jsonl"), lines(current));
    if (rotated) fs.writeFileSync(path.join(dir, "log.1.jsonl"), lines(rotated));
  };
  const output = (...args: string[]) => execFileSync(process.execPath, [SCRIPT, ...args], { env, encoding: "utf8" });
  return { dir, env, root, write, output, json: (...args: string[]) => JSON.parse(output("--json", ...args)) };
}

const statuses = (o: { answered: number; neverShown: number; unknown: number }) => [o.answered, o.neverShown, o.unknown];

test("questions join by session, tool and exact shape across rotation and the days cutoff", (t) => {
  const f = fixture(t, "~/agent space");
  const prior = iso(NOW - DAY - 1000);
  const expected = sample(10).id;
  f.write([
    sample(10, { ts: iso(NOW - DAY + 120_000), answer: "comment" }),
    question(20, { tool: "powershell" }), question(30, { session: "fixture-two" }), question(40, { shape: "git branch different" }),
    sample(50, { answer: "allow-once", verdict: "allow" }),
    sample(60, { layer: "default", verdict: "allow" }),
    sample(70, { layer: "protected", verdict: "allow" }),
    sample(80, { layer: "child-ask", verdict: "allow" }), sample(81, { layer: "child-ask", verdict: "deny" }),
    sample(90, { rule: "user-stop" }), sample(100, { layer: "floor", rule: "gate-error" }),
  ], [question(0, { ts: prior }), "{broken"]);
  const r = f.json("--days", "1");
  assert.deepEqual(r.coverage, { first: prior, last: iso(NOW + 100) });
  assert.equal(r.invalidJson, 1);
  assert.deepEqual([r.allowedCalls, r.notJoined, r.userStop, r.gateError], [2, 1, 1, 1]);
  const group = r.groups.find((g: { layer: string }) => g.layer === "dialog");
  assert.deepEqual([group.count, group.sessions, ...statuses(group)], [2, 1, 2, 0, 0]);
  assert.deepEqual(group.wait, { averageMs: 121_000, unknown: 1 });
  assert.ok(group.ids.includes(expected));
  assert.equal(r.groups.filter((g: { layer: string }) => g.layer === "classifier").reduce((n: number, g: { count: number }) => n + g.count, 0), 3, "only the uniquely paired question is merged into its dialog");
  assert.ok(r.groups.every((g: { layer: string; rule: string }) => !["default", "child-ask", "protected"].includes(g.layer) && !["user-stop", "gate-error"].includes(g.rule)));
  assert.match(f.output(), /Crossings without a question are not known/);
});

test("a second open question is ambiguous, including after the first ambiguous reply; a new unique pair still joins", (t) => {
  const f = fixture(t);
  f.write([question(0), question(10), sample(20), sample(30), question(40), sample(90)]);
  const r = f.json();
  assert.equal(r.notJoined, 2);
  const dialog = r.groups.find((g: { layer: string }) => g.layer === "dialog");
  assert.deepEqual(dialog.wait, { averageMs: 50, unknown: 2 });
});

const answers = new Map([
  ["allow-once", [1, 0, 0]], ["parent-allow", [1, 0, 0]], ["comment", [1, 0, 0]], ["stop", [1, 0, 0]],
  ["no-ui", [0, 1, 0]], ["no-parent", [0, 1, 0]],
  ...["parent-gone", "parent-timeout", "parent-aborted", "parent-deny", "dismissed", "cancelled", "away", "aborted", "unknown-word"].map((a): [string, number[]] => [a, [0, 0, 1]]),
]);

test("each recorded answer goes in its column; older allows use their exact reason and older denials do not", (t) => {
  const f = fixture(t);
  const cases: [Record<string, unknown>, number[]][] = Array.from(answers, ([answer, expected]) => [{ answer }, expected]);
  cases.push([{ verdict: "allow", reason: "allow-once" }, [1, 0, 0]], [{ verdict: "allow", reason: "parent-allow" }, [1, 0, 0]],
    [{ verdict: "allow", reason: "allow-once extra" }, [0, 0, 1]], [{ reason: "comment" }, [0, 0, 1]], [{ verdict: "allow", answer: "unknown-word", reason: "allow-once" }, [0, 0, 1]]);
  f.write(cases.map(([fields], i) => sample(i, { ...fields, shape: `fixture-program-${i}` })));
  const r = f.json();
  for (const [i, [, expected]] of cases.entries()) {
    const g = r.groups.find((g: { ids: string[] }) => g.ids.includes(sample(i).id));
    assert.deepEqual(statuses(g), expected, JSON.stringify(cases[i][0]));
    assert.equal(g.wait.unknown, 1);
  }
  assert.equal(r.parentDeny, 1);
});

test("limit questions are counted by the fixed rules, not by preceding refusals", (t) => {
  const f = fixture(t);
  f.write([
    sample(0, { layer: "classifier", rule: "judge:model" }),
    sample(1, { rule: "judge-limit-row", answer: "allow-once", verdict: "allow" }),
    sample(2, { rule: "judge-limit-row", answer: "no-ui" }),
    sample(3, { rule: "judge-limit-total", answer: "parent-deny" }),
    sample(4, { rule: "judge-limit-total", layer: "floor" }),
  ]);
  const r = f.json();
  assert.deepEqual(r.limits.map((l: { rule: string; count: number; answered: number; neverShown: number; unknown: number }) => [l.rule, l.count, ...statuses(l)]), [
    ["judge-limit-row", 2, 1, 1, 0], ["judge-limit-total", 1, 0, 0, 1],
  ]);
  assert.match(f.output(), /\| judge-limit-row \| 2 \| 1 \| 1 \| 0 \|/);
});

test("missing and empty logs are distinct and never written; only --days and --json are accepted", (t) => {
  const f = fixture(t);
  const missing = f.json();
  assert.equal(missing.files, 0);
  assert.equal(fs.existsSync(f.dir), false);
  f.write([]);
  const empty = f.json();
  assert.equal(empty.files, 1);
  assert.deepEqual(empty.coverage, { first: null, last: null });
  assert.equal(empty.invalidJson, 0);
  assert.deepEqual(fs.readdirSync(f.dir), ["log.jsonl"]);
  assert.equal(fs.readFileSync(path.join(f.dir, "log.jsonl"), "utf8"), "");
  for (const args of [["--other"], ["--days"], ["--days", "0"], ["--days", "not-a-day"]]) {
    const p = spawnSync(process.execPath, [SCRIPT, ...args], { env: f.env, encoding: "utf8" });
    assert.equal(p.status, 2, p.stderr);
    assert.match(p.stderr, /Usage:/);
    assert.doesNotMatch(p.stderr, /not-a-day/);
  }
});

test("text and JSON never echo free row text in any field or shape position", (t) => {
  const f = fixture(t);
  const secrets = ["lab-box", "192.0.2.34", "https://fixture.invalid/private", "someone@fixture.invalid", "TOKEN_FIXTURE_3xYz9", "deadbeefabcd\n"];
  const fields = ["id", "ts", "session", "kind", "role", "tool", "layer", "verdict", "rule", "reason", "shape", "cwdHash", "fragment", "input", "raw", "stopReason", "model", "sentence", "follows", "reasoning", "reads", "cached", "latencyMs", "promptChars", "timeoutMs", "readBytes", "rounds", "answer", "unexpected"];
  const rows = [];
  for (const secret of secrets) {
    // A separate shape keeps each planted field in its own group, so the
    // cap on example row ids cannot conceal an unsanitized id in this test.
    for (const field of fields) rows.push(sample(rows.length, { shape: `fixture-program-${rows.length}`, [field]: secret }));
    for (const template of ["$", "$ git branch", "git $", "git branch $", "gh $", "gh api $", "gh pr $", "gh pr view $", "foreman $", "foreman rounds $", "foreman session $", "foreman session list $"]) {
      rows.push(sample(rows.length, { shape: template.replaceAll("$", () => secret) }));
    }
  }
  f.write(rows);
  const before = fs.readFileSync(path.join(f.dir, "log.jsonl"), "utf8");
  for (const args of [[], ["--json"]]) {
    const out = f.output(...args);
    for (const secret of secrets) assert.ok(!out.includes(secret.trim()), secret);
    assert.match(out, /gh api/);
    assert.match(out, /gh pr view/);
    assert.match(out, /git branch/);
    assert.match(out, /foreman session list/);
    assert.match(out, /other \d+/);
    assert.doesNotMatch(out, /fixture-one/);
  }
  assert.equal(fs.readFileSync(path.join(f.dir, "log.jsonl"), "utf8"), before);
});

test("protected rule ids are shown as fixed family labels, not copied from the row", (t) => {
  const f = fixture(t);
  f.write([
    sample(1, { layer: "protected", rule: "protected:P9876,P9865" }),
    sample(2, { layer: "protected", rule: "protected:P9876;classifier.deny:D9854" }),
    sample(3, { rule: "P9876" }),
  ]);
  assert.deepEqual(f.json().groups.map((g: { rule: string }) => g.rule), ["protected", "protected;classifier.deny", "protected"]);
  for (const opts of [[], ["--json"]]) assert.doesNotMatch(f.output(...opts), /P9876|P9865|D9854/);
});

test("shape labels skip repeated simple cd and set prefixes, and recognize generic programs", (t) => {
  const f = fixture(t);
  const programs = "sh env wc sleep kill ps tar make diff sort awk xargs tee touch ln test for export tsc npx".split(" ");
  const cases = [
    ["cd dir && set -e -u; cd <v> ; gh pr view", "gh pr view"],
    ["set -o pipefail && cd dir; git status", "git status"],
    ["cd", "cd"], ["cd dir", "cd"],
    ["cd two words && git diff", "other"], ["set words ; git diff", "other"], ["cd dir &&", "other"],
    ...programs.map((program) => [`cd dir && set -e; ${program} argument`, program]),
  ];
  f.write(cases.map(([shape], i) => sample(i, { shape, rule: `fixture-${i}` })));
  const labels = f.json().groups.map((g: { label: string }) => g.label.replace(/^other \d+$/, "other"));
  assert.deepEqual(labels, cases.map(([, label]) => label));
});

const textRows = (out: string) => out.split("\n").map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()))
  .filter((cells) => cells.length === 11 && /^\d+$/.test(cells[4]));

const child = (ms: number, fields: Record<string, unknown> = {}) => sample(ms, { kind: "child", role: "builder", ...fields });
const writeAsk = (ms: number, fields: Record<string, unknown> = {}) => child(ms, { layer: "classifier", verdict: "ask", rule: "judge:owner:outside-write", ...fields });
const writeDeny = (ms: number, fields: Record<string, unknown> = {}) => child(ms, { layer: "rule", rule: "danger-write-outside", ...fields });
const gateError = (ms: number, fields: Record<string, unknown> = {}) => sample(ms, { layer: "floor", rule: "gate-error", ...fields });

// Compare all counted calls and answer columns, even when text folds the groups.
function bothFormats(f: ReturnType<typeof fixture>, ...args: string[]) {
  const r = f.json(...args);
  const text = f.output(...args);
  const rows = textRows(text);
  const columns = ["count", "answered", "neverShown", "unknown"];
  const totals = columns.map((key) => r.groups.reduce((sum: number, g: Record<string, number>) => sum + g[key], 0));
  assert.deepEqual([4, 6, 7, 8].map((i) => rows.reduce((sum, row) => sum + Number(row[i]), 0)), totals);
  assert.ok(text.includes(`not joined: ${r.notJoined}\n`));
  assert.ok(text.includes(`gate-error: ${r.gateError}\n`));
  return { r, rows, totals };
}

test("a child outside-write judge ask and final refusal count once and leave the next question joinable", (t) => {
  const f = fixture(t);
  f.write([writeAsk(0), writeDeny(10), writeAsk(20), child(2020, { answer: "comment" })]);
  const { r, rows, totals } = bothFormats(f);
  assert.deepEqual(totals, [2, 1, 0, 0]);
  assert.equal(r.notJoined, 0);
  assert.deepEqual(r.groups.map((g: { rule: string; ids: string[] }) => [g.rule, g.ids]), [
    ["danger-write-outside", [writeDeny(10).id]], ["danger-git", [child(2020).id, writeAsk(20).id]],
  ]);
  assert.equal(rows.find(([layer]) => layer === "dialog")?.[9], "2 s mean");
});

test("a child judge denial and final rule refusal count once for each judge cause", (t) => {
  const f = fixture(t);
  const causes = ["model", "no_model", "timeout", "provider_error", "invalid_verdict"];
  f.write(causes.flatMap((cause, i) => [child(2 * i, { layer: "classifier", rule: `judge:${cause}` }), writeDeny(2 * i + 1)]));
  const { r, rows, totals } = bothFormats(f);
  assert.deepEqual(totals, [5, 0, 0, 0]);
  assert.deepEqual(r.groups.map((g: { rule: string; count: number }) => [g.rule, g.count]), [["danger-write-outside", 5]]);
  assert.deepEqual(rows.map((row) => row.slice(0, 3)), [["rule", "danger-write-outside", "child"]]);
});

test("a final refusal absorbs only the preceding matching judge row of its key, not another open question", (t) => {
  const f = fixture(t);
  f.write([
    writeAsk(0), writeAsk(500),
    writeDeny(1000, { tool: "powershell" }), writeDeny(1100, { session: "other" }), writeDeny(1200, { shape: "git branch other" }),
    writeDeny(1300), child(2000, { answer: "comment" }),
    writeAsk(3000), child(3100, { layer: "default", verdict: "allow" }), writeDeny(3200), child(4000, { answer: "comment" }),
    writeAsk(5000, { kind: "owner" }), writeDeny(5100, { kind: "owner" }), sample(6000, { answer: "comment" }),
  ]);
  const { r, rows, totals } = bothFormats(f);
  assert.deepEqual(totals, [9, 3, 0, 0]);
  assert.equal(r.notJoined, 0);
  const dialog = r.groups.find((g: { layer: string; kind: string }) => g.layer === "dialog" && g.kind === "child");
  assert.deepEqual(dialog.wait, { averageMs: 1500, unknown: 0 });
  assert.ok(dialog.ids.includes(writeAsk(0).id));
  assert.ok(!dialog.ids.includes(writeAsk(500).id));
  assert.equal(rows.find(([layer, , kind]) => layer === "dialog" && kind === "child")?.[9], "1.5 s mean");
});

test("gate-error closes a lone question as unknown and leaves the next question joinable", (t) => {
  const f = fixture(t);
  f.write([gateError(0), question(10), gateError(20), question(30), sample(1030, { answer: "comment" })]);
  const { r, rows, totals } = bothFormats(f);
  assert.deepEqual(totals, [2, 1, 0, 1]);
  assert.equal(r.gateError, 2);
  assert.equal(r.notJoined, 0);
  const unanswered = r.groups.find((g: { layer: string }) => g.layer === "classifier");
  assert.deepEqual(unanswered.ids, [question(10).id]);
  assert.deepEqual(unanswered.wait, { averageMs: null, unknown: 1 });
  assert.equal(rows.find(([layer]) => layer === "dialog")?.[9], "1 s mean");
});

test("gate-error consumes one ambiguous reply without guessing and does not poison the next unique pair", (t) => {
  const f = fixture(t);
  f.write([question(0), question(10), gateError(20), sample(30, { answer: "comment" }), question(40), sample(2040, { answer: "comment" })]);
  const { r, rows, totals } = bothFormats(f);
  assert.deepEqual(totals, [4, 2, 0, 2]);
  assert.equal(r.gateError, 1);
  assert.equal(r.notJoined, 1);
  assert.deepEqual(r.groups.find((g: { layer: string }) => g.layer === "dialog").wait, { averageMs: 2000, unknown: 1 });
  assert.equal(rows.find(([layer]) => layer === "dialog")?.[9], "2 s mean; unknown (1)");
});

test("the final row sets the period for a pair, including across log rotation", (t) => {
  const f = fixture(t);
  const before = iso(NOW - DAY - 120_000);
  const inside = iso(NOW - DAY + 120_000);
  const deny = (ms: number, ts: string, session: string) => child(ms, { ts, session, layer: "classifier", rule: "judge:model" });
  f.write([
    writeDeny(15, { ts: inside }), writeDeny(20, { ts: inside, session: "second" }),
    deny(25, before, "third"), writeDeny(30, { ts: inside, session: "third" }),
    writeAsk(40, { ts: inside }), writeDeny(50, { ts: before }), // clock moved backwards
    question(60, { ts: before }), gateError(70, { ts: inside }),
  ], [writeAsk(0, { ts: before }), deny(10, inside, "second")]);
  const { r, rows, totals } = bothFormats(f, "--days", "1");
  assert.equal(r.files, 2);
  assert.deepEqual(totals, [4, 0, 0, 1]);
  assert.equal(r.gateError, 1);
  assert.deepEqual(r.groups.find((g: { rule: string }) => g.rule === "danger-write-outside").ids, [15, 20, 30].map((ms) => writeDeny(ms).id));
  assert.deepEqual(r.groups.find((g: { layer: string }) => g.layer === "classifier").ids, [question(60).id]);
  assert.equal(rows.find(([layer]) => layer === "rule")?.[4], "3");
});

test("text folds only singleton groups, unions sessions, and preserves counts and weighted waits", (t) => {
  const f = fixture(t);
  const dialog = "danger-git";
  f.write([
    question(0, { shape: "git branch" }),
    sample(2000, { shape: "git branch", answer: "comment" }),
    question(2200, { shape: "git status", session: "two" }),
    sample(122_200, { shape: "git status", session: "two", answer: "no-ui" }),
    sample(122_201, { shape: "git log" }),
    sample(122_202, { shape: "gh api", role: "other role", answer: "stop" }),
    sample(122_203, { shape: "gh api", role: "other role", answer: "comment" }),
    sample(122_204, { shape: "git diff", rule: "danger-unparsed" }),
    sample(122_205, { shape: "git ls-files", kind: "child" }),
    sample(122_206, { shape: "git merge", layer: "rule" }),
    question(130_000, { shape: "git show" }),
    sample(132_000, { shape: "git show", answer: "stop" }),
    question(140_000, { shape: "git config" }),
    sample(7_340_000, { shape: "git config", rule: "danger-git-config", answer: "stop" }),
    question(7_340_001, { shape: "gh workflow run" }),
    sample(7_460_001, { shape: "gh workflow run", rule: "danger-unparsed", answer: "stop" }),
  ].map((row) => ({ ...row, ts: iso(NOW - 8_000_000 + (Date.parse(row.ts) - NOW)) })));
  const r = f.json();
  const rows = textRows(f.output());
  assert.equal(r.groups.length, 10);
  assert.equal(rows.length, 6);
  const folded = rows.find(([layer, rule, kind, label]) => layer === "dialog" && rule === dialog && kind === "owner" && label === "single calls");
  assert.ok(folded);
  assert.deepEqual(folded.slice(4, 10), ["4", "2", "2", "1", "1", "41.333 s mean; unknown (1)"]);
  assert.equal(new Set(folded[10].split(", ")).size, 3);
  const long = rows.find((r) => r[1] === "danger-git-config");
  assert.equal(long?.[3], "git config", "a singleton without peers still shows its shape");
  assert.equal(long?.[9], "2 h mean");
  assert.equal(rows.find((r) => r[1] === "danger-unparsed")?.[9], "2 min mean; unknown (1)");
  assert.deepEqual(r.groups.find((g: { rule: string }) => g.rule === "danger-git-config").wait, { averageMs: 7_200_000, unknown: 0 });
  const totals = [4, 6, 7, 8].map((i) => rows.reduce((sum, row) => sum + Number(row[i]), 0));
  assert.deepEqual(totals, ["count", "answered", "neverShown", "unknown"].map((key) => r.groups.reduce((sum: number, g: Record<string, number>) => sum + g[key], 0)));
});

test("only dialogs with a preceding judge question can take a waiting question", (t) => {
  const f = fixture(t);
  const rules = ["judge-limit-row", "judge-limit-total", "floor-policy-file", "floor-config-keys", "self-modification", "install-root-write", "P1"];
  f.write(rules.flatMap((rule, i) => {
    const shape = `git branch ${i}`;
    const start = 10 * i;
    const refusal = rule.startsWith("judge-limit-") ? [sample(start + 1, { shape, layer: "classifier", rule: "judge:model" })] : [];
    return [question(start, { shape }), ...refusal, sample(start + 2, { shape, rule, answer: "stop" }), sample(start + 7, { shape, answer: "comment" })];
  }));
  const r = f.json();
  assert.equal(r.notJoined, rules.length);
  const joined = r.groups.find((g: { rule: string }) => g.rule === "danger-git");
  assert.deepEqual(joined.wait, { averageMs: 7, unknown: 0 });
  assert.equal(joined.count, rules.length);
  for (const g of r.groups.filter((g: { layer: string; rule: string }) => g.layer === "dialog" && g.rule !== "danger-git")) {
    assert.deepEqual(g.wait, { averageMs: null, unknown: 1 });
  }
});

test("prefix stripping and folded rows never print hostile fields or shape words", (t) => {
  const f = fixture(t);
  const secrets = ["fixture-host", "192.0.2.34", "https://fixture.invalid/private", "someone@fixture.invalid", "TOKEN_FIXTURE_3xYz9", "deadbeefabcd\n"];
  const fields = ["id", "ts", "session", "kind", "role", "tool", "layer", "verdict", "rule", "reason", "shape", "cwdHash", "fragment", "input", "raw", "stopReason", "model", "sentence", "follows", "reasoning", "reads", "cached", "latencyMs", "promptChars", "timeoutMs", "readBytes", "rounds", "answer", "unexpected"];
  const rows = [];
  for (const secret of secrets) {
    for (const field of fields) rows.push(sample(rows.length, { shape: `cd x && set -e; fixture-program-${rows.length}`, [field]: secret }));
    for (const prefix of ["", "cd x && ", "set -e; ", `cd ${secret} && `, `set -${secret}; `]) {
      for (const shape of [secret, `${secret} git branch`, `git ${secret}`, `git branch ${secret}`, `gh ${secret}`, `gh api ${secret}`, `gh pr ${secret}`, `gh pr view ${secret}`, `foreman ${secret}`, `foreman rounds ${secret}`, `foreman session ${secret}`, `foreman session list ${secret}`]) {
        rows.push(sample(rows.length, { shape: prefix + shape }));
      }
    }
    rows.push(sample(rows.length, { rule: `P1${secret}` }), sample(rows.length + 1, { layer: "protected", rule: `protected:P1;classifier.deny:${secret}` }));
  }
  f.write(rows);
  const text = f.output();
  assert.ok(textRows(text).some((r) => r[3] === "single calls" && Number(r[4]) > 1));
  for (const out of [text, f.output("--json")]) {
    for (const secret of secrets) assert.ok(!out.includes(secret.trim()), secret);
    assert.match(out, /gh pr view/);
    assert.match(out, /foreman session list/);
    assert.doesNotMatch(out, /fixture-one|fixture-program/);
  }
});
