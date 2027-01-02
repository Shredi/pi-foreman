import assert from "node:assert/strict";
import { test } from "node:test";
import { LIVE_WORDS, parseShell, psDashes, psUnitTexts, WORD_SPANS, type PsSource } from "../psunits.ts";

const exact = (line: string) => parseShell(line, "powershell", true);
const legacy = (line: string) => parseShell(line, "powershell");
const bt = "`";
const spaces = " \t\v\f\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000";
const lookalikes = "\u200b\u200c\u200d\u2060\ufeff\u180e\u00ad";
const single = "'‘’‚‛";
const double = '"“”„';

test("shared PowerShell code-point predicates cover the exact classes", async () => {
  // Use a URL so the remaining failing-first cases run even before the leaf exists.
  const { psSingleQuote, psDoubleQuote, psWhiteSpace, psTypographicDash } = await import(new URL("../pschars.ts", import.meta.url).href);
  for (const [predicate, members, excluded] of [
    [psSingleQuote, single, double + "‟"], [psDoubleQuote, double, single + "‟"],
    [psWhiteSpace, spaces, lookalikes + "\r\n"], [psTypographicDash, "–—―", "-−‐"],
  ] as const) {
    for (const c of members) assert.ok(predicate(c), `U+${c.charCodeAt(0).toString(16)}`);
    for (const c of excluded) assert.ok(!predicate(c), `U+${c.charCodeAt(0).toString(16)}`);
    assert.ok(!predicate(undefined));
  }
});

test("mixed single and double quotes close across their own classes, not U+201F", () => {
  for (const group of [single, double]) for (const start of group) for (const end of group) {
    assert.deepEqual(exact(`aa ${start}b c${end} d`).pipelines, [[["aa", "b c", "d"]]]);
  }
  assert.deepEqual(exact("aa ‟bb‟ cc").pipelines, [[["aa", "‟bb‟", "cc"]]]);
});

test("doubled mixed quotes retain the second quote and single quotes never mark a word live", () => {
  const [words] = exact("aa ‘b’‚$x‛ “b”„$x”").pipelines[0];
  assert.deepEqual(words, ["aa", "b‚$x", "b„$x"]);
  assert.deepEqual(LIVE_WORDS.get(words), new Set([2]));
});

test("substitutions respect mixed and doubled quotes and exact parenthesis matching uses backticks", () => {
  assert.deepEqual(exact("aa ‘$(bb)’ “$(cc ‘d)’‚x‛)”").subs, ["cc ‘d)’‚x‛"]);
  assert.deepEqual(exact("aa ‘bb‛‚$(hidden)’ $(cc “d)”„x”)").subs, ["cc “d)”„x”"]);
  assert.deepEqual(exact(`aa $(bb ${bt}) cc)`).subs, [`bb ${bt}) cc`]);
});

test("all PowerShell white space ends words; look-alikes stay letters", () => {
  for (const c of spaces) assert.deepEqual(exact(`aa${c}bb`).pipelines, [[["aa", "bb"]]], `U+${c.charCodeAt(0).toString(16)}`);
  for (const c of lookalikes) assert.deepEqual(exact(`aa${c}bb`).pipelines, [[[`aa${c}bb`]]]);
});

test("bare CR ends statements and comments; NEL starts a comment before an apostrophe", () => {
  assert.deepEqual(exact("aa\rbb").pipelines, [[["aa"]], [["bb"]]]);
  assert.deepEqual(exact("aa # ' comment\rbb").pipelines, [[["aa"]], [["bb"]]]);
  assert.deepEqual(exact("aa\u0085# ' comment\nbb").pipelines, [[["aa"]], [["bb"]]]);
});

test("bare CR and PowerShell white space behind an open pipe keep one pipeline", () => {
  for (const middle of ["\r", "\u0085\r", " \t\u3000\r", " # comment\r"]) {
    assert.deepEqual(exact(`aa |${middle}bb cc`).pipelines, [[["aa"], ["bb", "cc"]]]);
  }
});

test("a backtick at a token start skips white space or CR, including after assignment", () => {
  for (const gap of spaces + "\r") {
    assert.deepEqual(exact(`aa ${bt}${gap}bb`).pipelines, [[["aa", "bb"]]]);
    assert.deepEqual(exact(`$a=${bt}${gap}bb`).pipelines, [[["$a=", "bb"]]]);
    assert.deepEqual(exact(`aa${bt}${gap}bb`).pipelines, [[[`aa${gap}bb`]]]);
  }
});

test("psDashes normalizes all three dashes after NEL, even in a run of dashes", () => {
  assert.equal(psDashes("aa\u0085–b aa\u0085-—c aa\u0085―d aa―e"), "aa\u0085-b aa\u0085--c aa\u0085-d aa―e");
});

test("dot operator splits at a word start and both assignment boundaries", () => {
  for (const line of [".'bb' cc", '."bb" cc', ".$bb cc", ". bb cc", ".\u0085bb cc"]) {
    const words = [line.startsWith(".$") ? "$bb" : "bb", "cc"];
    assert.deepEqual(exact(line).pipelines, [[words]], line);
    for (const prefix of ["$a=", "$a= "]) assert.deepEqual(exact(prefix + line).pipelines, [[["$a="]], [words]], prefix + line);
  }
  assert.deepEqual(exact("aa .'bb' cc").pipelines, [[["aa"]], [["bb", "cc"]]]);
  assert.deepEqual(exact("aa arg=. bb cc").pipelines, [[["aa", "arg="]], [["bb", "cc"]]]);
});

