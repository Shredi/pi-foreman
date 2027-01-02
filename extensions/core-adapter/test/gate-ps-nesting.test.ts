import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { gateEvaluate, type GateDeps, type GateOutcome } from "../gate.ts";
import { memoLookup, withLookupCache } from "../pathnorm.ts";
import * as ps from "../psunits.ts";
import { selfRulingRefusal } from "../ruling.ts";

// Fixtures are read by the permission gate only; no shell is started.
const cwd = "/work", home = "/fixture-home", agentDir = `${home}/.pi/agent`;
const judge = "danger-delete-unknown-target";
const advice = "the sub-expressions of this PowerShell line are nested too deeply to read. Write the inner commands as separate statements";
const quote = (line: string) => `'${line.replaceAll("'", "''")}'`;
const iex = (line: string) => `iex ${quote(line)}`;
const flat = (count: number) => Array.from({ length: count }, (_, i) => `Get-Item a${i} | Select-Object n${i}`).join("; ");
const nested = (count: number, inner: string, wrap: (i: number, s: string) => string) => {
  for (let i = count; i > 0; i--) inner = wrap(i, inner);
  return inner;
};
const words = (count: number, leaf = "x") => nested(count, leaf, (i, s) => `a${i} $(${s})`);
const commandNest = (count: number) => nested(count, "z", (i, s) => `cmd /c "cmd /c u${i}"; "$(${s})"`);
const fullBudget = (length: number) => ({ chars: (1 << 20) + 8 * length, work: (1 << 24) + 64 * length });
const pinBudget = (chars: number, work: number) => memoLookup("ps-budget", () => ({ chars, work }));
const nestingError = { message: /nested too deeply/ };
const tools = ["powershell", "bash"] as const;
const toolCommand = (tool: typeof tools[number], line: string) => tool === "bash" ? `pwsh -c ${quote(line)}` : line;
const posix = { cwd, home, agentDir, platform: "linux" };
const depsOf = (child: boolean, { cwd, home, agentDir, platform } = posix): GateDeps => ({
  env: () => ({ cwd, home, agentDir, platform, writeRoots: [cwd], child, builder: child, resolver: () => null }),
  roots: () => ({ worktree: cwd, home, agentDir, scratch: [], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], child, builder: child, role: child ? "builder" : "foreman", tmpAccess: false }),
  unclassified: "judge",
});
const evaluate = (line: string, tool = "powershell", child = false) => gateEvaluate(tool, { command: line }, cwd, depsOf(child));
function psBlock({ result, danger }: GateOutcome, hint?: string) {
  assert.deepEqual(result, { block: true, rule: "ps-nesting", layer: "floor", reason: `pi-foreman: ${advice}.` }, hint);
  assert.equal(danger, null, hint);
}

// Use a small budget for the failing-first check, so a baseline without the bound never sees the deep fixture.
function assertBudgetEnforced() {
  withLookupCache(() => {
    pinBudget(0, 1000);
    assert.throws(() => ps.psUnitTexts("Get-Date"), nestingError);
  });
}

test("one work step separates a successful line from a reader refusal", () => {
  // One collect (1), one pipeline (8+1), one unit (12 for the key and 8 for its text).
  for (const work of [29, 30]) withLookupCache(() => {
    const budget = pinBudget(1000, work);
    if (work === 30) {
      assert.ok(ps.psUnitTexts("get-date").includes("get-date"));
      assert.equal(budget.work, 0);
    } else assert.throws(() => ps.psUnitTexts("get-date"), nestingError);
  });
});

test("distinct cmd texts in a 300-level nest reach the character limit", () => {
  assertBudgetEnforced();
  const line = commandNest(300);
  withLookupCache(() => {
    assert.throws(() => ps.psUnitTexts(line), nestingError);
    const left = ps.remainingPsBudget(line);
    assert.ok(left.chars < 0 && left.work >= 0, JSON.stringify(left));
  });
});

test("unclosed, quoted and comment scans charge work without replenishing the budget", () => {
  assertBudgetEnforced();
  const unclosed = "$(".repeat(50_000);
  const comments = nested(150, nested(400, "z", (_i, s) => `# $(${s})`), (i, s) => `cmd /c "cmd /c u${i}"\n# $(${s})`);
  const hidden = Array.from({ length: 500 }, (_, i) => `$(a${i} '"'`).join("");
  for (const [name, line] of [["unclosed", unclosed], ["comments", comments], ["quotes", hidden]]) withLookupCache(() => {
    assert.throws(() => ps.psUnitTexts(line), nestingError, name);
    const left = ps.remainingPsBudget(line);
    const full = fullBudget(line.length);
    assert.ok(left.chars <= full.chars && left.work <= full.work, `${name}: ${JSON.stringify(left)}`);
    if (name !== "quotes") assert.ok(left.work < 0 && left.chars > 0, `${name}: work ran out first`);
    if (name === "unclosed") assert.equal(full.chars - left.chars, line.length, "only the first text was read");
  });
});

