import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { WatchSnapshot } from "../prwatch.ts";
import type { PrKey } from "../prhost.ts";
import type { SafeOpOutcome } from "../safeops.ts";
import { GIT_HOUSEKEEPING_OFF } from "./_git-housekeeping.mjs";

const SCRIPT = path.resolve(import.meta.dirname, "..", "..", "..", "scripts", "foreman_close.py");
const PY = process.env.PI_FOREMAN_PYTHON || (process.platform === "win32" ? "python" : "python3");
const K: PrKey = { host: "github.com", repo: "acme/app", n: 7 };
const snap = (state: WatchSnapshot["state"] = "open"): WatchSnapshot => ({ state, mergeable: "mergeable", head: "abcdef0123456789", base: "main", updatedAt: "t0", runs: [] });

const cleanEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_CONFIG_")));
const EMPTY_GITCONFIG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pf-gitcfg-")), "gitconfig");
fs.writeFileSync(EMPTY_GITCONFIG, "");
// cleanEnv drops the preload's git housekeeping settings; the template is committed and then copied, so they are set again here (see _hermetic-env.mjs).
const NO_HOUSEKEEPING = Object.fromEntries([["GIT_CONFIG_COUNT", String(GIT_HOUSEKEEPING_OFF.length)], ...GIT_HOUSEKEEPING_OFF.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])]);
const run = (cmd: string, args: string[], cwd: string): string => execFileSync(cmd, args, { cwd, encoding: "utf8", env: { ...cleanEnv(), ...NO_HOUSEKEEPING, GIT_CONFIG_GLOBAL: EMPTY_GITCONFIG, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
const git = (cwd: string, ...args: string[]): string => run("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], cwd);
const py = (args: string[]): Promise<string> => new Promise((resolve) => execFile(PY, ["-E", "-s", SCRIPT, ...args], { encoding: "utf8", env: { ...cleanEnv(), GIT_CONFIG_GLOBAL: EMPTY_GITCONFIG } }, (_err, stdout) => resolve(String(stdout))));
const ran = (result: Record<string, unknown>): SafeOpOutcome => ({ kind: "ran", result });

/** main checkout `repo`, the round's worktree `wt` on branch `feat` (the session's cwd) whose commit was squash-merged into main. */
function buildTemplate() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-merged-cleanup-tpl-")));
  const state = path.join(root, "agent", "pi-foreman", "state");
  fs.mkdirSync(state, { recursive: true });
  const origin = path.join(root, "origin.git");
  run("git", ["init", "-q", "--bare", "-b", "main", origin], root);
  const repo = path.join(root, "repo");
  run("git", ["clone", "-q", origin, repo], root);
  git(repo, "checkout", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README"), "x\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".workflow/\n*.env\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "push", "-q", "-u", "origin", "main");
  const wt = path.join(root, "repo.worktrees", "feat");
  git(repo, "worktree", "add", "-q", "-b", "feat", wt);
  fs.writeFileSync(path.join(wt, "f.txt"), "feature\n");
  git(wt, "add", "f.txt");
  git(wt, "commit", "-q", "-m", "feature");
  const tip = git(wt, "rev-parse", "HEAD");
  git(repo, "merge", "--squash", "feat");
  git(repo, "commit", "-q", "-m", "feature (squash)");
  git(repo, "push", "-q", "origin", "main");
  fs.mkdirSync(path.join(wt, ".workflow"), { recursive: true });
  fs.writeFileSync(path.join(wt, ".workflow", "LEDGER-x.md"), "# ledger\n");
  return { root, tip };
}

// One template repository per test file (built on first use); each test gets a copy, so the git calls are spent once.
let template: ReturnType<typeof buildTemplate> | null = null;
process.on("exit", () => {
  if (template) fs.rmSync(template.root, { recursive: true, force: true });
});

/** Native and forward-slash path spellings in Git output (Windows git writes `C:/x`). */
const spellings = (p: string, sep: string): string[] => [...new Set([p, p.split(sep).join("/")])];
// Git config doubles backslashes. Match that spelling first, with matching source and target slots.
const gitFileSpellings = (p: string, sep: string): string[] => sep === "\\"
  ? [p.replaceAll("\\", "\\\\"), p, p.split(sep).join("/")]
  : spellings(p, sep);
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `text` with `from` replaced by `to` in each spelling, the replacement in the matching spelling (case-insensitive on Windows: drive letter). */
function rewriteRoot(text: string, from: string, to: string, sep: string = path.sep, ci: boolean = process.platform === "win32"): string {
  const alternatives = gitFileSpellings(from, sep).map((s) => `(${escapeRe(s)})`).join("|");
  const target = gitFileSpellings(to, sep);
  return text.replace(new RegExp(alternatives, ci ? "gi" : "g"), (_match: string, ...groups: unknown[]) =>
    target[groups.findIndex((g) => typeof g === "string")]);
}

/** Rewrites a copied git link file. The copy keeps the template's attributes: git for Windows marks a worktree's `.git` file hidden, and a truncating open (`w`) of such an existing file fails with EPERM, so the file is removed and written new. */
const writeLinkFile = (f: string, text: string): void => {
  fs.rmSync(f, { force: true });
  fs.writeFileSync(f, text);
};

/** A copy of the template repository (the absolute paths in the copied git files rewritten, no git call), or a `lite` world: the directories only, for a test that uses the fake self-finish. */
function world(lite = false) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-merged-cleanup-")));
  const repo = path.join(root, "repo");
  const wt = path.join(root, "repo.worktrees", "feat");
  let tip = "0".repeat(40);
  if (lite) fs.mkdirSync(path.join(wt, ".workflow"), { recursive: true });
  else {
    template ??= buildTemplate();
    fs.cpSync(template.root, root, { recursive: true, preserveTimestamps: true });
    for (const f of [path.join(repo, ".git", "config"), path.join(repo, ".git", "worktrees", "feat", "gitdir"), path.join(wt, ".git")]) {
      const text = rewriteRoot(fs.readFileSync(f, "utf8"), template.root, root);
      for (const s of gitFileSpellings(template.root, path.sep)) {
        const hit = process.platform === "win32" ? text.toLowerCase().includes(s.toLowerCase()) : text.includes(s);
        assert.ok(!hit, `${f} still points at the template (${s})`);
      }
      writeLinkFile(f, text);
    }
    tip = template.tip;
  }
  const state = path.join(root, "agent", "pi-foreman", "state");
  fs.mkdirSync(state, { recursive: true });
  const handoff = path.join(root, "handoffs", "20261102-120000-demo");
  fs.mkdirSync(handoff, { recursive: true });
  return { root, state, repo, wt, tip, handoff, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
type World = ReturnType<typeof world>;

export { K, snap, git, py, ran, world, rewriteRoot, writeLinkFile, spellings };
export type { World };
