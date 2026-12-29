// Child process of gate-secret-endless.test.ts: `node _gate-lines.ts <empty folder> <job file>`. It evaluates each line of the job (`$B` is the folder) on real files and writes one JSON
// line before and one after each evaluation, so that the parent, which ends it after a time limit, can name the line it hangs on. Nothing runs.
import * as fs from "node:fs";
import * as path from "node:path";
import { gateEvaluate } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";
import { workTimeMs } from "./_growth.ts";

const [given, job] = process.argv.slice(2);
const { lines, runs } = JSON.parse(fs.readFileSync(job, "utf8")) as { lines: string[]; runs: [role: string, mode: "judge" | "allow"][] };
const base = fs.realpathSync.native(given);
const p = (...a: string[]): string => path.join(base, ...a);
for (const d of ["home/.ssh", "wt/sub", "wt/my dir", "out", "scratch"]) fs.mkdirSync(p(d), { recursive: true });
for (const f of ["home/.ssh/id_x", "home/.npmrc", "wt/my dir/.env", "wt/my dir/notes.md", "wt/notes.md", "wt/sub/a.json"]) fs.writeFileSync(p(f), "x\n");
for (let i = 0; i < 16; i++) fs.mkdirSync(p(`folder-${i}`));
fs.symlinkSync(p("home/.ssh"), p("wt/keys"), process.platform === "win32" ? "junction" : "dir");
if (process.platform !== "win32") for (const at of ["wt/sub/lk", "out/lk"]) fs.symlinkSync(p("home/.ssh/id_x"), p(at));

const wt = p("wt");
const verdict = (line: string, role: string, unclassified: "judge" | "allow"): { v: string; reason: string } => {
  const child = role !== "foreman";
  const builder = role === "builder";
  const roots: GateRoots = { worktree: wt, scratch: [p("scratch")], install: [], roundFlow: [], handoffs: [], owned: [], tmp: [], tmpAccess: true, role, child, builder, ...(role === "reviewer" ? { roundReadOnly: true } : {}) };
  const env = (cwd: string) => ({ cwd, home: p("home"), agentDir: p("home/.pi/agent"), platform: process.platform, writeRoots: [wt], scratch: [p("scratch")], child, builder });
  const o = gateEvaluate("bash", { command: line }, wt, { unclassified, env, roots: () => roots });
  const how = !o.result ? (o.danger ? "judge" : "none") : "block" in o.result ? "block" : "ask" in o.result ? "ask" : "allow";
  return { v: [how, ...(o.result ? [o.result.rule] : []), ...(o.dangers ?? [])].join(" "), reason: o.result && "block" in o.result ? o.result.reason : "" };
};
for (const [i, line] of lines.entries()) {
  fs.writeSync(1, `${JSON.stringify({ i })}\n`);
  const at = workTimeMs();
  const answers = runs.map(([role, mode]) => verdict(line.replaceAll("$B", base.replaceAll("\\", "/")), role, mode));
  fs.writeSync(1, `${JSON.stringify({ i, v: answers.map((a) => a.v), reasons: answers.map((a) => a.reason), ms: workTimeMs() - at })}\n`);
}
