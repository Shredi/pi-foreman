import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { main } from "../parity-cli.ts";
import { parityDir, recordFlag } from "../parityflag.mjs";

function run(argv: string[], dir: string, now = new Date(2026, 11, 6, 12)) {
  let o = "";
  let e = "";
  return main(argv, (s) => (o += s), (s) => (e += s), () => ({ agentDir: dir, now })).then((code) => ({ code, o, e }));
}
const made: string[] = [];
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "parity-cli-"));
  made.push(d);
  return d;
};

test("on writes until = today + 120 days by default, dirs 0700", async () => {
  const d = tmp();
  const r = await run(["record", "on"], d);
  assert.equal(r.code, 0);
  assert.match(fs.readFileSync(path.join(parityDir(d), "record.on"), "utf8"), /^until=2027-04-05\n/);
  if (process.platform !== "win32") assert.equal(fs.statSync(parityDir(d)).mode & 0o777, 0o700);
  assert.equal(recordFlag(d, new Date(2026, 11, 6)).on, true);
});
test("on --days N, bad values refused", async () => {
  const d = tmp();
  assert.equal((await run(["record", "on", "--days", "3"], d)).code, 0);
  assert.match(fs.readFileSync(path.join(parityDir(d), "record.on"), "utf8"), /^until=2026-12-09\n/);
  for (const bad of [["--days"], ["--days", "0"], ["--days", "3651"], ["--days", "x"], ["--x"]]) assert.equal((await run(["record", "on", ...bad], d)).code, 2);
});
test("off removes the file, absent is fine; status reports", async () => {
  const d = tmp();
  assert.match((await run(["record", "status"], d)).o, /parity recording: off/);
  await run(["record", "on"], d);
  assert.match((await run(["record", "status"], d)).o, /on until 2027-04-05/);
  assert.equal((await run(["record", "off"], d)).code, 0);
  assert.equal(fs.existsSync(path.join(parityDir(d), "record.on")), false);
  assert.equal((await run(["record", "off"], d)).code, 0);
});
test("usage errors exit 2", async () => {
  const d = tmp();
  for (const a of [[], ["record"], ["record", "bogus"], ["x", "on"], ["record", "off", "extra"]]) assert.equal((await run(a, d)).code, 2);
});
test("launchers route parity to parity-cli.ts", () => {
  const root = path.join(import.meta.dirname, "..", "..", "..", "bin");
  for (const f of ["foreman", "foreman.cmd", "foreman.ps1"]) assert.match(fs.readFileSync(path.join(root, f), "utf8"), /parity-cli\.ts/, f);
});
test("a parity dir that is a symlink into a git work tree is refused", { skip: process.platform === "win32" }, async () => {
  const d = tmp();
  const repo = path.join(d, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  const agent = path.join(d, "agent");
  fs.mkdirSync(path.join(agent, "pi-foreman", "state"), { recursive: true });
  fs.symlinkSync(repo, parityDir(agent));
  const r = await run(["record", "on"], agent);
  assert.equal(r.code, 1);
  assert.match(r.e, /git work tree/);
  assert.equal(fs.existsSync(path.join(repo, "record.on")), false);
  // a dir below a symlink that does not exist yet
  const agent2 = path.join(d, "agent2");
  fs.mkdirSync(path.join(agent2, "pi-foreman"), { recursive: true });
  fs.symlinkSync(repo, path.join(agent2, "pi-foreman", "state"));
  assert.equal((await run(["record", "on"], agent2)).code, 1);
});
test("logHookError writes nothing through a symlink into a git work tree", { skip: process.platform === "win32" }, async () => {
  const { logHookError } = await import("../parityflag.mjs");
  const d = tmp();
  const repo = path.join(d, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  const link = path.join(d, "link");
  fs.symlinkSync(repo, link);
  logHookError(link, "m", "boom");
  assert.equal(fs.existsSync(path.join(repo, "hook-errors.log")), false);
});

test("status --module and replay --module refuse an unsafe module name without reading", async () => {
  const d = tmp();
  for (const argv of [["status", "--module", "../x"], ["status", "--module", "a/b"], ["replay", "--module", "../x"], ["replay", "--module", "a b"]]) {
    const r = await run(argv, d);
    assert.notEqual(r.code, 0, argv.join(" "));
    assert.match(r.e, /\S/);
    assert.equal(r.o, "");
  }
});
