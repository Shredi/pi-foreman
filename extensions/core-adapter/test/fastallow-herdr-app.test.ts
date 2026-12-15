// `herdr-app` is skip-only in the 6 one-word report forms plus `check --help` and `check --version`.
// `herdr-app check <dir|main.js>` runs the mod's init() and writes into the mod folder: it is not fast-allowed and goes to the judge.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import { SKIP_ONLY, skipOnlyOk } from "../fastallow.ts";
import { lineDefault } from "../defaults.ts";
import type { DefaultCtx, GitFacts } from "../defaults.ts";
import { gateEvaluate } from "../gate.ts";
import type { FloorEnv } from "../floors.ts";
import type { GateRoots } from "../pathrules.ts";
import { parseShell } from "../shellast.ts";

const wt = path.join(os.tmpdir(), "fastallow-herdr-wt");
const scr = path.join(os.tmpdir(), "fastallow-herdr-scratch");

const makeRoots = (o: Partial<GateRoots> = {}): GateRoots => ({
  worktree: wt,
  scratch: [scr],
  tmp: [],
  scratchBase: path.dirname(scr),
  owned: [],
  install: [],
  roundFlow: [],
  handoffs: [],
  child: false,
  role: "foreman",
  tmpAccess: false,
  ...o,
});

const facts: GitFacts = {
  currentBranch: () => "round/herdr",
  protectedBranches: () => ["main"],
  pushConfigured: () => false,
  hasUpstream: () => false,
};

const env: FloorEnv = {
  cwd: wt,
  home: path.join(os.tmpdir(), "fastallow-herdr-home"),
  agentDir: path.join(os.tmpdir(), "fastallow-herdr-agent"),
  platform: process.platform,
  protectedBranches: ["main"],
  currentBranch: () => "round/herdr",
  remoteHead: () => "main",
  writeRoots: [wt, scr],
};

const dflt = (line: string): string | null => {
  const ctx: DefaultCtx = { roots: makeRoots(), facts, platform: process.platform, cwd: wt, floor: env };
  return lineDefault(line, parseShell(line, { cwd: wt, env: {} }), ctx);
};

const evalGate = (line: string, r: Partial<GateRoots>, unclassified: "judge" | "allow") =>
  gateEvaluate("bash", { command: line }, wt, { env: () => env, roots: () => makeRoots(r), facts, unclassified });

const ROLES: Array<[string, Partial<GateRoots>]> = [
  ["main", {}],
  ["builder", { child: true, role: "builder" }],
  ["reviewer", { child: true, role: "reviewer", roundReadOnly: true }],
];

const TARGET_FORMS = [
  "herdr-app check integrations/herdr-app/pi-foreman",
  "herdr-app check --print-spec integrations/herdr-app/pi-foreman",
  "herdr-app check integrations/herdr-app/pi-foreman/main.js",
  "herdr-app check --dev integrations/herdr-app/pi-foreman",
  "herdr-app check --watch integrations/herdr-app/pi-foreman",
  "herdr-app check --help integrations/herdr-app/pi-foreman",
  "herdr-app check --version integrations/herdr-app/pi-foreman",
  "herdr-app check",
  "herdr-app check x",
];

test("herdr-app check with a target, flags or no argument is not fast-allowed and goes to the judge", () => {
  assert.ok(SKIP_ONLY.has("herdr-app"));
  for (const l of TARGET_FORMS) {
    assert.equal(skipOnlyOk("herdr-app", l.split(" ").slice(1)), false, l);
    const d = dflt(l);
    assert.notEqual(d, "default-skip", l);
    assert.notEqual(d, "default-write-in", l);
  }
  for (const l of TARGET_FORMS) {
    const e = evalGate(l, {}, "judge");
    assert.ok(!(e.result && "allow" in e.result && e.result.allow === true), `${l}: must not be allowed, got ${JSON.stringify(e.result)}`);
    assert.equal(e.result, undefined, l);
    assert.equal(e.danger?.name, "danger-unclassified", l);
  }
});

test("herdr-app one-word report forms and check --help/--version are skip-only", () => {
  for (const w of ["ls", "status", "commands", "--help", "--version", "--skill"]) assert.equal(skipOnlyOk("herdr-app", [w]), true, w);
  assert.equal(skipOnlyOk("herdr-app", ["check", "--help"]), true);
  assert.equal(skipOnlyOk("herdr-app", ["check", "--version"]), true);
  const no: string[][] = [
    [], ["do"], ["shot", "x.png"], ["feedback", "x"], ["check", "-h"], ["ls", "x"], ["status", "--errors"], ["--help", "do"], ["LS"], [""],
    ["do", "agent.focus", "--terminal", "t7"], ["shot"], ["feedback"], ["status", "--x"], ["commands", "do"], ["--skill", "x"], ["-h"], ["--x"], ["status "], ["ls", ""],
  ];
  for (const a of no) {
    assert.equal(skipOnlyOk("herdr-app", a), false, JSON.stringify(a));
  }
});

test("gateEvaluate: herdr-app report forms and check --help/--version are explicit default-skip for main, builder and read-only reviewer in both modes", () => {
  const cmds = ["herdr-app ls", "herdr-app status", "herdr-app commands", "herdr-app --help", "herdr-app --version", "herdr-app --skill", "herdr-app check --help", "herdr-app check --version"];
  for (const l of cmds) assert.equal(dflt(l), "default-skip", l);
  for (const [name, r] of ROLES) {
    for (const mode of ["judge", "allow"] as const) {
      for (const l of cmds) {
        const e = evalGate(l, r, mode);
        assert.ok(e.result && "allow" in e.result && e.result.allow === true, `${name}/${mode}: ${l}: got ${JSON.stringify(e.result)}`);
        assert.equal(e.result.rule, "default-skip", `${name}/${mode}: ${l}`);
        assert.equal(e.danger, null, `${name}/${mode}: ${l}`);
      }
    }
  }
});
