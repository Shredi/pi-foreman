// A stray code fence or other wrapper around the judge's JSON answer is tolerated; a second verdict is not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseJudgeVerdict, parseProtectedVerdict } from "../classifier.ts";

const CLEAR = JSON.stringify({ verdict: "clear", reason: "because" });
const OWNER = JSON.stringify({ verdict: "owner", reason: "because", class: "outbound" });
const READ = JSON.stringify({ verdict: "read", paths: ["a.txt"], reason: "because" });
const PROT = JSON.stringify({ verdict: "allow", effect: "read", confidence: "high", entry: null, reason: "because" });

const wraps: [string, (j: string) => string][] = [
  ["trailing fence only", (j) => `${j}\n\`\`\``],
  ["leading fence only", (j) => `\`\`\`\n${j}`],
  ["both fences", (j) => `\`\`\`\n${j}\n\`\`\``],
  ["json tag, leading only", (j) => `\`\`\`json\n${j}`],
  ["json tag, both", (j) => `\`\`\`json\n${j}\n\`\`\``],
  ["CRLF, both", (j) => `\`\`\`json\r\n${j}\r\n\`\`\`\r\n`],
  ["CRLF, trailing only", (j) => `  ${j}\r\n\`\`\`  \r\n`],
  ["CRLF, leading only", (j) => `\r\n\`\`\`JSON\r\n${j}\r\n`],
];

for (const [name, wrap] of wraps) {
  test(`fence: ${name}: clear, owner and read verdicts parse`, () => {
    assert.deepEqual(parseJudgeVerdict(wrap(CLEAR)), { verdict: "clear", reason: "because" });
    const owner = parseJudgeVerdict(wrap(OWNER));
    assert.ok(!("error" in owner) && owner.verdict === "owner" && owner.class === "outbound");
    assert.deepEqual(parseJudgeVerdict(wrap(READ), "read"), { verdict: "read", paths: ["a.txt"], reason: "because" });
  });
}

test("fence: protected verdict parses with a stray fence", () => {
  for (const [, wrap] of wraps) {
    const r = parseProtectedVerdict(wrap(PROT), []);
    assert.ok(!("error" in r) && r.verdict === "allow", wrap(PROT));
  }
});

// The trailing-verdict path still tolerates prose before the answer.
test("fence: prose before a trailing verdict object is read, with or without a closing fence", () => {
  for (const ok of [`Here you go: ${CLEAR}`, `Here you go:\n${CLEAR}\n\`\`\``]) {
    const j = parseJudgeVerdict(ok);
    assert.ok(!("error" in j), ok);
    assert.ok(!("error" in parseProtectedVerdict(ok.replace(CLEAR, PROT), [])), ok);
  }
});

test("fence: two verdicts and malformed fields stay invalid", () => {
  const bad = [
    `${CLEAR}\n\`\`\`\n${CLEAR}`,
    `\`\`\`\n${CLEAR}\n\`\`\`\n${CLEAR}`,
    `${CLEAR}\n${CLEAR}`,
    `\`\`\`json\n${CLEAR.replace("}", ',"extra":1}')}\n\`\`\``,
    `\`\`\`\n${CLEAR.replace("clear", "maybe")}`,
  ];
  for (const b of bad) {
    assert.ok("error" in parseJudgeVerdict(b), b);
    assert.ok("error" in parseProtectedVerdict(b, []), b);
  }
});

for (const [name, wrap] of [
  ["tag", (j: string) => `<invoke>${j}</invoke>`],
  ["named tag", (j: string) => `<invoke name="answer">${j}</invoke>`],
  ["fence followed by a tag", (j: string) => `<invoke>\n\`\`\`json\n${j}\n\`\`\`\n</invoke>`],
  ["trailing prose", (j: string) => `${j}\nthanks`],
  ["fence then prose", (j: string) => `\`\`\`\n${j}\n\`\`\`\nthanks`],
  ["closing fence then prose", (j: string) => `${j}\n\`\`\`\nthanks`],
] as const) {
  test(`wrapper: ${name} preserves the judge and protected verdict`, () => {
    assert.deepEqual(parseJudgeVerdict(wrap(CLEAR)), { verdict: "clear", reason: "because" });
    assert.deepEqual(parseJudgeVerdict(wrap(OWNER)), { verdict: "owner", class: "outbound", reason: "because" });
    assert.deepEqual(parseJudgeVerdict(wrap(READ), "read"), { verdict: "read", paths: ["a.txt"], reason: "because" });
    const p = parseProtectedVerdict(wrap(PROT), []);
    assert.ok(!("error" in p) && p.verdict === "allow", JSON.stringify(p));
  });
}

test("wrapped judge and protected verdicts reject broken outer objects and stray outside braces", () => {
  for (const [parse, good] of [[parseJudgeVerdict, CLEAR], [(s: string) => parseProtectedVerdict(s, []), PROT]] as const) {
    for (const text of [`<invoke>{"verdict":"refuse","reason":${good}</invoke>`, `} ${good} { trailing`, `<invoke>}${good}</invoke>`, `<invoke>${good}{</invoke>`]) {
      assert.deepEqual(parse(text), { error: "invalid_verdict", detail: "reply is not JSON" }, text);
    }
  }
});

test("trailing verdict: a partial outer JSON object stops the read; a lone prose brace does not", () => {
  assert.deepEqual(parseJudgeVerdict('{"verdict":"refuse","reason":{"verdict":"clear"}'), { error: "invalid_verdict", detail: "reply holds a partial object" });
  assert.deepEqual(parseJudgeVerdict(`Prose with a lone { brace before ${CLEAR}`), { verdict: "clear", reason: "because" });
  assert.deepEqual(parseJudgeVerdict(`Earlier JSON {"note":"a{"}\n${CLEAR}`), { verdict: "clear", reason: "because" });
  assert.deepEqual(parseJudgeVerdict(`{"note":"a{"}\n{"verdict":"refuse","reason":"}","detail":${CLEAR}`), { error: "invalid_verdict", detail: "reply holds a partial object" });
  assert.deepEqual(parseProtectedVerdict(`{"verdict":"deny","reason":${PROT}`, []), { error: "invalid_verdict", detail: "reply holds a partial object" });
});
