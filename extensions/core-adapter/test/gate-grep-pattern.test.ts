// The `pattern` of the `grep` tool is search text: the secret-path floor does not read it as a path, and the call gets the answer it gets for a harmless word.
// Every field that chooses files keeps the floor: the path fields and `glob` of `grep`, the `pattern` of `find`, and the file words of shell and PowerShell searches.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { createGrepTool } from "@earendil-works/pi-coding-agent";
import { gateEvaluate, type GateOutcome } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";
import { posix } from "./_platform.ts";
import { trackedTmp } from "./_tmpbase.ts";

const ROLES = ["foreman", "builder", "reviewer"] as const;
type Role = (typeof ROLES)[number];

/** Search words the secret names match when they are read as a path. */
const secretWords = (key: string): string[] => [
  String.raw`process\.env`, String.raw`\.npmrc`, String.raw`mask\.key`, ".env", "config/credentials", "~/.ssh/id_x", key, String.raw`C:\other\.ssh\id_x`,
];

/** The gate of a session in `<base>/wt` with its home in `<base>/home`. */
function gateAt(base: string, platform: NodeJS.Platform, role: Role) {
  const p = platform === "win32" ? path.win32 : path.posix;
  const cwd = p.join(base, "wt");
  const child = role !== "foreman";
  const builder = role === "builder";
  const readOnly = role === "reviewer";
  const roots: GateRoots = {
    worktree: cwd, scratch: [], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], child, builder, role, tmpAccess: false, ...(readOnly ? { roundReadOnly: true } : {}),
  };
  const env = (at: string) => ({ cwd: at, home: p.join(base, "home"), platform, writeRoots: [cwd], scratch: [], child, builder, ...(readOnly ? { readOnlyChild: true } : {}) });
  return (tool: string, input: Record<string, unknown>): GateOutcome => gateEvaluate(tool, input, cwd, { env, roots: () => roots, unclassified: "judge" });
}

const verdict = ({ result, danger }: GateOutcome): string => {
  if (!result) return danger ? `judge:${danger.name}` : "none";
  return `${"block" in result ? "block" : "ask" in result ? "ask" : "allow"}:${result.rule}`;
};
const FLOOR = "block:floor-secret-path";

/** Real files: a secret in the project, a key in the home and a plain note. */
function rig() {
  const base = fs.realpathSync.native(trackedTmp("pf-grep-pattern-"));
  const cwd = path.join(base, "wt");
  const key = path.join(base, "home", ".ssh", "id_x");
  const secret = path.join(cwd, ".env");
  for (const dir of [cwd, path.dirname(key)]) fs.mkdirSync(dir, { recursive: true });
  for (const file of [secret, key, path.join(cwd, "notes.md")]) fs.writeFileSync(file, "x\n");
  return { cwd, key, secret, gates: ROLES.map((role) => ({ role, gate: gateAt(base, process.platform, role) })) };
}

// the paths are fixed strings, nothing is created; posix paths have no meaning on a Windows host
for (const platform of posix ? (["linux", "win32"] as const) : (["win32"] as const)) {
  for (const role of ROLES) {
    test(`grep: a secret-looking pattern gets the outcome of a harmless one (${platform}, ${role})`, async (t) => {
      const p = platform === "win32" ? path.win32 : path.posix;
      const base = platform === "win32" ? "C:\\project" : "/project";
      const gate = gateAt(base, platform, role);
      for (const [where, input] of [["inside", { path: p.join(base, "wt", "src") }], ["outside", { path: p.join(base, "outside") }], ["cwd", {}]] as const) {
        const harmless = gate("grep", { ...input, pattern: "x" });
        if (where === "outside") assert.notEqual(verdict(harmless), "allow:path-read-worktree");
        else assert.equal(verdict(harmless), "allow:path-read-worktree");
        for (const pattern of ["process.env", ...secretWords(p.join(base, "home", ".ssh", "id_x"))]) {
          await t.test(`${where}: ${pattern}`, () => assert.deepEqual(gate("grep", { ...input, pattern }), harmless));
        }
      }
    });
  }
}

for (const field of ["path", "file_path", "filePath", "glob"]) {
  test(`grep: ${field} naming a secret is refused beside every pattern`, () => {
    const { key, gates } = rig();
    for (const { role, gate } of gates) {
      for (const pattern of ["x", "process.env", ...secretWords(key)]) {
        for (const target of [".env", key]) assert.equal(verdict(gate("grep", { pattern, [field]: target })), FLOOR, `${role}: ${pattern} in ${target}`);
      }
    }
  });
}

for (const field of ["path", "file_path", "filePath"]) {
  test(`grep: ${field} naming a link to a secret is refused beside every pattern`, (t) => {
    const { cwd, key, gates } = rig();
    try {
      fs.symlinkSync(key, path.join(cwd, "note.txt"), "file");
    } catch {
      return t.skip("this system refuses file links");
    }
    for (const { role, gate } of gates) {
      for (const pattern of ["x", "process.env", ...secretWords(key)]) assert.equal(verdict(gate("grep", { pattern, [field]: "note.txt" })), FLOOR, `${role}: ${pattern}`);
    }
  });
}