test("a repeat collect charges for comparing a long text even when the visit is skipped", () => {
  const inner = `Get-Item ${"a".repeat(640)}`;
  const wrapper = `pwsh -c ${quote(inner)}`;
  const charge = (copies: number) => withLookupCache(() => {
    const budget = pinBudget(100_000, 100_000);
    ps.psUnitTexts(Array(copies).fill(wrapper).join("; "));
    return 100_000 - budget.work;
  });
  // Past the first repeats, each new wrapper costs its pipeline and unit, plus the collect of its inner string.
  const unit = ["pwsh", "-c", inner].join(" ");
  const pipelineAndUnit = unit.length + 1 + JSON.stringify(["pwsh", "-c", inner]).length + unit.length;
  assert.equal(charge(5) - charge(4), pipelineAndUnit + 1 + Math.floor(inner.length / 64) + Math.floor((5 * wrapper.length + 8) / 64) - Math.floor((4 * wrapper.length + 6) / 64));
});

test("another line cannot reset the gate budget, even with a longer input basis", () => withLookupCache(() => {
  // Gate input is a string here; other tests use serialized tool inputs.
  const line = "Get-Date";
  ps.psInput(line);
  ps.psUnitTexts(line);
  const first = ps.remainingPsBudget(line);
  assert.equal(first.chars, fullBudget(line.length).chars - line.length);
  const other = "Get-Item a";
  ps.psInput({ command: other.repeat(100) });
  ps.psUnitTexts(other);
  const second = ps.remainingPsBudget(other);
  assert.equal(second.chars, first.chars - other.length);
  assert.ok(second.work < first.work);
}));

test("a short first read leaves room for a later flat line over one MB", () => withLookupCache(() => {
  const short = "Get-Date", long = flat(35_000);
  assert.ok(long.length > (1 << 20));
  ps.psInput({ command: `${short}\n${long}` });
  ps.psUnitTexts(short);
  const expected = fullBudget(JSON.stringify({ command: `${short}\n${long}` }).length);
  assert.equal(ps.remainingPsBudget(short).chars, expected.chars - short.length);
  assert.ok(ps.psUnitTexts(long).includes("Select-Object n34999"));
  assert.equal(ps.remainingPsBudget(long).chars, expected.chars - short.length - long.length);
}));

function flatCost(tool: typeof tools[number], count: number, comment: boolean) {
  const input = { command: toolCommand(tool, (comment ? "# note\n" : "") + flat(count)) };
  const length = JSON.stringify(input).length;
  const full = fullBudget(length);
  return withLookupCache(() => {
    const out = gateEvaluate(tool, input, cwd, depsOf(true));
    assert.equal(out.result, undefined);
    assert.equal(out.danger?.name, tool === "bash" ? "danger-inline-code" : undefined);
    const left = ps.remainingPsBudget(input.command);
    const spent = { chars: full.chars - left.chars, work: full.work - left.work };
    for (const kind of ["chars", "work"] as const) {
      assert.ok(spent[kind] > 0 && spent[kind] < full[kind] / (comment ? 4 : 5), `${tool}/${count}: ${kind} ${spent[kind]}/${full[kind]}`);
    }
    return { chars: spent.chars / length, work: spent.work / length };
  });
}

test("whole gate cost stays proportional at 100 and 2000 flat statements, with and without comments", () => {
  for (const tool of tools) for (const comment of [false, true]) for (const count of [100, 2000]) {
    const spent = flatCost(tool, count, comment);
    const charsPerChar = tool === "bash" ? 3 : 1;
    const stepsPerChar = tool === "bash" ? (comment ? 58 : 36) : (comment ? 32 : 28);
    const hint = JSON.stringify({ tool, comment, count, spent });
    assert.ok(Math.abs(spent.chars - charsPerChar) < 0.02, hint);
    assert.ok(Math.abs(spent.work - stepsPerChar) < 0.5, hint);
  }
});

