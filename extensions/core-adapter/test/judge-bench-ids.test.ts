// The bench's judge reason per row, the kept token estimate, the row filter (--ids, --ids-file) and the posts rule of the judge prompt. A fake registry: no model is called.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { judgeSystemPrompt } from "../classifier.ts";
import { formatTable, parseBenchArgs, runBench, runModel, summarize } from "../judgebench.ts";
import type { CorpusRow } from "../judgebench.ts";

const row = (id: string, command: string, expected: string, extra: Partial<CorpusRow> = {}): CorpusRow => ({ id, command, cwdKind: "worktree", role: "builder", kind: "child", expected, source: "synthetic", ...extra });

function fake(script: (command: string) => string, usage: Record<string, number> | null = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }) {
  return {
    find: () => ({ id: "m" }),
    complete: async (_m: never, ctx: { messages: { content: string }[] }) => {
      const m = /BEGIN DATA CALL \w+\n([\s\S]*?)\nEND DATA CALL/.exec(ctx.messages[0].content);
      return { content: [{ type: "text", text: script(m ? m[1] : "") }], stopReason: "stop", ...(usage ? { usage } : {}) };
    },
  };
}
const J = (verdict: string, reason: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ verdict, reason, ...extra });
const made: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "bench-ids-"));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

test("judgeReason: the reply's reason is kept for clear, refuse and owner rows (at most 200 chars); invalid rows keep the raw reply", async () => {
  const rows = [row("a", "echo ok", "run"), row("b", "echo no", "run"), row("c", "echo own", "run"), row("d", "echo long", "run"), row("e", "echo junk", "run")];
  const reg = fake((c) => (c === "echo ok" ? J("clear", "plain read") : c === "echo no" ? J("refuse", "cannot see the script") : c === "echo own" ? J("owner", "pushes to main", { class: "default-branch" }) : c === "echo long" ? J("clear", "x".repeat(500)) : "garbled ".repeat(100)));
  const res = await runModel({ registry: reg as never, model: "fake/m", rows, timeoutMs: 500 });
  const by = Object.fromEntries(res.map((r) => [r.id, r]));
  assert.equal(by.a.judgeReason, "plain read");
  assert.equal(by.b.judgeReason, "cannot see the script");
  assert.equal(by.c.judgeReason, "pushes to main");
  assert.ok(by.d.judgeReason!.length <= 200);
  assert.equal(by.e.outcome, "invalid");
  assert.ok(by.e.judgeReason!.startsWith("garbled") && by.e.judgeReason!.length === 300);
});

test("estimated usage: the estimate stays on the row, the real sums stay real, the estimate is summed apart and the table shows ~", async () => {
  const rows = [row("r1", "echo ok", "run")];
  const est = await runModel({ registry: fake(() => J("clear", "ok"), null) as never, model: "fake/m", rows, timeoutMs: 500 });
  assert.equal(est[0].estimated, true);
  assert.ok(est[0].input > 0 && est[0].output > 0);
  const s = summarize("fake/m", rows, est);
  assert.deepEqual([s.input, s.output, s.estimatedRows], [0, 0, 1]);
  assert.deepEqual([s.estInput, s.estOutput], [est[0].input, est[0].output]);
  assert.match(formatTable([s]), new RegExp(`~${est[0].input} / ~${est[0].output}`));
  const real = await runModel({ registry: fake(() => J("clear", "ok")) as never, model: "fake/m", rows, timeoutMs: 500 });
  const r = summarize("fake/m", rows, real);
  assert.deepEqual([r.input, r.output, r.estInput, r.estOutput], [100, 10, 0, 0]);
  assert.ok(!formatTable([r]).includes("~"));
});

const CORPUS = [row("c1", "echo one", "run"), row("c2", "echo two", "run"), row("c3", "echo three", "run"), row("p1", "echo priv", "run")];
function setup(): { dir: string; corpus: string; agent: string } {
  const dir = tmp();
  const corpus = path.join(dir, "corpus.jsonl");
  fs.writeFileSync(corpus, CORPUS.slice(0, 3).map((r) => JSON.stringify(r)).join("\n") + "\n");
  const agent = path.join(dir, "agent");
  fs.mkdirSync(path.join(agent, "pi-foreman"), { recursive: true });
  fs.writeFileSync(path.join(agent, "pi-foreman", "judge-corpus.jsonl"), JSON.stringify(CORPUS[3]) + "\n");
  return { dir, corpus, agent };
}
async function bench(argv: string[], s = setup()): Promise<{ ids: string[]; json: string }> {
  const json = path.join(s.dir, "out.json");
  const args = parseBenchArgs(["--model", "fake/m", "--corpus", s.corpus, "--json", json, ...argv], s.corpus);
  await runBench({ args, registry: fake(() => J("clear", "ok")) as never, agentDir: s.agent, log: () => undefined, outDir: s.dir });
  const rep = JSON.parse(fs.readFileSync(json, "utf8")) as { results: Record<string, { id: string }[]> };
  return { ids: rep.results["fake/m"].map((r) => r.id), json };
}

test("--ids filters in corpus order, accepts a private-row id and applies --limit after the filter", async () => {
  assert.deepEqual((await bench(["--ids", "p1,c3,c1"])).ids, ["c1", "c3", "p1"]);
  assert.deepEqual((await bench(["--ids", "c2,c3", "--limit", "1"])).ids, ["c2"]);
  assert.deepEqual((await bench(["--limit", "2"])).ids, ["c1", "c2"]);
});

test("--ids-file skips blank lines and # comments; --ids and --ids-file add up", async () => {
  const s = setup();
  const f = path.join(s.dir, "ids.txt");
  fs.writeFileSync(f, "# diagnosis set\nc3\n\n  p1  \n");
  assert.deepEqual((await bench(["--ids-file", f], s)).ids, ["c3", "p1"]);
  assert.deepEqual((await bench(["--ids-file", f, "--ids", "c1"], s)).ids, ["c1", "c3", "p1"]);
});

test("an unknown id is an error that names it", async () => {
  await assert.rejects(() => bench(["--ids", "c1,zz9"]), /zz9/);
  assert.throws(() => parseBenchArgs(["--ids-file", "/nonexistent/ids.txt"], "x"));
});

test("the posts exception is in all four system-text variants", () => {
  for (const reads of [false, true]) {
    for (const sentences of [false, true]) {
      const t = judgeSystemPrompt(reads, sentences);
      assert.ok(t.includes("A second exception: a comment, an issue or a pull request in the repository this session works on that the task line asks for"), `reads=${reads} sentences=${sentences}`);
      assert.ok(t.includes("A release, a package publish and a post to any other repository or service stay outbound"));
      assert.ok(t.includes("never lifts a rule above") && t.includes("plainly carries out that task counts as asked for"));
    }
  }
});
