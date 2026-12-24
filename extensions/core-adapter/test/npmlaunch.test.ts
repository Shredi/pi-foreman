// How npm is found and started without a shell string (npmlaunch.ts): the argv elsewhere, the quoted cmd.exe line for a Windows batch file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { programLaunch, whichProgram } from "../npmlaunch.ts";

const env = { ComSpec: "C:\\Windows\\System32\\cmd.exe" };
const line = (args: string[], file = "C:\\Program Files\\nodejs\\npm.cmd") => programLaunch(file, args, env, "win32").args[3];

test("outside Windows, and for an .exe on Windows, the arguments pass as they are", () => {
  assert.deepEqual(programLaunch("npm", ["view", "x@>=1 <2"], {}, "linux"), { command: "npm", args: ["view", "x@>=1 <2"] });
  assert.deepEqual(programLaunch("C:\\bin\\mise.exe", ["a b"], env, "win32"), { command: "C:\\bin\\mise.exe", args: ["a b"] });
});

test("a Windows batch file runs through cmd.exe with one quoted line", () => {
  assert.deepEqual(programLaunch("C:\\Program Files\\nodejs\\npm.cmd", ["ci"], env, "win32"), {
    command: env.ComSpec, args: ["/d", "/s", "/c", '""C:\\Program Files\\nodejs\\npm.cmd" ci"'], windowsVerbatimArguments: true,
  });
  const npm = '""C:\\Program Files\\nodejs\\npm.cmd"';
  assert.equal(line(["view", "@scope/x@1.2.3", "--json"]), `${npm} view @scope/x@1.2.3 --json"`);
  assert.equal(line(["view", "x@>=1.0 <2 || ^3"]), `${npm} view "x@>=1.0 <2 || ^3""`, "redirections, pipes and carets are inert in quotes");
  assert.equal(line(["--prefix", "C:\\Users\\a b\\"]), `${npm} --prefix "C:\\Users\\a b\\\\""`, "a closing backslash cannot escape the quote");
  assert.equal(line([""]), `${npm} """`);
});

test("what acts inside cmd.exe quotes is refused, in an argument and in the path", () => {
  for (const bad of ['a"&calc', "%PATH%", "a!b!", "a\nb", "a\rb", "a\0b"]) assert.throws(() => line([bad]), /unsafe metacharacter/, JSON.stringify(bad));
  for (const bad of ["C:\\a&b\\npm.cmd", "C:\\%x%\\npm.cmd"]) assert.throws(() => line(["ci"], bad), /unsafe metacharacter/, bad);
});

test("the lookup takes any program name and searches the current directory first on Windows", () => {
  const seen: string[] = [];
  const io = { env: { Path: "C:\\tools", PATHEXT: ".CMD" }, fs: { isExecutable: (p: string) => (seen.push(p), p.includes("tools")) } };
  assert.match(whichProgram("mise", io, "win32")!, /tools.mise\.CMD$/);
  assert.equal(seen.length, 2);
});

test("an argument with = is quoted, because cmd.exe splits a batch file's arguments there; the worktree hook's line stays", () => {
  const npm = '""C:\\Program Files\\nodejs\\npm.cmd"';
  assert.equal(line(["view", "x@=1.0.0", "--prefix=C:\\a=b\\"]), `${npm} view "x@=1.0.0" "--prefix=C:\\a=b\\\\""`);
  assert.equal(line(["ci"]), `${npm} ci"`);
});

test("on Windows a name that already has a program extension is looked up as it is", () => {
  const find = (name: string) => whichProgram(name, { env: { Path: "tools", PATHEXT: ".EXE;.CMD" }, fs: { isExecutable: (p: string) => /tools.(NPM\.CMD|npm\.CMD)$/.test(p) } }, "win32");
  assert.match(find("NPM.CMD")!, /tools.NPM\.CMD$/);
  assert.match(find("npm")!, /tools.npm\.CMD$/);
});
