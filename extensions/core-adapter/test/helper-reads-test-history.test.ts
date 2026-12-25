// A helper child reads the whole `<state>/test-history` folder (selfmod.ts testHistoryReadable) and still cannot write it; the gate log and traces stay closed.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gateDecide, type GateResult } from "../gate.ts";
import { pathSelfmod } from "../selfmod.ts";
import type { GateRoots } from "../pathrules.ts";
import type { FloorEnv } from "../floors.ts";
import { posixOnly } from "./_platform.ts";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-helper-reads-")));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
const wt = path.join(base, "wt");
const agent = path.join(base, "agent");
const state = path.join(agent, "pi-foreman", "state");
const hist = path.join(state, "test-history");
const hf = (n: string): string => path.join(hist, n);
const FILES = ["history.jsonl", "history-2026-11.jsonl", "changes.jsonl", "misses.jsonl", "r1.done.json", "r1.log", path.join("sub", "x.txt")];
for (const d of [wt, path.join(hist, "sub"), path.join(state, "gate"), path.join(state, "test-historyX")]) fs.mkdirSync(d, { recursive: true });
for (const f of FILES) fs.writeFileSync(hf(f), "x\n");
fs.writeFileSync(path.join(state, "gate", "log.jsonl"), "x\n");
fs.writeFileSync(path.join(state, "trace-1.jsonl"), "x\n");
fs.writeFileSync(path.join(state, "test-historyX", "a"), "x\n");
if (process.platform !== "win32") fs.symlinkSync(path.join(state, "gate", "log.jsonl"), hf("gatelink"));

const roots = (o: Partial<GateRoots> = {}): GateRoots => ({ worktree: wt, scratch: [], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], child: true, role: "builder", tmpAccess: true, agentDir: agent, ...o });
// the agent dir lies under tmp (a write root): the floors let the line through, so selfmod decides
const envIn: FloorEnv = { cwd: wt, home: path.join(base, "home"), agentDir: agent, platform: process.platform, writeRoots: [wt, base] };
const envOut: FloorEnv = { ...envIn, writeRoots: [wt] };
const g = (tool: string, input: Record<string, unknown>, env: FloorEnv = envIn): GateResult => gateDecide(tool, input, wt, { env: () => env, roots: () => roots() });
const ruleOf = (r: GateResult): string => (r ? ("ask" in r ? `ask:${r.rule}` : "block" in r ? `block:${r.rule}` : `allow:${r.rule}`) : "pass");
const READ_REFUSED = "block:selfmod-state-read";

test("test 1: a child reads the test-history folder and each file below it with the read, grep and ls tools and bash", { skip: posixOnly }, () => {
  for (const p of [hist, ...FILES.map(hf)]) {
    assert.notEqual(ruleOf(g("read", { path: p })), READ_REFUSED, p);
    assert.notEqual(ruleOf(g("grep", { pattern: "x", path: p })), READ_REFUSED, p);
    assert.notEqual(ruleOf(g("ls", { path: p })), READ_REFUSED, p);
    assert.notEqual(ruleOf(g("bash", { command: `cat ${p}` })), READ_REFUSED, p);
  }
  assert.notEqual(ruleOf(g("bash", { command: `grep -r x ${hist}` })), READ_REFUSED);
  assert.notEqual(ruleOf(g("bash", { command: `ls ${hist}` })), READ_REFUSED);
});

test("test 2: the gate log, a trace, the prefix sibling and a link to the gate log stay refused for a child", { skip: posixOnly }, () => {
  const closed = [path.join(state, "gate", "log.jsonl"), path.join(state, "trace-1.jsonl"), path.join(state, "test-historyX", "a"), path.join(state, "test-historyX"), hf("gatelink"), state];
  for (const p of closed) {
    assert.equal(ruleOf(g("read", { path: p })), READ_REFUSED, p);
    assert.equal(ruleOf(g("bash", { command: `cat ${p}` })), READ_REFUSED, p);
  }
  assert.equal(ruleOf(g("grep", { pattern: "x", path: path.join(state, "gate", "log.jsonl") })), READ_REFUSED);
  assert.equal(ruleOf(g("bash", { command: `grep x ${path.join(state, "gate", "log.jsonl")}` })), READ_REFUSED);
});