test("a dot command is visible behind a token-start backtick and space", () => {
  assert.deepEqual(exact(`aa; ${bt} . bb cc`).pipelines, [[["aa"]], [["bb", "cc"]]]);
  assert.deepEqual(exact(`$a=${bt} . bb cc`).pipelines, [[["$a="]], [["bb", "cc"]]]);
});

test("dot files, typographic quote partners, grouping, member access and spaced argument dots are unchanged", () => {
  for (const line of [".bb cc", "./bb cc", ".\\bb cc", ".‘bb’ cc", ".“bb” cc", ".(aa) b", ".{aa}", "(expr).'Name'", "Get-ChildItem . -Recurse"]) {
    // Typographic quotes can change the decoded value but cannot turn the dot into a call operator.
    assert.deepEqual(exact(line).seps, legacy(line).seps, line);
    assert.equal(exact(line).pipelines[0][0][0], line.includes("‘") || line.includes("“") ? ".bb" : legacy(line).pipelines[0][0][0]);
  }
});

test("differs is present only for possible PowerShell token changes", () => {
  for (const line of ["aa # ’", "aa '\u0085'", "aa\vbb", "aa\fbb", "aa # x\ry", "aa;` bb", "$a=`\tbb", "aa ''''", "aa 'b''c'", 'aa "b""c"', ".'bb'", ". bb"]) assert.equal(legacy(line).differs, true, line);
  for (const line of ["aa ''", 'aa ""', "aa '.'", ".bb", ".(bb)", "aa\r\nbb", "aa` bb", "aa ‟", "aa\ufeffbb"]) assert.equal(legacy(line).differs, undefined, line);
  assert.equal(legacy("aa ''").pipelines[0][0][1], "");
  assert.equal(exact("aa ''''").pipelines[0][0][1], "'");
});

test("trigger-free collection preserves distinct entries in their first-seen order and keeps a second source", () => {
  const line = "aa x | bb 'x y'; pwsh -c 'cc z'; aa $(cc z)";
  const units: string[][] = [];
  const sources: PsSource[] = [];
  const texts = psUnitTexts(line, units, sources);
  assert.deepEqual([...new Set(texts)], [line, "cc z", "aa x | bb x y", "aa x", "bb x y", "pwsh -c cc z", "aa $"]);
  const distinct = <T>(entries: T[]): string[] => [...new Set(entries.map((e) => JSON.stringify(e)))];
  assert.deepEqual(distinct(units), distinct([["cc", "z"], ["aa", "x"], ["bb", "x y"], ["pwsh", "-c", "cc z"], ["aa", "$"]]));
  assert.deepEqual(distinct(sources), distinct([
    { src: line, parsed: { pipelines: [[["aa", "x"], ["bb", "x y"]], [["pwsh", "-c", "cc z"]], [["aa", "$"]], [["cc", "z"]]], seps: [";", ";", "(", ")"], subs: ["cc z"] } },
    { src: "cc z", parsed: { pipelines: [[["cc", "z"]]], seps: ["end"], subs: [] } },
  ]));
  assert.ok(sources.length >= 2);
});

test("collected exact words only add to the legacy words and key inner scripts by shell plus text", () => {
  const script = "aa\u0085bb";
  const line = `bash -c '${script}'; pwsh -c “${script}”`;
  const units: string[][] = [];
  const sources: PsSource[] = [];
  const texts = psUnitTexts(line, units, sources);
  for (const s of [script, "aa bb", `pwsh -c “${script}”`, `pwsh -c ${script}`]) assert.ok(texts.includes(s), s);
  assert.ok(units.some((u) => u.length === 2 && u[0] === "aa" && u[1] === "bb"));
  assert.deepEqual(sources.filter((s) => s.src === script).map((s) => s.parsed.pipelines), [[[[script]]], [[["aa", "bb"]]]]);
});

test("span offsets for both readings index source text, including escaped and mixed quoted words", () => {
  const line = `aa; ${bt} . 'bb' “c”„d”\u0085e`;
  const sources: PsSource[] = [];
  psUnitTexts(line, undefined, sources);
  const slices = sources.map(({ src, parsed }) => {
    assert.equal(src, line);
    return parsed.pipelines.flatMap((pipe) => pipe.map((words) => {
      const spans = WORD_SPANS.get(words)!;
      assert.equal(spans.length, words.length);
      return spans.map(([start, end]) => src.slice(start, end));
    }));
  });
  assert.deepEqual(slices, [[["aa"], [`${bt} .`, "'bb'", "“c”„d”\u0085e"]], [["aa"], ["'bb'", "“c”„d”", "e"]]]);
});

test("backtick before CRLF collects the same units as before", () => {
  const line = `aa ${bt}\r\nbb`;
  const units: string[][] = [];
  const sources: PsSource[] = [];
  psUnitTexts(line, units, sources);
  assert.deepEqual(units, [["aa", "bb"]]);
  assert.deepEqual(sources, [{ src: `aa ${bt}\nbb`, parsed: { pipelines: [[["aa", "bb"]]], seps: ["end"], subs: [] } }]);
});
