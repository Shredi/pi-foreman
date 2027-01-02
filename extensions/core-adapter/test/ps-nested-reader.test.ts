import assert from "node:assert/strict";
import { test } from "node:test";
import { memoLookup, withLookupCache } from "../pathnorm.ts";
import { psCommentEnd, psCommentStart, psDoubleQuote, psSingleQuote } from "../pschars.ts";
import * as ps from "../psunits.ts";

// Reference: scan from each opening parenthesis anew, without remembering any ends.
function referenceSubs(src: string, exact: boolean, comments?: "spaced" | "glued"): string[] {
  const single = exact ? psSingleQuote : (c?: string) => c === "'";
  const double = exact ? psDoubleQuote : (c?: string) => c === '"';
  const quoteEnd = (open: number, isSingle: boolean): number => {
    const closes = isSingle ? single : double;
    for (let i = open + 1; i < src.length; i++) {
      if (closes(src[i])) {
        if (!exact || !closes(src[i + 1])) return i;
        i++;
      } else if (!isSingle && src[i] === (exact ? "`" : "\\")) i++;
    }
    return src.length;
  };
  const comment = (i: number) => comments !== undefined && psCommentStart(src, i, comments === "glued");
  const endOf = (open: number): number => {
    let depth = 1;
    for (let i = open + 1; i < src.length; i++) {
      const c = src[i];
      if (comment(i)) i = psCommentEnd(src, i) - 1;
      else if (c === (exact ? "`" : "\\")) i++;
      else if (single(c) || double(c)) i = quoteEnd(i, single(c));
      else if (c === "(") depth++;
      else if (c === ")" && --depth === 0) return i;
    }
    return src.length;
  };
  const out: string[] = [];
  let doubleQuoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (!doubleQuoted && comment(i)) i = psCommentEnd(src, i) - 1;
    else if (c === "`") i++;
    else if (double(c)) {
      if (exact && doubleQuoted && double(src[i + 1])) i++;
      else doubleQuoted = !doubleQuoted;
    } else if (!doubleQuoted && single(c)) i = quoteEnd(i, true);
    else if (c === "$" && src[i + 1] === "(") {
      const end = endOf(i + 1);
      out.push(src.slice(i + 2, end));
      if (comments) i = end;
    }
  }
  return out;
}

test("memoized parenthesis ends agree with the plain scans in all four PowerShell readings", () => {
  const lines = [
    'aa $(bb $(cc) $(dd (ee))) "$(ff \'g)\' $(hh))"',
    '$(aa "$(bb)" \'$(cc)\' $(dd "x\\"y)"))',
    "$(aa ‘b)’‚x‛ $(cc `) dd) “e)”„f”)",
    "$(aa $(bb 'unclosed)",
    '$(aa $(bb $(cc) d',
    '$(aa,"b"# )\n $(cc <# ) #> dd))',
    '$(aa # )\n $(bb))',
  ];
  for (const [exact, comments] of [[false], [true], [true, "spaced"], [true, "glued"]] as const) {
    for (const line of lines) {
      assert.deepEqual(ps.parseShell(line, "powershell", exact, comments).subs, referenceSubs(line, exact, comments), `${exact}/${comments}: ${line}`);
    }
  }
});

test("a repeat parenthesis scan does not walk known ends again", () => {
  for (const close of [")".repeat(12), ""]) {
    const line = "$(".repeat(12) + "Get-Date" + close;
    let walked = 0;
    ps.parseShell(line, "powershell", false, undefined, (chars: number) => { walked += chars; });
    assert.ok(walked > 0 && walked <= line.length, `${walked} for ${line.length} characters`);
  }
});

test("100 levels stay within a bounded count of reader entries", () => {
  const count = 100;
  const line = "$(".repeat(count) + "Get-Date" + ")".repeat(count);
  const limit = 2 * count + 1; // root and at most one parse of each distinct inner slice per reading
  const sources: ps.PsSource[] = [];
  const push = sources.push.bind(sources);
  // The old reader streams duplicate sources to this array; stop it before materializing the tree.
  sources.push = (...values) => {
    assert.ok(sources.length + values.length <= limit, "too many source entries");
    return push(...values);
  };
  ps.psUnitTexts(line, undefined, sources);
  const parses = new Set(sources.map((source) => source.parsed));
  assert.ok(parses.size >= count && parses.size <= limit, `${parses.size} parses`);
});

test("pipeline text and PowerShell unit have separate keys", () => {
  const units: string[][] = [];
  // Read the nested pipeline first and the text `a` in bash before the PowerShell unit `a`.
  const texts = ps.psUnitTexts("bash -c a; $(powershell a); a", units);
  assert.ok(texts.includes("powershell a"));
  assert.deepEqual(units.at(-1), ["a"]);
});

test("duplicate parses share a source but never collapse two sources into one", () => {
  const sources: ps.PsSource[] = [];
  ps.psUnitTexts("pwsh -c a; pwsh -c a; pwsh -c a", undefined, sources);
  assert.deepEqual(sources.map((s) => s.src), ["pwsh -c a; pwsh -c a; pwsh -c a", "a"]);
  // A repeated source in the second position also remains visible after repeats stop adding units.
  const repeated: ps.PsSource[] = [];
  ps.psUnitTexts("$(a $(a)); $(a)", undefined, repeated);
  assert.ok(repeated.length >= 2);
  assert.equal(repeated.filter((s) => s.src === "a").length, 1);
});

