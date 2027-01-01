import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { parseShell, psUnitTexts, WORD_SPANS } from "../psunits.ts";

interface ParserRow {
  line: string;
  cmds: { op: string; words: string[] }[];
  errs: number;
  tokens: string[];
  ps7Only?: true;
}
const fixture: { version: string; rows: ParserRow[] } = JSON.parse(readFileSync(new URL("./fixtures/ps-tokens.json", import.meta.url), "utf8"));

// Numbers are 1-based data rows, independent of JSON formatting, in their original probe order.
// A mismatch in words OR a lexer span that does not match one parser token is recorded here.
const gaps: readonly [reason: string, rows: number[]][] = [
  ["NUL terminates a PowerShell token but cannot occur in a process argument", [1, 2, 4, 5]],
  ["backtick escape codes, including Unicode forms, are not decoded", [355, 356, 358, 359, 469, 470]],
  ["substitutions are separate optional bodies rather than expressions in the unit list",
    [403, 404, 405, 450, 451, 452, 531, 534, 536, 537, 538, 539, 540, 545, 546, 547, 548, 549, 550, 551, 552, 553, 554]],
  ["text glued to the back of a quote is not split into a separate argument", [406, 407, 477, 478, 479, 481, 495]],
  ["member access is kept as a word covering several tokens", [412]],
  ["dot before a grouping bracket keeps the original standalone dot and split units", [413, 414]],
  ["assignment syntax stays in the gate's units; the parser puts only the right-hand command in CommandAst", [417, 418, 419, 454, 459, 460, 462, 463, 502, 503, 504, 505, 506, 507, 510, 511, 512, 515, 516, 520, 521, 522, 523]],
  ["the gate keeps statement keywords, condition words and other non-command expressions", [420, 421, 422, 423, 424, 425, 444, 449, 453, 455, 456, 458, 529]],
  ["the gate splits on a glued dot even in an argument position, in addition to the retained legacy reading", [427, 428, 429, 432, 508, 509]],
  ["a colon parameter and its value are one gate word but multiple parser tokens", [431, 501]],
  ["the exact reading does not recognize comments glued to a brace, quote or operator", [464, 468, 517, 518, 519, 525]],
  ["block comments are outside the exact reading's grammar", [465, 530]],
  ["here-strings are outside the lexer grammar", [466, 467]],
  ["a plain assignment with no call operator is kept as written", [514]],
];

// Parse errors cannot execute, and recovery ASTs are not compared as commands. The oracle still checks the exact error counts.
const errorRows = [34, 52, 216, 222, 228, 229, 230, 232, 233, 234, 235, 236, 238, 239, 240, 241, 242, 244, 245, 246,
  247, 248, 250, 251, 252, 253, 254, 256, 257, 258, 259, 260, 262, 263, 264, 265, 266, 268, 269, 270,
  389, 391, 402, 439, 440, 441, 442, 443, 457, 461, 513, 528, 532, 533, 535, 541, 542, 543, 544, 555, 556];

test("556 PowerShell parser oracle rows agree with the exact lexer except for named differences", () => {
  assert.equal(fixture.rows.length, 556);
  assert.deepEqual(fixture.rows.flatMap((r, i) => r.errs ? [i + 1] : []), errorRows);
  const differences: number[] = [];
  for (const [i, row] of fixture.rows.entries()) {
    // An AST recovered after a parse error does not describe an executable command.
    if (row.errs) continue;
    const parsed = parseShell(row.line, "powershell", true);
    const units = parsed.pipelines.flat();
    const words = row.cmds.map((c) => c.words);
    const tokenSpans = new Set(row.tokens.map((t) => t.split(":")[1]));
    if (JSON.stringify(units) !== JSON.stringify(words) || units.some((u) => !WORD_SPANS.get(u)?.every(([s, e]) => tokenSpans.has(`${s}-${e}`)))) {
      differences.push(i + 1);
    }
  }
  assert.deepEqual(differences, gaps.flatMap(([, rows]) => rows).sort((a, b) => a - b));
});

