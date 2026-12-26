// No word makes the secret-path floor loop or grow without end. Nothing in the process can stop a synchronous loop, so the lines are evaluated in a child process with a time limit
// (`_gate-lines.ts`): a hang fails the test and names its line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { operandChecks } from "../secretoperand.ts";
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

/** Work that grows with the text takes 4 times as long for 4 times the text, work that grows with its square 16 times. */
const GROWTH = 8;
/** The best times of `small` and of a text 4 times as long, in turns: the ratio does not depend on how fast or how busy the machine is. */
function growth(t: { diagnostic(m: string): void }, small: number[], large: number[]): void {
  const [a, b] = [Math.min(...small), Math.min(...large)];
  t.diagnostic(`${a.toFixed(1)} ms, 4 times the text ${b.toFixed(1)} ms, ratio ${(b / a).toFixed(1)}`);
  assert.ok(b / a < GROWTH, `4 times the text takes ${(b / a).toFixed(1)} times as long (${a.toFixed(1)} and ${b.toFixed(1)} ms)`);
}
const SLOW: [name: string, n: number, line: (n: number) => string][] = [
  ["braces nested around a range", 8000, (n) => `cat {a,${"{x".repeat(n)}..1${"}".repeat(n)}}`],
  ["a long name that stands in a longer one at every character", 12_000, (n) => `cat "${"a".repeat(2 * n)}@${"a".repeat(n)}; $X b"`],
];
for (const [name, n, line] of SLOW) test(`the time grows with the text, not with its square: ${name}`, (t) => {
  const out = verdicts(Array.from({ length: 10 }, (_, i) => line(i % 2 ? 4 * n : n)), [["builder", "judge"]], 120_000);
  assert.deepEqual([...new Set(out.map((x) => x.v[0]))], ["judge danger-unclassified"]);
  // whole milliseconds: a time of 0 counts as 1
  const ms = (odd: number): number[] => out.filter((x) => x.i % 2 === odd).map((x) => Math.max(1, x.ms));
  growth(t, ms(0), ms(1));
});

test("the time grows with the text, not with its square: a long list as a redirect target in an outside folder", (t) => {
  // the look at the disk is a table here: only the work of the check itself counts
  const run = (n: number): number => {
    const word = `f=@${Array.from({ length: n }, (_, i) => `a${i}`).join(",")}`;
    const at = performance.now();
    operandChecks({ argv: [], cwd: "/wt" }, { cwd: "/wt", home: "/home/u", platform: "linux", resolver: () => null })(word, 0, { cwd: "/out", read: false, dup: false });
    return performance.now() - at;
  };
  const times = Array.from({ length: 10 }, (_, i) => run(i % 2 ? 20_000 : 5000));
  growth(t, times.filter((_, i) => i % 2 === 0), times.filter((_, i) => i % 2 === 1));
});

const LIST = (n: number, last = ""): string => `f=@${Array.from({ length: last ? n - 1 : n }, (_, i) => `a${i}`).join(",")}${last && `,${last}`}`;
test("a list of more than 64 names is left to the judge in a folder outside, one of 64 is not", () => {
  const cut = "judge danger-login-file";
  for (const use of [(w: string) => `cat < "${w}"`, (w: string) => `cat "${w}"`]) {
    const at = (n: number): string => `cd "$B/scratch"; ${use(LIST(n))}`;
    const [small, large, plain] = verdicts([at(64), at(65), use(LIST(65))], RUNS, 30_000);
    assert.deepEqual(small.v, RUNS.map(() => "allow default-read"), at(64));
    assert.deepEqual(large.v, RUNS.map(() => cut), at(65));
    // no folder in doubt: the list is read whole
    assert.deepEqual(plain.v, RUNS.map(() => "allow default-read"));
  }
});

test("a secret name behind the 64th name of a list stays refused", () => {
  const lines = ["../home/.ssh/id_x", "../home/.npmrc", "id_rsa", ".env", "x.pem"].flatMap((name) => [
    `cd ../out; cd $X; echo x > "${LIST(80, name)}"`, ...(name.includes("/") ? [`cd ../out; cat < "${LIST(80, name)}"`, `cd $X; cat "${LIST(80, name)}"`, `cat "${LIST(80, name)}"`] : []),
  ]);
  for (const { i, v } of verdicts(lines, RUNS, 30_000)) assert.deepEqual(v, RUNS.map(() => "block floor-secret-path"), lines[i].slice(-60));
});

test("a link without a secret name behind the 64th name of a list: refused in the known folder, left to the judge where the folder is not known", { skip: process.platform === "win32" && "no file links" }, () => {
  const [known, unknown, near] = verdicts([`cd ../out; cat "${LIST(80, "lk")}"`, `cd ../out; cd $X; cat "${LIST(80, "lk")}"`, `cd ../out; cd $X; cat "${LIST(64, "lk")}"`], RUNS, 30_000);
  assert.deepEqual(known.v, RUNS.map(() => "block floor-secret-path"));
  assert.deepEqual(unknown.v, RUNS.map(() => "judge danger-login-file"));
  assert.deepEqual(near.v, RUNS.map(() => "block floor-secret-path"));
});
