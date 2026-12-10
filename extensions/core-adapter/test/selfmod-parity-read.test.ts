// A helper child reads the parity corpus, blobs, hook-errors.log and record.on under the state dir; the rest of state stays closed (selfmod.ts, selfmod-state-read).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathSelfmod } from "../selfmod.ts";
import type { GateRoots } from "../pathrules.ts";
import { posixOnly } from "./_platform.ts";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-parity-read-")));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
const agent = path.join(base, "agent");
const par = path.join(agent, "pi-foreman", "state", "parity");
const wt = path.join(base, "wt");
for (const d of [path.join(par, "corpus", "x"), path.join(par, "blobs"), path.join(par, "shadow"), wt]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(par, "mask.key"), "k");
if (process.platform !== "win32") fs.symlinkSync(path.join(par, "mask.key"), path.join(par, "corpus", "link"));

const roots = (o: object = {}): GateRoots => ({ worktree: wt, scratch: [], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], child: true, role: "builder", tmpAccess: true, agentDir: agent, ...o }) as GateRoots;
const rd = (p: string, o: object = {}) => pathSelfmod("read", { path: p }, wt, roots(o), process.platform)?.rule;
const state = path.join(agent, "pi-foreman", "state");

test("a child may read the parity corpus and blobs folders and below, hook-errors.log and record.on", { skip: posixOnly }, () => {
  for (const p of [path.join(par, "corpus"), path.join(par, "blobs"), path.join(par, "corpus", "x", "y.json"), path.join(par, "blobs", "ab12"), path.join(par, "hook-errors.log"), path.join(par, "record.on")]) {
    assert.equal(rd(p), undefined, p);
  }
});

test("a child's read of the parity folder, state, mask.key, shadow and other state stays blocked", { skip: posixOnly }, () => {
  for (const p of [par, state, path.join(par, "mask.key"), path.join(par, "shadow", "state.json"), path.join(par, "shadow"), path.join(par, "corpus", "..", "mask.key"), path.join(state, "strip.json"), path.join(par, "hook-errors.log.d", "x"), path.join(par, "record.on", "x"), path.join(par, "corpusx")]) {
    assert.equal(rd(p), "selfmod-state-read", p);
  }
});

test("a symlink inside corpus pointing at mask.key is blocked by its real path", { skip: posixOnly }, () => {
  assert.equal(rd(path.join(par, "corpus", "link")), "selfmod-state-read");
});

test("a child write under the corpus stays blocked; main reads are no hit", { skip: posixOnly }, () => {
  assert.equal(pathSelfmod("write", { path: path.join(par, "corpus", "x", "y.json") }, wt, roots(), process.platform)?.rule, "selfmod-state");
  assert.equal(rd(path.join(par, "mask.key"), { child: false, role: "foreman" }), undefined);
});

test("win32: case and trailing-dot spellings of mask.key and the shadow folder stay blocked, corpus stays readable", () => {
  const r = { agentDir: "C:\\agent", worktree: "C:\\wt", realpath: () => null };
  const w = (p: string) => pathSelfmod("read", { path: p }, "C:\\wt", roots(r), "win32")?.rule;
  for (const p of ["C:\\agent\\pi-foreman\\state\\parity\\mask.key", "C:\\AGENT\\PI-FOREMAN\\STATE\\PARITY\\MASK.KEY", "C:\\agent\\pi-foreman\\state\\parity\\mask.key.", "C:\\agent\\pi-foreman\\state\\parity.\\mask.key", "c:/agent/pi-foreman/state/parity/shadow/x", "C:\\agent\\pi-foreman\\state\\parity\\corpus\\..\\mask.key", "C:\\agent\\pi-foreman\\state\\parity"]) {
    assert.equal(w(p), "selfmod-state-read", p);
  }
  for (const p of ["C:\\agent\\pi-foreman\\state\\parity\\corpus", "C:\\AGENT\\pi-foreman\\state\\PARITY\\Corpus\\x\\y.json", "C:\\agent\\pi-foreman\\state\\parity\\record.on"]) assert.equal(w(p), undefined, p);
});