test("a secret-looking pattern stays refused for find and every other path tool", () => {
  const { key, gates } = rig();
  for (const { role, gate } of gates) {
    for (const tool of ["find", "read", "write", "edit", "ls", "foreman_move", "foreman_copy"]) {
      const input = tool.startsWith("foreman_") ? { src: "notes.md", dst: "out.md" } : { path: tool === "find" || tool === "ls" ? "." : "notes.md" };
      assert.notEqual(verdict(gate(tool, { ...input, pattern: "x" })), FLOOR, `${role}: ${tool} with a harmless pattern`);
      for (const pattern of secretWords(key)) assert.equal(verdict(gate(tool, { ...input, pattern })), FLOOR, `${role}: ${tool} ${pattern}`);
    }
  }
});

test("grep: the name of an existing secret file is fine as the pattern and refused as the path", () => {
  const { secret, gates } = rig();
  for (const { role, gate } of gates) {
    for (const pattern of [".env", secret]) {
      assert.equal(verdict(gate("grep", { pattern, path: "notes.md" })), "allow:path-read-worktree", `${role}: ${pattern}`);
      assert.equal(verdict(gate("grep", { pattern, path: pattern })), FLOOR, `${role}: ${pattern} as the path`);
    }
  }
});

// shell and PowerShell lines have no field for the search word: these verdicts are the ones from before the `grep` tool's pattern was left out
test("shell and PowerShell searches keep their verdicts", async (t) => {
  const { gates } = rig();
  const read = "allow:default-read";
  const pins: [tool: string, command: string, expected: string][] = [
    ["bash", String.raw`grep -n '\.npmrc' notes.md`, read],
    ["bash", String.raw`rg -n '\.npmrc' src`, read],
    ["bash", String.raw`grep -e '\.npmrc' notes.md`, read],
    ["bash", String.raw`grep -rne '\.npmrc' src`, read],
    ["bash", "grep -rne '~/.ssh/id_x' src", "judge:danger-unclassified"],
    ["bash", "grep -f .env notes.md", FLOOR],
    ["bash", "grep --file .env notes.md", FLOOR],
    ["bash", "grep --file=.env notes.md", FLOOR],
    ["bash", "grep -nf .env notes.md", FLOOR],
    ["bash", "rg -f .env src", FLOOR],
    ["bash", "grep x .env", FLOOR],
    ["bash", "grep -e x .env", FLOOR],
    ["bash", "rg --files -g .env", FLOOR],
    ["bash", "rg --files .env", FLOOR],
    ["bash", String.raw`git grep -n '\.npmrc'`, FLOOR],
    ["bash", "git grep credentials", "allow:default-git-read"],
    ["bash", String.raw`git log -S'\.npmrc'`, FLOOR],
    ["bash", String.raw`git log -S '\.npmrc' -- src`, FLOOR],
    ["bash", String.raw`git diff -G '\.npmrc'`, FLOOR],
    ["bash", String.raw`ag '\.npmrc' src`, FLOOR],
    ["bash", String.raw`ack '\.npmrc' src`, FLOOR],
    ["bash", String.raw`zgrep '\.npmrc' a`, FLOOR],
    ["bash", String.raw`find . -name '*.ts' -exec grep '\.npmrc' {} +`, FLOOR],
    ["powershell", String.raw`Select-String -Pattern '\.npmrc' notes.md`, FLOOR],
    ["powershell", "Select-String -Pattern credentials notes.md", FLOOR],
    ["powershell", "Select-String -Path .env -Pattern x", FLOOR],
    ["powershell", "Select-String -Path notes.md -Pattern 'credentials'", FLOOR],
    ["powershell", String.raw`Select-String '\.npmrc' notes.md`, FLOOR],
    ["powershell", "Select-String x .env", FLOOR],
    ["powershell", "sls credentials notes.md", FLOOR],
    ["powershell", "grep credentials notes.md", FLOOR],
    ["powershell", "rg credentials notes.md", FLOOR],
    ["powershell", "findstr credentials notes.md", FLOOR],
  ];
  for (const [tool, command, expected] of pins) {
    await t.test(`${tool}: ${command}`, () => {
      for (const { role, gate } of gates) assert.equal(verdict(gate(tool, { command })), expected, role);
    });
  }
});

// The fact the exception rests on: Pi hands the pattern to rg as text, never as a file, an option or a pattern file.
test("Pi's grep tool reads a file name and an option-looking pattern as text", async (t) => {
  if (spawnSync("rg", ["--version"]).status !== 0) return t.skip("rg is not on PATH, and the tool would try to download it");
  const { cwd } = rig();
  fs.writeFileSync(path.join(cwd, "words.txt"), "needle\n");
  fs.writeFileSync(path.join(cwd, "notes.md"), "see words.txt\nuse -fwords.txt\na needle\n");
  const grep = createGrepTool(cwd);
  const found = async (pattern: string): Promise<string[]> => {
    const { content } = await grep.execute("call", { pattern });
    return content.flatMap((part) => (part.type === "text" ? part.text.split(/\r?\n/) : [])).filter(Boolean);
  };
  // read as a file or a pattern file, `words.txt` would find the lines with "needle"
  assert.deepEqual(await found("words.txt"), ["notes.md:1: see words.txt", "notes.md:2: use -fwords.txt"]);
  assert.deepEqual(await found("-fwords.txt"), ["notes.md:2: use -fwords.txt"]);
});
