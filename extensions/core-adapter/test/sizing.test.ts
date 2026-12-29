// R39: launch sizing (sizing.ts): parse and strip, measure, the rule table, the combination with an explicit model.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { componentOf, measure, planSizing, prependProbe, sizingTrace, takeSizing, MAX_BYTES, type Declared } from "../sizing.ts";
import { LadderState } from "../ladder.ts";
import { choose, listed, plan } from "./_listlaunch.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const ROLES = { builder: listed("p/small", "p/mid") };

function repo(t: { after(fn: () => void): void }): string {
  const root = fs.realpathSync(mkTestTmp("pf-sizing-"));
  t.after(() => rmTestTmp(root));
  fs.mkdirSync(path.join(root, ".git"));
  return root;
}
const put = (root: string, rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

test("sizing uses fixed risk kinds; the measured size does not set a floor", (t) => {
  const cwd = repo(t);
  put(cwd, "scripts/big.py", "x\n".repeat(5_000));
  for (const [risk, rule] of [
    ...["design", "guard", "permission", "parser", "concurrency", "security"].map((kind) => [[kind], "risk_strong"]),
    ...["format", "migration", "delete"].map((kind) => [[kind], "small"]),
    [[], "small"],
  ] as [string[], string][]) {
    const input = { agent: "builder", risk, size: { files: ["scripts/big.py"], modules: 9 } };
    const result = planSizing(input, takeSizing(input), [], cwd);
    assert.ok("plans" in result);
    assert.equal(result.plans[0].rule, rule);
  }
});

test("componentOf: first two directory segments; root files, docs, markdown and test dirs do not count", () => {
  assert.equal(componentOf("extensions/core-adapter/index.ts"), "extensions/core-adapter");
  assert.equal(componentOf("scripts/foo.py"), "scripts");
  assert.equal(componentOf("config/foreman.defaults.json"), "config");
  for (const rel of ["CHANGELOG.md", "package.json", "docs/ladder.md", "docs/x.txt", "extensions/core-adapter/README.md", "extensions/core-adapter/test/a.ts", "tests/test_a.py", "a/b/__tests__/c.ts"]) assert.equal(componentOf(rel), null, rel);
});

test("takeSizing strips every level, the entry wins over the call, and reports malformed values", () => {
  const input: Record<string, unknown> = {
    size: { files: ["a.ts"] },
    risk: ["guard"],
    tasks: [{ agent: "builder", task: "x", size: { files: ["b.ts"], modules: 3 } }, { agent: "reviewer", task: "y" }, { parallel: [{ agent: "builder", task: "z", risk: ["parser"] }] }],
  };
  const t = takeSizing(input);
  assert.equal(t.error, undefined);
  assert.ok(!("size" in input) && !("risk" in input));
  const tasks = input.tasks as Record<string, unknown>[];
  assert.ok(tasks.every((e) => !("size" in e) && !("risk" in e)));
  const [a, b] = [tasks[0], (tasks[2].parallel as Record<string, unknown>[])[0]];
  assert.deepEqual(t.entries.get(a), { size: { files: ["b.ts"], modules: 3 }, risk: ["guard"] });
  assert.deepEqual(t.entries.get(b), { size: { files: ["a.ts"] }, risk: ["parser"] });
  assert.ok(t.carried.has(tasks[1]));
  const single: Record<string, unknown> = { agent: "builder", task: "x", size: { files: [] } };
  const s = takeSizing(single);
  assert.deepEqual(s.entries.get(single), { size: { files: [] }, risk: null });
  assert.ok(!("size" in single));
});

test("takeSizing: every malformed case names [sizing_invalid] and still strips", () => {
  const bad: Record<string, unknown>[] = [
    { size: "big" },
    { size: [] },
    { size: { files: "a.ts" } },
    { size: { files: [1] } },
    { size: { files: ["a"], largestFileLines: -1 } },
    { size: { files: ["a"], largestFileLines: 1.5 } },
    { size: { files: ["a"], modules: -2 } },
    { risk: "guard" },
    { risk: ["speed"] },
    { risk: [3] },
  ];
  for (const b of bad) {
    const input = { agent: "builder", task: "x", ...b };
    const t = takeSizing(input);
    assert.match(t.error ?? "", /\[sizing_invalid\]/, JSON.stringify(b));
    assert.ok(!("size" in input) && !("risk" in input));
  }
  const entry = { tasks: [{ agent: "builder", task: "x", risk: ["nope"] }] };
  assert.match(takeSizing(entry).error ?? "", /\[sizing_invalid\]/);
});

test("measure: lines, modules, ENOENT, directories, big files, outside files, more than 20 files", (t) => {
  const root = repo(t);
  put(root, "extensions/core-adapter/a.ts", "x\n".repeat(1600));
  put(root, "extensions/core-adapter/test/a.test.ts", "x\n");
  put(root, "CHANGELOG.md", "x\n");
  put(root, "scripts/s.py", "x\n");
  const one = measure({ files: ["extensions/core-adapter/a.ts", "extensions/core-adapter/test/a.test.ts", "CHANGELOG.md"] }, root, root);
  assert.deepEqual([one.files, one.lines, one.modules, one.large, one.outside], [3, 1600, 1, false, 0]);
  const two = measure({ files: ["extensions/core-adapter/a.ts", "scripts/s.py", "config/new.json"] }, root, root);
  assert.equal(two.modules, 3);
  assert.equal(two.lines, 1600);
  const absent = measure({ files: ["scripts/new.py"] }, root, root);
  assert.deepEqual([absent.lines, absent.large, absent.invalid], [0, false, undefined]);
  const dir = measure({ files: ["scripts"] }, root, root);
  assert.deepEqual([dir.files, dir.invalid, dir.large], [1, undefined, false]);
  put(root, "big.bin", "x".repeat(MAX_BYTES + 1));
  assert.equal(measure({ files: ["big.bin"] }, root, root).large, true);
  const outside = measure({ files: ["/etc/hosts", "../escape.ts"] }, root, root);
  assert.deepEqual([outside.outside, outside.lines, outside.large], [2, 0, false]);
  const many = measure({ files: Array.from({ length: 21 }, (_, i) => `scripts/f${i}.py`) }, root, root);
  assert.equal(many.large, true);
  assert.equal(measure({ files: Array.from({ length: 20 }, (_, i) => `scripts/f${i}.py`) }, root, root).large, false);
});

test("measure: an unreadable file counts as large (not on a root user)", (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("permissions are not enforced here");
  const root = repo(t);
  put(root, "scripts/locked.py", "x\n");
  fs.chmodSync(path.join(root, "scripts/locked.py"), 0);
  assert.equal(measure({ files: ["scripts/locked.py"] }, root, root).large, true);
});

test("measure: the claim only raises", (t) => {
  const root = repo(t);
  put(root, "scripts/a.py", "x\n".repeat(30));
  const under = measure({ files: ["scripts/a.py"], largestFileLines: 5, modules: 0 }, root, root);
  assert.equal(under.lines, 30);
  assert.equal(under.declaredLines, 5);
  const over = measure({ files: ["scripts/a.py"], largestFileLines: 2000, modules: 4 }, root, root);
  assert.deepEqual([over.lines, over.modules], [2000, 4]);
});

test("measure: a sibling worktree is measured against its own root; a foreign repo falls back to the session root", (t) => {
  const root = repo(t);
  const sibling = path.join(root, "..", `${path.basename(root)}-wt`);
  t.after(() => rmTestTmp(sibling));
  fs.mkdirSync(path.join(root, ".git", "worktrees", "w"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git", "worktrees", "w", "commondir"), "../..\n");
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, ".git"), `gitdir: ${path.join(root, ".git", "worktrees", "w")}\n`);
  put(sibling, "scripts/big.py", "x\n".repeat(1700));
  const m = measure({ files: ["scripts/big.py"] }, sibling, root);
  assert.deepEqual([m.lines, m.outside], [1700, 0]);
  const foreign = fs.realpathSync(mkTestTmp("pf-sizing-foreign-"));
  t.after(() => rmTestTmp(foreign));
  fs.mkdirSync(path.join(foreign, ".git"));
  put(foreign, "scripts/big.py", "x\n".repeat(1700));
  const f = measure({ files: ["scripts/big.py"] }, foreign, root);
  assert.deepEqual([f.lines, f.outside], [0, 1]);
});

test("per-entry sizing traces include measurements and distinguish undeclared and non-builder entries", (t) => {
  const cwd = repo(t);
  put(cwd, "scripts/big.py", "x\n".repeat(1700));
  const input = { tasks: [{ agent: "builder", task: "a", size: { files: ["scripts/big.py"] }, risk: ["guard"] },
    { agent: "builder", task: "b", size: { files: ["scripts/x.py"] } }, { agent: "builder", task: "c" },
    { agent: "reviewer", task: "d", risk: ["guard"] }] };
  const p = plan(input, ROLES, new LadderState(), { cwd });
  const [a, b, c, d] = input.tasks as Record<string, unknown>[];
  assert.deepEqual([a.model, b.model, c.model, d.model], ["p/mid", "p/small", "p/small", undefined]);
  assert.equal(p.climbs.length, 1);
  assert.deepEqual(p.plans.map((x) => x.rule), ["risk_strong", "small", "undeclared", "not_builder"]);
  assert.deepEqual(sizingTrace(p.plans[0], p.picks.get(a), "call"), { event: "launch_sizing", role: "builder", rule: "risk_strong", rung: "strong", base: "default",
    files: 1, lines: 1700, declaredLines: 0, modules: 1, declaredModules: 0, outside: 0, risk: "guard", floor: "risk", picked: "harness", callId: "call", model: "p/mid" });
  for (const reason of [undefined, "tiny edit"]) {
    const low = { agent: "builder", model: "p/small", size: { files: ["scripts/big.py"] }, risk: ["guard"], reason };
    const r = choose(low, ROLES, new LadderState(), { cwd });
    assert.ok("code" in r && r.code === "model_below_floor");
  }
});

test("design and guard are both strong risks and both kept as probe tags", (t) => {
  const input = { agent: "builder", task: "x", risk: ["design", "guard"] };
  const p = plan(input, ROLES, new LadderState(), { cwd: repo(t) });
  assert.deepEqual([p.plans[0].rule, p.plans[0].probe, p.picks.get(input)?.written], ["risk_strong", ["design", "guard"], "p/mid"]);
});

test("the heavy floor keeps strong for a small task, and a one-entry list can serve a risk launch", (t) => {
  const cwd = repo(t);
  const input = { agent: "builder", size: { files: [] } };
  const p = plan(input, ROLES, new LadderState(), { cwd, tier: "heavy" });
  assert.deepEqual([p.plans[0].rule, p.plans[0].base, p.picks.get(input)?.written], ["small", "strong", "p/mid"]);
  const risky = { agent: "builder", risk: ["security"] };
  const q = plan(risky, { builder: listed("p/small") }, new LadderState(), { cwd });
  assert.deepEqual([q.picks.get(risky)?.strong, q.picks.get(risky)?.written], [true, "p/small"]);
});

test("prependProbe: one line with the tags, once; nothing without tags", () => {
  const out = prependProbe("review it", new Set(["guard", "parser"]));
  assert.ok(out.startsWith("[pi-foreman risk] guard, parser: probe for bypasses (alternate spellings, quoting and chaining, path tricks, races) and list each probe you ran.\n\nreview it"));
  assert.equal(prependProbe(out, new Set(["guard"])), out);
  assert.equal(prependProbe("x", new Set()), "x");
});

test("Declared type is exported for callers", () => {
  const d: Declared = { size: null, risk: null };
  assert.equal(d.size, null);
});

test("measure: a symlinked cwd still counts the components of three files (new files included)", (t) => {
  const root = repo(t);
  const links = fs.realpathSync(mkTestTmp("pf-sizing-link-"));
  t.after(() => rmTestTmp(links));
  const link = path.join(links, "lnk");
  fs.symlinkSync(root, link);
  put(root, "scripts/s.py", "x\n");
  const m = measure({ files: ["scripts/s.py", "config/new.json", "extensions/core-adapter/new.ts"] }, link, link);
  assert.deepEqual([m.modules, m.outside], [3, 0]);
});