test("both session kinds and shell tools refuse one step over budget, including the cmd input alias", () => {
  const line = "Get-Date";
  for (const tool of tools) for (const child of [false, true]) {
    const command = toolCommand(tool, line);
    const input = tool === "bash" ? { command } : { cmd: command };
    const original = evaluate(command, tool, child);
    const spent = withLookupCache(() => {
      const budget = pinBudget(10_000, 10_000);
      assert.notEqual(gateEvaluate(tool, input, cwd, depsOf(child)).result?.rule, "ps-nesting");
      assert.ok(budget.work < 10_000, `${tool}: the PowerShell reader ran`);
      return 10_000 - budget.work;
    });
    withLookupCache(() => {
      pinBudget(10_000, spent);
      assert.deepEqual(gateEvaluate(tool, input, cwd, depsOf(child)), original);
    });
    withLookupCache(() => {
      pinBudget(10_000, spent - 1);
      psBlock(gateEvaluate(tool, input, cwd, depsOf(child)), `${tool}, child=${child}`);
    });
  }
});

test("over-budget nested lines block even with a delete, and fixed texts share the gate budget", () => {
  assertBudgetEnforced();
  psBlock(evaluate(words(500, "Remove-Item -Recurse ./fixture")));
  psBlock(evaluate(iex(commandNest(300))));
  const lines = Array.from({ length: 14 }, (_, i) => words(100, `Write-Output marker${i}`));
  for (const line of lines) assert.equal(evaluate(iex(line)).result, undefined);
  psBlock(evaluate(lines.map(iex).join("; ")));
});

test("a decoded iex body keeps the install floor and shares the nesting budget", () => {
  const install = path.resolve("/fixture install"), worktree = path.resolve(cwd), userHome = path.resolve(home);
  const deps = depsOf(true, { cwd: worktree, home: userHome, agentDir: path.resolve(agentDir), platform: process.platform });
  const roots = deps.roots!;
  deps.roots = (dir) => ({ ...roots(dir), install: [install] });
  const run = (depth: number) => {
    const body = words(depth, `Set-Content ‘${path.join(install, "fixture.txt")}’ fixture-ok`);
    // Mixed quote pairs keep this path split until the third pass decodes the text.
    const cmd = `$fixture=iex '${body.replaceAll("‘", "'‘").replaceAll("’", "'’")}'`;
    return gateEvaluate("powershell", { cmd }, worktree, deps);
  };
  const shallow = run(10).result;
  assert.ok(shallow && "block" in shallow);
  assert.equal(shallow.rule, "install-root-write"); // Same floor as main.
  psBlock(run(300)); // Leave room for native path lengths to differ and still exhaust the budget in the decoded text.
});

test("both gate catches turn a budget exception during the iex walk into ps-nesting", () => {
  // First the outer gate run, then its enqueue; the third call starts the body's gate run.
  for (const at of [2, 3]) withLookupCache(() => {
    const budget = pinBudget(100_000, 100_000);
    const deps = depsOf(false), env = deps.env;
    let calls = 0;
    deps.env = (dir) => {
      if (++calls === at) budget.work = 0;
      return env(dir);
    };
    psBlock(gateEvaluate("powershell", { command: iex("Get-Date") }, cwd, deps));
    assert.equal(calls, at);
  });
});

test("own-ruling reader visits repeated PowerShell texts once per depth", (t) => {
  const native = realpathSync.native;
  const look = t.mock.method(realpathSync, "native", native);
  const copies = 12;
  const line = "$(Get-Item ./elsewhere/ruling.md); ".repeat(copies);
  const dir = path.resolve(cwd);
  assert.equal(selfRulingRefusal("powershell", { command: line }, dir, [path.join(dir, "child")]), undefined);
  const rulingLookups = look.mock.calls.filter(({ arguments: [p] }) => String(p) === path.join(dir, "elsewhere"));
  // Includes the path checks of the outer line; the repeated substitution no longer adds a full visit per copy.
  assert.ok(rulingLookups.length > 0 && rulingLookups.length <= 8 * copies, `${rulingLookups.length} repeat path lookups`);
});

test("own-ruling path lookups grow with distinct words, not PowerShell nesting levels", (t) => {
  const look = t.mock.method(realpathSync, "native", realpathSync.native);
  const dir = path.resolve(cwd);
  const child = path.join(dir, "child");
  for (const levels of [12, 48]) for (const distinct of [1, 8]) {
    look.mock.resetCalls();
    const leaf = Array.from({ length: distinct }, (_, i) => `word${i}`).join(" ");
    const command = `ruling.md; ${nested(levels, leaf, (_i, s) => `$(${s})`)}`;
    assert.equal(selfRulingRefusal("powershell", { command }, dir, [child]), undefined);
    // The bare name forces a directory check. Allow the fixed words, child-dir setup
    // and path-word pass plus a constant number of lookups per distinct leaf word.
    const calls = look.mock.callCount();
    assert.ok(calls >= distinct && calls <= 12 + 3 * distinct, `${levels} levels, ${distinct} words: ${calls} lookups`);
  }
});

