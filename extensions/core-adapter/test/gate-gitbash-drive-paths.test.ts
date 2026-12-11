// Git Bash drive spellings (`/c/x`, `/mnt/c/x`, `/cygdrive/c/x`) in a child's writes, on win32 (gate.ts `childDenied`, pathnorm.ts `toolPath`):
// Pi's file tools read the spelling as drive C (the path goes through `toolPathInput`); a shell word and the copy and move tools keep it as the folder `c`
// (bash runs with MSYS_NO_PATHCONV=1, so a native program writes `<drive>:\c\x`). The refusal then adds one conditional hint with the `C:/x` spelling.
// The platform is passed to the gate, so the tests run on every OS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";

const wt = "C:\\wt";
const home = "C:\\Users\\u";
const agentDir = "C:\\Users\\u\\.pi\\agent";
const roots = (): GateRoots => ({ worktree: wt, scratch: ["C:\\tmp\\pi-foreman-scratch\\mine"], tmp: [], scratchBase: "C:\\tmp\\pi-foreman-scratch", owned: [], install: [], roundFlow: [], handoffs: [], child: true, role: "builder", tmpAccess: false, childHandoff: "C:\\Users\\u\\handoffs\\h1", agentDir });
type Res = { block?: boolean; rule?: string; reason?: string } | undefined;
const on = (platform: string, cwd: string, tool: string, input: Record<string, unknown>): Res =>
  gateEvaluate(tool, input, cwd, { env: (c) => baseFloorEnv(c, { child: true, home, agentDir, platform } as never), roots: () => roots() }).result as Res;
const call = (tool: string, input: Record<string, unknown>): Res => on("win32", wt, tool, input);

const WAY_OUT = "For another worktree, the foreman launches a child with cwd set to it.";
const HINT = /If `\/c\/\.\.\.` meant drive C/;

test("file tools read /c/wt, /mnt/c/wt and /cygdrive/c/wt as drive C: write and edit inside the worktree are not refused", () => {
  for (const p of ["/c/wt/f", "/mnt/c/wt/f", "/cygdrive/c/wt/f"]) {
    assert.notEqual(call("write", { path: p, content: "x" })?.rule, "child-write-outside", `write ${p}`);
    assert.notEqual(call("edit", { path: p, oldText: "a", newText: "b" })?.rule, "child-write-outside", `edit ${p}`);
    assert.equal(call("write", { path: p, content: "x" })?.block, undefined, `write ${p}`);
  }
});

test("a file tool write to /c/other/f is refused as outside, with no drive hint", () => {
  const r = call("write", { path: "/c/other/f", content: "x" });
  assert.equal(r?.rule, "child-write-outside");
  assert.doesNotMatch(r?.reason ?? "", HINT);
  assert.match(r?.reason ?? "", /Refused: C:\\other\\f,/);
});

test("today's verdict for shell words and foreman_copy: /c/wt/... is the folder c, refused (hint, drive spelling named)", () => {
  const sh = call("bash", { command: "echo x > /c/wt/f" });
  assert.equal(sh?.rule, "child-write-outside");
  const cp = call("foreman_copy", { src: "C:\\wt\\a", dst: "/c/wt/b" });
  assert.equal(cp?.rule, "child-write-outside");
});

test("hint: bash redirect, cp, touch, tee and foreman_copy to /c/other/f are refused and the hint names C:/other/f", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["bash", { command: "echo x > /c/other/f" }],
    ["bash", { command: "cp a /c/other/f" }],
    ["bash", { command: "touch /c/other/f" }],
    ["bash", { command: "echo x | tee /c/other/f" }],
    ["foreman_copy", { src: "C:\\wt\\a", dst: "/c/other/f" }],
  ];
  for (const [tool, input] of cases) {
    const r = call(tool, input);
    const what = `${tool} ${JSON.stringify(input)}`;
    assert.equal(r?.rule, "child-write-outside", what);
    assert.match(r?.reason ?? "", HINT, what);
    assert.match(r?.reason ?? "", /write the path as `C:\/other\/f`/, what);
    assert.equal((r?.reason ?? "").split(WAY_OUT).length - 1, 1, `way out once: ${what}`);
    const i = (r?.reason ?? "").indexOf("meant drive");
    assert.ok(i > (r?.reason ?? "").indexOf("Refused:") && i < (r?.reason ?? "").indexOf("Sanctioned targets"), `hint between the refusal and the sanctioned targets: ${what}`);
  }
});

test("hint: the resolved target C:\\c\\other\\f becomes C:/other/f (exact sentence)", () => {
  const r = call("bash", { command: "echo x > /c/other/f" });
  assert.match(r?.reason ?? "", /Refused: C:\\c\\other\\f, which is outside every write root of this child \(.*?\)\. If `\/c\/\.\.\.` meant drive C, the gate reads it as the folder `C:\\c`; write the path as `C:\/other\/f`\. Sanctioned targets:/);
});

test("no hint: a drive path written as C:/other/f, a write of a longer folder name, and the same text on linux", () => {
  const drive = call("bash", { command: "echo x > C:/other/f" });
  assert.equal(drive?.rule, "child-write-outside");
  assert.doesNotMatch(drive?.reason ?? "", HINT);
  const longer = call("bash", { command: "echo x > /cc/other/f" });
  assert.equal(longer?.rule, "child-write-outside");
  assert.doesNotMatch(longer?.reason ?? "", HINT);
  const lin = on("linux", "/work/wt", "bash", { command: "echo x > /c/other/f" });
  assert.equal(lin?.rule, "child-write-outside");
  assert.doesNotMatch(lin?.reason ?? "", HINT);
});