test("the comment reading visits PowerShell through a previously seen bash script", () => {
  const sources: ps.PsSource[] = [];
  const line = `# note\nbash -c 'pwsh -c "Write-Output fixture"'`;
  ps.psUnitTexts(line, undefined, sources);
  for (const uncommented of [false, true]) assert.ok(sources.some((s) => s.src === "Write-Output fixture" && Boolean(s.uncommented) === uncommented));
});

test("a reader shares parses of repeat texts only within the same reading", () => {
  const line = "aa $(bb)";
  const reader = ps.psReader(line);
  const readings = ["powershell", "posix", "exact", "spaced", "glued"] as const;
  const parses = readings.map((reading) => reader(line, reading).parsed);
  assert.equal(new Set(parses).size, readings.length);
  for (const [i, reading] of readings.entries()) assert.equal(reader(line, reading).parsed, parses[i]);
  assert.notEqual(ps.psReader(line)(line).parsed, parses[0]);
});

test("a cached line reuses its parses, spends result-sized work and copies out arrays", () => withLookupCache(() => {
  const line = "Write-Output $(Get-Date)";
  const units: string[][] = [], sources: ps.PsSource[] = [];
  const texts = ps.psUnitTexts(line, units, sources);
  const expectedUnits = units.slice(), expectedSources = sources.slice();
  const left = ps.remainingPsBudget(line);
  units.splice(0, units.length);
  sources.splice(0, sources.length);
  assert.deepEqual(ps.psUnitTexts(line, units, sources), texts);
  assert.deepEqual(units, expectedUnits);
  assert.deepEqual(sources, expectedSources);
  for (const [i, s] of sources.entries()) assert.equal(s.parsed, expectedSources[i].parsed);
  const cost = texts.reduce((n, text) => n + text.length + 1, sources.length);
  assert.deepEqual(ps.remainingPsBudget(line), { chars: left.chars, work: left.work - cost });
}));

test("a failed line read is not cached as a result", () => withLookupCache(() => {
  const line = "Get-Date";
  const budget = memoLookup("ps-budget", () => ({ chars: 0, work: 1000 }));
  assert.throws(() => ps.psUnitTexts(line), { message: /nested too deeply/ });
  budget.chars = 1000;
  const sources: ps.PsSource[] = [];
  assert.ok(ps.psUnitTexts(line, undefined, sources).includes(line));
  assert.equal(sources[0].src, line);
  assert.equal(budget.chars, 1000 - line.length);
}));

test("outside a gate scope parses are fresh and two lines do not share a budget", () => {
  const a: ps.PsSource[] = [], b: ps.PsSource[] = [];
  ps.psUnitTexts("Get-Date", undefined, a);
  ps.psUnitTexts("Get-Date", undefined, b);
  assert.notEqual(a[0].parsed, b[0].parsed);
  // Drain a standalone reader with distinct texts before starting a fresh line.
  const line = "x".repeat(1 << 19);
  const reader = ps.psReader("");
  reader(line);
  assert.throws(() => reader(`${line}y`), { message: /nested too deeply/ });
  assert.equal(ps.psReader("Get-Item a")("Get-Item a").src, "Get-Item a");
});

test("innerScript agrees with the old condition for every short flag", () => {
  const alphabet = "-acC1 \n";
  const compare = (flag: string, left: number) => {
    const want = /^-[A-Za-z]*c[A-Za-z]*$/.test(flag) ? { script: "echo x", shell: "posix" } : null;
    assert.deepEqual(ps.innerScript(["bash", flag, "echo x"]), want, JSON.stringify(flag));
    if (left) for (const c of alphabet) compare(flag + c, left - 1);
  };
  compare("", 5);
  assert.deepEqual(ps.innerScript(["bash", "-l", "-lc", "echo x"]), { script: "echo x", shell: "posix" });
  assert.equal(ps.innerScript(["bash", "-c"]), null);
});

test("variants agree with the old wrapper stripping and slice once for all options", () => {
  const options = Array.from({ length: 2000 }, (_, i) => i % 2 ? "-x" : "1.5s");
  const words = ["time", ...options, "echo", "x"];
  let stripped = words.slice(1);
  while (stripped.length && (stripped[0].startsWith("-") || /^\d+(\.\d+)?[smhd]?$/.test(stripped[0]))) stripped = stripped.slice(1);
  let slices = 0;
  class CountedWords extends Array<string> {
    override slice(start?: number, end?: number): string[] {
      slices++;
      return super.slice(start, end);
    }
  }
  const { texts, core, env } = ps.variants(new CountedWords(...words));
  assert.deepEqual({ texts, core: [...core], env }, { texts: [words.join(" "), stripped.join(" ")], core: stripped, env: [] });
  assert.equal(slices, 2, "one copy at entry, one slice to drop the wrapper and its options");
});