// Rows 545 onward are candidates until the live parse-only test records their tokens and errors in CI.
test("PowerShell comment readings recover the commands of the parser oracle", () => {
  const commentRows = [464, 465, 468, 534, 536, 537, 540, ...fixture.rows.slice(516).flatMap((row, i) =>
    row.errs === 0 && row.tokens.some((token) => token.startsWith("Comment:")) ? [517 + i] : [])];
  const missing: string[] = [];
  for (const n of commentRows) {
    const row = fixture.rows[n - 1];
    const texts = new Set(psUnitTexts(row.line));
    const expected = n === 521 || n === 523 ? ["2"] : row.cmds.map((command) => command.words.join(" "));
    for (const text of expected) if (!texts.has(text)) missing.push(`row ${n}: ${JSON.stringify(text)}`);
  }
  assert.deepEqual(missing, [], "oracle texts not recovered");

  for (const [mode, rows] of [["spaced", [464, 465]], ["glued", [468, 517, 518, 519]]] as const) for (const n of rows) {
    const row = fixture.rows[n - 1];
    const parsed = parseShell(row.line, "powershell", true, mode);
    assert.deepEqual(parsed.pipelines.flat(), row.cmds.map((c) => c.words), `row ${n}`);
  }
  for (const n of [524, 526, 527]) {
    const row = fixture.rows[n - 1];
    const parsed = parseShell(row.line, "powershell", true);
    const texts = new Set(psUnitTexts(row.line));
    for (const unit of parsed.pipelines.flat()) assert.ok(texts.has(unit.join(" ")), `row ${n}: old argument text retained`);
  }
});

// Input is data for Parser.ParseInput, never a command payload passed to a shell option or an execution API.
const oracle = `
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$lines = [Console]::In.ReadToEnd() | ConvertFrom-Json
foreach ($line in $lines) {
  $tokens = $null; $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseInput($line, [ref]$tokens, [ref]$errors)
  $cmds = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true) | ForEach-Object {
    [ordered]@{
      op = "$($_.InvocationOperator)"
      words = @($_.CommandElements | ForEach-Object { if ($_ -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $_.Value } else { $_.Extent.Text } })
    }
  })
  $row = [ordered]@{ line = $line; cmds = $cmds; errs = $errors.Count; tokens = @($tokens | ForEach-Object { "$($_.Kind):$($_.Extent.StartOffset)-$($_.Extent.EndOffset)" }) }
  [Console]::WriteLine(($row | ConvertTo-Json -Compress -Depth 6))
}
`;

for (const exe of process.platform === "win32" ? ["pwsh", "powershell"] : ["pwsh"]) {
  test(`${exe}: live parse-only oracle agrees with the PowerShell ${fixture.version} fixture`, (t) => {
    const rows = fixture.rows
      .map(({ ps7Only, ...expected }, i) => ({ number: i + 1, ps7Only, expected }))
      .filter(({ ps7Only }) => exe !== "powershell" || !ps7Only);
    const proc = spawnSync(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", oracle], {
      input: JSON.stringify(rows.map(({ expected }) => expected.line)), encoding: "utf8", timeout: 30_000, windowsHide: true,
    });
    if ((proc.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return t.skip(`${exe} is not on PATH`);
    assert.ifError(proc.error);
    assert.equal(proc.status, 0, proc.stderr);
    const actual: ParserRow[] = proc.stdout.trimEnd().split(/\r?\n/).map((s) => JSON.parse(s));
    assert.equal(actual.length, rows.length);
    const differences = rows.flatMap(({ number, expected }, i) => isDeepStrictEqual(actual[i], expected) ? [] : [
      `parser row ${number}: expected ${JSON.stringify(expected)}; actual ${JSON.stringify(actual[i])}`,
    ]);
    assert.equal(differences.length, 0, differences.join("\n"));
  });
}

test("hostile 12–48 kB PowerShell collection grows approximately linearly", (t) => {
  const piece = `.'aa' “b”„c” $(bb $(cc 'd)'));`;
  const inputs = [12_000, 24_000, 48_000].map((n) => piece.repeat(Math.floor(n / Buffer.byteLength(piece))));
  const read = (input: string) => psUnitTexts(input);
  for (let i = 0; i < 6; i++) read(inputs[2]);
  const samples = inputs.map((): number[] => []);
  for (let run = 0; run < 9; run++) for (const [i, line] of inputs.entries()) {
    const start = performance.now();
    for (let repeat = 0; repeat < 3; repeat++) read(line);
    samples[i].push((performance.now() - start) / 3);
  }
  const ms = samples.map((s) => s.sort((a, b) => a - b)[4]);
  t.diagnostic(inputs.map((s, i) => `${Buffer.byteLength(s)} B: ${ms[i].toFixed(3)} ms`).join(", "));
  // Use median batches and leave headroom for GC and CI host load; doubling runs of the same syntax should not quadruple the time.
  assert.ok(ms[2] <= 3.6 * ms[1] + 1 && ms[2] <= 6.5 * ms[0] + 1, `median ms: ${ms.join(", ")}`);
  assert.ok(read(inputs[2]).includes("aa b„c $"), "the long input actually reaches the exact reading");
});
