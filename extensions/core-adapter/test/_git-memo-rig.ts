// Shared fixtures for the Git memory tests.
import "./_hermetic-env.mjs";
import { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

export const TOP = ["rev-parse", "--show-toplevel"], COMMON = ["--no-optional-locks", "rev-parse", "--git-common-dir"];
export const SUPER = ["rev-parse", "--show-superproject-working-tree"], REMOTE = ["remote"];
export const HEAD = ["--no-optional-locks", "rev-parse", "--verify", "HEAD"], MERGE = ["rev-parse", "-q", "--verify", "MERGE_HEAD"];
export const ORIGIN = ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"];

export const base = fs.realpathSync.native(mkTestTmp("pf-git-memo-"));
const slots = globalThis as unknown as Record<symbol, unknown>;
const HIT = Symbol.for("pi-foreman.git-memo-hit");
const OFF = Symbol.for("pi-foreman.git-memo-off");
export let hits = 0;
slots[HIT] = () => {
  hits++;
};
after(() => {
  delete slots[HIT];
  rmTestTmp(base);
});
afterEach(() => {
  delete slots[OFF];
});

// A folder of the runner's own setup must not decide these tests: no relative or empty PATH entry, an own home without a git config.
process.env.PATH = (process.env.PATH ?? "").split(path.delimiter).filter((d) => path.isAbsolute(d)).map((d) => path.resolve(d)).join(path.delimiter);
// Clear inherited HOME spellings before setting HOME, so later env spreads cannot introduce a duplicate on Windows.
for (const k of Object.keys(process.env)) if (/^(GIT_(?!CONFIG_(COUNT|KEY_|VALUE_))|HOME$|XDG_CONFIG_HOME$)/i.test(k)) delete process.env[k];
export const home = path.join(base, "home");
fs.mkdirSync(home);
process.env.HOME = home;

export type Env = NodeJS.ProcessEnv;
export function withEnv(changes: Env): Env {
  const name = (k: string) => process.platform === "win32" ? k.toUpperCase() : k;
  const keys = new Set(Object.keys(changes).map(name));
  return Object.fromEntries([...Object.entries(process.env).filter(([k]) => !keys.has(name(k))), ...Object.entries(changes).filter(([, v]) => v !== undefined)]);
}
interface Answer { status: number | null; stdout: string; stderr: string }
let made = 0;

export const plain = (r: { status: number | null; stdout: Buffer; stderr: Buffer }): Answer => ({ status: r.status, stdout: String(r.stdout), stderr: String(r.stderr) });
/** Real git, past the memory. */
export const truth = (cwd: string, args: string[], env?: Env): Answer => plain(spawnSync("git", args, { cwd, env, input: "" }));
/** A git call that must work (setup and changes; writes are never remembered). */
export function git(cwd: string, ...args: string[]): string {
  const r = truth(cwd, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
/** Asks through the memory, compares with real git, and checks whether the answer came from memory. */
export function ask(from: "memory" | "git", cwd: string, args: string[], env?: Env): Answer {
  const before = hits;
  const got = plain(spawnSync("git", args, { cwd, env }));
  const label = `git ${args.join(" ")} in ${cwd}`;
  assert.equal(hits > before ? "memory" : "git", from, label);
  const n = hits;
  assert.deepEqual(got, truth(cwd, args, env), label);
  assert.equal(hits, n, "the comparison itself must start git");
  return got;
}
/** Two asks that must both start git. */
export function never(cwd: string, args: string[], env?: Env): void {
  ask("git", cwd, args, env);
  ask("git", cwd, args, env);
}
export function folder(name = "plain"): string {
  const d = path.join(base, `${name}-${++made}`);
  fs.mkdirSync(d);
  return d;
}
/** A repository on `main` with one commit. */
export function repo(): string {
  const d = folder("repo");
  git(d, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(d, "a.txt"), "a\n");
  git(d, "add", "a.txt");
  git(d, "commit", "-q", "-m", "one");
  return d;
}
export const commit = (d: string, m = "next"): string => git(d, "commit", "-q", "--allow-empty", "-m", m);