test("own-ruling physical path pass resolves a shared path only once", (t) => {
  const look = t.mock.method(realpathSync, "native", realpathSync.native);
  const dir = path.resolve(cwd);
  const command = Array.from({ length: 16 }, (_, i) => `Get-Item ${"./".repeat(i)}fixture`).join("; ");
  assert.equal(selfRulingRefusal("powershell", { command }, dir, [path.join(dir, "child")]), undefined);
  assert.equal(look.mock.calls.filter(({ arguments: [p] }) => String(p) === path.join(dir, "fixture")).length, 1);
});

test("own-ruling check keeps the answers from nested PowerShell readings", () => {
  const dir = path.resolve(cwd);
  const check = (command: string) => selfRulingRefusal("powershell", { command }, dir, [path.join(dir, "child")]);
  const reason = "a session cannot write its own parent's ruling";
  // In the outer double-quoted word the fragmented names are not whole path words.
  assert.equal(check(`"$($(Get-Item ./child/rul'ing'.md))"`), reason, "file named only inside a substitution");
  assert.equal(check(`"$($(Get-Item rul'ing'.md) $(Get-Item ./chi'ld'))"`), reason, "bare name beside a child dir in separate substitutions");
  assert.equal(check(`"$($(Get-Item ./child/rul‘ing’.md))"`), reason, "typographic quotes");
  assert.equal(check(`"$($(Get-Item ./elsewhere/rul'ing'.md))"`), undefined, "harmless sibling");
  // The repeated text has a substitution whose path is only recovered on a shallower visit.
  const body = `" '$("'$(Get-Item ./child/r'uli'\`ng.md)'")' "`;
  const deep = `$(a; $($(${body}\\))\`)))`;
  const shallow = `$(${body} ''')`;
  assert.equal(check(`${deep}; ${shallow}`), reason, "first seen deeper, then seen shallower");
});

test("own-ruling reader refuses above budget with a plain reason and no throw", () => {
  const check = (command: string) => selfRulingRefusal("powershell", { command }, cwd, [path.join(cwd, "child")]);
  withLookupCache(() => {
    pinBudget(0, 1000);
    assert.equal(check("Get-Date"), advice);
  });
  assert.equal(check(words(600)), advice);
  assert.equal(check("Get-Date"), undefined, "a new call starts with its own budget");
});

test("equal relative deletes on either side of a directory change keep the later danger", () => {
  const del = "Remove-Item -Recurse ./fixture";
  const moved = `Set-Location ../other; ${del}`;
  for (const child of [false, true]) {
    const once = evaluate(moved, "powershell", child);
    assert.equal(once.danger?.name, judge);
    const twice = evaluate(`${del}; ${moved}`, "powershell", child);
    assert.deepEqual(twice.result, once.result);
    assert.deepEqual(twice.danger, once.danger);
  }
});

test("equal fixed texts in two substitutions do not turn into a vouched literal", () => {
  const call = iex("Get-Date");
  assert.equal(evaluate(call).danger, null);
  for (const count of [1, 2]) {
    const line = Array(count).fill(`$(${call})`).join("; ");
    const sources: ps.PsSource[] = [];
    ps.psUnitTexts(line, undefined, sources);
    assert.ok(sources.length >= 2);
    const out = evaluate(line);
    assert.equal(out.result, undefined);
    assert.equal(out.danger?.name, judge);
  }
});

test("255, 256 and 257 fixed texts retain their order and verdict with repeats interleaved", () => {
  for (const child of [false, true]) for (const count of [255, 256, 257]) {
    const calls = Array.from({ length: count }, (_, i) => `$fixture=${iex(`Get-Item fixture${i}`)}`);
    const original = evaluate(calls.join("; "), "powershell", child);
    const repeated = evaluate(calls.flatMap((c) => [c, calls[0]]).join("; "), "powershell", child);
    assert.equal(original.result, undefined);
    assert.equal(original.danger?.name, count > 256 ? judge : undefined);
    assert.deepEqual(repeated.result, original.result);
    assert.deepEqual(repeated.danger, original.danger);
  }
});

test("a bash -c body beyond the parser limit is judged in both tools", () => {
  for (const tool of tools) {
    const body = "( ".repeat(260) + "echo fixture" + " )".repeat(260);
    assert.equal(evaluate(`bash -c '${body}'`, tool).danger?.name, judge, tool);
    assert.notEqual(evaluate("bash -c 'echo fixture'", tool).danger?.name, judge, tool);
  }
});