test("test 3: a child's direct writes into test-history stay selfmod-state", { skip: posixOnly }, () => {
  for (const f of ["history.jsonl", "r1.done.json"]) {
    const p = hf(f);
    assert.equal(ruleOf(g("write", { path: p, content: "x" })), "block:selfmod-state", `write ${f}`);
    assert.equal(ruleOf(g("edit", { path: p, edits: [] })), "block:selfmod-state", `edit ${f}`);
    for (const line of [`echo x > ${p}`, `echo x >> ${p}`, `echo x | tee ${p}`, `cp /etc/hosts ${p}`, `cp /etc/hosts ${hist}/`, `mv /etc/hosts ${p}`, `rm ${p}`, `sed -i s/a/b/ ${p}`]) {
      assert.equal(ruleOf(g("bash", { command: line })), "block:selfmod-state", line);
    }
  }
});

test("test 3: find -delete on the folder is the delete floor when the agent dir lies outside the write roots", { skip: posixOnly }, () => {
  assert.equal(ruleOf(g("bash", { command: `find ${hist} -delete` }, envOut)), "block:floor-delete-outside");
});

test("test 4: win32 case spellings: test-history is readable; its prefix sibling, the gate log and the trailing-dot spelling (as for parity) are not", () => {
  const r = roots({ agentDir: "C:\\agent", worktree: "C:\\wt", realpath: () => null });
  const w = (p: string) => pathSelfmod("read", { path: p }, "C:\\wt", r, "win32")?.rule;
  for (const p of ["C:\\agent\\pi-foreman\\state\\test-history", "C:\\AGENT\\PI-FOREMAN\\STATE\\TEST-HISTORY\\History.jsonl", "c:/agent/pi-foreman/state/test-history/sub/x"]) assert.equal(w(p), undefined, p);
  for (const p of ["C:\\agent\\pi-foreman\\state\\test-historyX\\a", "C:\\AGENT\\pi-foreman\\state\\GATE\\log.jsonl", "C:\\agent\\pi-foreman\\state\\test-history\\..\\gate\\log.jsonl", "C:\\agent\\pi-foreman\\state\\test-history.\\r1.log", "C:\\agent\\pi-foreman\\state"]) assert.equal(w(p), "selfmod-state-read", p);
});

test("W1.5: test-map is readable but not writable; its prefix sibling and a link out stay closed", () => {
  const map = path.join(state, "test-map");
  const file = path.join(map, "sub", "map.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{}\n");
  const link = path.join(map, "gatelink");
  fs.symlinkSync(path.join(state, "gate"), link, process.platform === "win32" ? "junction" : "dir");
  for (const p of [map, file]) {
    for (const tool of ["read", "ls", "grep"]) assert.notEqual(ruleOf(g(tool, { path: p, pattern: "x" })), READ_REFUSED, p);
    assert.notEqual(ruleOf(g("bash", { command: `cat '${p.replaceAll("\\", "/")}'` })), READ_REFUSED, p);
  }
  assert.equal(ruleOf(g("write", { path: file, content: "x" })), "block:selfmod-state");
  for (const p of [path.join(state, "test-mapX", "a"), path.join(link, "log.jsonl")]) {
    assert.equal(ruleOf(g("read", { path: p })), READ_REFUSED, p);
    assert.equal(ruleOf(g("bash", { command: `cat '${p.replaceAll("\\", "/")}'` })), READ_REFUSED, p);
  }
});

test("test 6: the read refusal text names what a child may read and no longer says other sessions or output dirs", () => {
  const t = pathSelfmod("read", { path: path.join(state, "strip.json") }, wt, roots(), process.platform)?.reason ?? "";
  assert.doesNotMatch(t, /other sessions|output dirs/);
  assert.match(t, /test-history/);
  assert.match(t, /handoff and scratch dirs/);
  assert.match(t, /parity/);
});
