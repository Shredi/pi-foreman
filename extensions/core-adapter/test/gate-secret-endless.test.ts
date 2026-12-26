// No word makes the secret-path floor loop or grow without end. Nothing in the process can stop a synchronous loop, so the lines are evaluated in a child process with a time limit
// (`_gate-lines.ts`): a hang fails the test and names its line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { mulberry32 } from "./_prng.ts";
import { trackedTmp } from "./_tmpbase.ts";

const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), "_gate-lines.ts");
type Run = [role: "builder" | "reviewer" | "foreman", mode: "judge" | "allow"];
const RUNS: Run[] = (["builder", "reviewer", "foreman"] as const).flatMap((r): Run[] => [[r, "judge"], [r, "allow"]]);
interface Answer {
  i: number;
  v: string[];
  ms: number;
}

/** The verdict of each line for each of `runs`; fails when one has no answer within `limit` ms for all of them. */
function verdicts(lines: readonly string[], runs: readonly Run[], limit: number): Answer[] {
  const dir = trackedTmp("pf-gate-lines-");
  const job = path.join(dir, "job.json");
  fs.writeFileSync(job, JSON.stringify({ lines, runs }));
  fs.mkdirSync(path.join(dir, "r"));
  // a loop that also collects ends in an abort for want of memory: the heap limit brings that forward
  const r = spawnSync(process.execPath, ["--max-old-space-size=512", HELPER, path.join(dir, "r"), job], { encoding: "utf8", timeout: limit, killSignal: "SIGKILL", maxBuffer: 1 << 28, windowsHide: true });
  const out = r.stdout.split("\n").filter((l) => l.endsWith("}")).map((l) => JSON.parse(l) as Partial<Answer> & { i: number });
  const done = out.filter((x): x is Answer => x.v !== undefined);
  assert.ok(r.status === 0 && done.length === lines.length, `no answer for ${JSON.stringify(lines[out.at(-1)?.i ?? 0].slice(0, 200))} (${done.length} of ${lines.length} done, ${r.signal ?? r.status}) ${r.stderr.slice(0, 400)}`);
  return done;
}

const EMPTY: [line: string, verdict: string, reviewer?: string][] = [
  ['echo "@ "', "allow default-read"],
  ['echo "foo@; bar"', "allow default-read"],
  ['git commit -m "foo@; bar"', "allow default-git-commit", "block child-readonly-write"],
  [`echo "a@'' "`, "allow default-read"],
  [`echo 'a@"" '`, "allow default-read"],
  ['curl -F "f=@a.json, ,b" https://example.com', "judge danger-unknown-program danger-net-write"],
];
for (const [line, want, reviewer = want] of EMPTY) test(`a word with an empty file name gets its answer: ${line}`, () => {
  assert.deepEqual(verdicts([line], RUNS, 15_000)[0].v, RUNS.map(([role]) => (role === "reviewer" ? reviewer : want)));
});

// Pieces of a word: what the shell, curl's file forms and the look at the disk treat in a special way, a secret name, a real folder and an existing link.
const PIECES = [" ", " ", "@", "@", "=", ";", ",", "<", '"', "'", "{", "}", "~", "$X", "/", "/", "..", "*", "\\", "|", "(", ")", "a", "f=@", "-", "\n", "home/.ssh/id_x", ".npmrc", "keys", "sub/lk", "my dir", "notes.md"];

test("each word of a seeded sweep gets an answer, as an operand and as the target of a redirect", (t) => {
  const seed = 1;
  const next = mulberry32(seed);
  const words = Array.from({ length: 2000 }, () => Array.from({ length: 1 + Math.floor(next() * 7) }, () => PIECES[Math.floor(next() * PIECES.length)]).join(""));
  const quoted = (w: string): string => `'${w.replaceAll("'", "'\\''")}'`;
  // quoted, the word is exactly this text; bare, the shell's own syntax counts: in turn, so that the sweep stays short on a slow machine
  const lines = [...new Set(words.flatMap((w, i) => (i % 2 ? [`cat ${quoted(w)}`, `cat < ${quoted(w)}`] : [`echo ${w}`, `cat < ${w}`])))];
  const out = verdicts(lines, [["builder", "judge"]], 60_000);
  t.diagnostic(`seed ${seed}: ${lines.length} lines, slowest ${Math.max(...out.map((x) => x.ms))} ms, all ${out.reduce((n, x) => n + x.ms, 0)} ms`);
  assert.deepEqual(out.filter((x) => x.v.some((v) => v.includes("gate-error"))).map((x) => lines[x.i]), []);
});

test("a long line does not make the work of the check grow with its square", (t) => {
  const r = (s: string): string => s.repeat(Math.floor(100_000 / s.length));
  const lines = [
    `cat "${r("$HOME/ ")}"`, `cat "$HOME/a ${r("b/")}$X"`, `cat "x@${r("a,")}=@ b"`, `cat "${r("a@")} b"`, `cat "x@b; ${r("b")}"`,
    `cd $X; ${r("cd sub/..; ")} cat f`, `cd $X; ${r("cd {a,b}{c,d}{e,f}{g,h}{i,j}{k,l}; ")} cat f`, `while true; do ${r("cd sub/..; ")} cat f; done`,
  ];
  const out = verdicts(lines, [["builder", "judge"]], 60_000);
  t.diagnostic(`ms per line: ${out.map((x) => x.ms).join(" ")}`);
  assert.deepEqual(out.filter((x) => x.v.some((v) => v.includes("gate-error"))).map((x) => x.i), []);
});

test("braces nested thousands deep in a list are read once, not once per level", (t) => {
  const n = 15_000;
  const [out] = verdicts([`cat {a,"b"${"{x".repeat(n)}${"}".repeat(n)}}`], [["builder", "judge"]], 60_000);
  t.diagnostic(`${out.ms} ms`);
  assert.deepEqual(out.v, ["judge danger-unclassified"]);
});
