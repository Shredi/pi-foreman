// Live parity of the TypeScript foreman_config read-only ops (foreman-config-cli.ts `main`) with scripts/foreman_config.py: the same argv, env and file tree
// through both, compared on stdout, stderr, exit code and the resulting files. Entry flag sets: `-X utf8 -E -s` and `-I`. Skips cleanly without Python.
// The TS side reads the package files (defaults, schema) from a copy in the sandbox (`pkg/`, next to the cwd), as the live sandbox holds nothing else.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { runChildSync } from "./_childrun.ts";
import { describe, test } from "node:test";
import { runConfigWith, configCommand, PACKAGE_ROOT } from "../foreman-config-cli.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { needPython, runLive, type PortIo, type PortMain } from "./_parity.ts";

const SCRIPT = path.join(PACKAGE_ROOT, "scripts", "foreman_config.py");
const FLAGS = [["-X", "utf8", "-E", "-s"], ["-I"]];
const DEFAULTS = fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.defaults.json"), "utf8");
const SCHEMA = fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.schema.json"), "utf8");

/** The port with the sandbox copy of the package files as its root. */
const main: PortMain = (argv, io: PortIo) => runConfigWith(argv, io, { root: path.join(path.dirname(io.cwd), "pkg"), platform: process.platform });

const A = "../agent";
const PKG = { "../pkg/config/foreman.defaults.json": DEFAULTS, "../pkg/config/foreman.schema.json": SCHEMA };
/** JSON text; the marker string `"__RAW_<text>__"` is written as `<text>` by hand (JSON.stringify writes 1.0 as 1, an integer). */
const J = (o: unknown): string => JSON.stringify(o).replace(/"__RAW_([^"]+)__"/g, "$1");
const FLOAT1 = "__RAW_1.0__";

interface Case {
  name: string;
  argv: string[];
  files?: Record<string, string>;
  env?: Record<string, string>;
  flags?: string[][];
}

const DIRS = ["--agent-dir", A];
const USER = (o: unknown): Record<string, string> => ({ "../agent/foreman.json": J(o) });
const PROJ = (o: unknown): Record<string, string> => ({ ".pi/foreman.json": J(o) });
const TP = ["--trusted-project"];

const CASES: Case[] = [];
const add = (name: string, argv: string[], files: Record<string, string> = {}, extra: Partial<Case> = {}): void => void CASES.push({ name, argv, files, ...extra });

for (const cmd of ["merged", "validate"]) {
  add(`${cmd} defaults`, [cmd, ...DIRS]);
  add(`${cmd} defaults --json`, [cmd, ...DIRS, "--json"]);
  add(`${cmd} with provider`, [cmd, ...DIRS, "--provider", "anthropic"]);
  add(`${cmd} with provider --json`, [cmd, ...DIRS, "--provider", "anthropic", "--json"]);
}
add("resolve foreman", ["resolve", ...DIRS, "--role", "foreman", "--provider", "x"], USER({ providers: { x: { roles: { foreman: { model: "m1", thinking: "high" } } } } }));
add("resolve foreman --json", ["resolve", ...DIRS, "--json", "--role", "foreman", "--provider", "x"], USER({ providers: { x: { roles: { foreman: { model: "m1", thinking: "high" } } } } }));
add("resolved child list keeps idle, written levels, and both caps", ["resolve", ...DIRS, "--json", "--role", "builder", "--provider", "x"], USER({ maxThinking: "medium", childMaxThinking: "low", providers: { x: { roles: { builder: { model: ["m2:high", "s", "y/third:max"], thinking: "xhigh", idle: { model: "i" } } } } } }));
add("child model provenance and outdated warning across fallback, project and session", ["merged", ...DIRS, ...TP, "--provider", "x", "--json", "--l3", "overlay.json", "--session-json", J({ providers: { x: { fallback: { provider: "other" } }, y: { roles: { worker: { model: ["x/session"], thinking: "off", strong: {} } } } } })], {
  ...USER({ roles: { worker: {} }, providers: { x: { fallback: { provider: "y" } }, y: { roles: { worker: { model: "y/own:xhigh", thinking: "low" } } } } }),
  ...PROJ({ maxThinking: "medium", childMaxThinking: "minimal", providers: { x: { fallback: { provider: "other" } }, y: { roles: { worker: { model: "x/project", thinking: "off", strong: {} } } } } }),
  "overlay.json": J({ providers: { y: { roles: { worker: { strong: {} } } } } }),
});
for (const [source, provider, project] of [["direct", "q", {}], ["fallback", "p", {}], ["conflicting fallback", "p", { p: { fallback: { provider: "r" } } }]] as const) {
  const files = {
    ...USER({ providers: { p: { fallback: { provider: "q" } }, q: { roles: { builder: { model: "q/everyday:high", strong: { model: "q/old" } } } }, r: { roles: { builder: { model: ["r/everyday"] } } } } }),
    ...PROJ({ providers: project }),
  };
  for (const cmd of ["resolve", "merged"]) for (const json of [true, false]) {
    add(`D14 outdated model ${source}: ${cmd} ${json ? "JSON" : "text"}`,
      [cmd, ...DIRS, ...TP, "--provider", provider, ...(cmd === "resolve" ? ["--role", "builder"] : []), ...(json ? ["--json"] : [])], files);
  }
}
for (const [role, model] of [["foreman", ["p/a"]], ["session-foreman", ["p/a"]], ["explorer", []], ["builder", ["p/a", "　"]], ["custom", " "]] as const) {
  add(`invalid ${role} model ${J(model)}`, ["validate", ...DIRS, "--json"], USER({ providers: { p: { roles: { [role]: { model } } } } }));
}
add("resolve no model exit 3", ["resolve", ...DIRS, "--role", "builder", "--provider", "x"]);
add("resolve fallback provider", ["resolve", ...DIRS, "--role", "reviewer", "--provider", "x", "--json"], USER({ providers: { x: { fallback: { provider: "y" } }, y: { roles: { reviewer: { model: "ym", thinking: "low" } } } } }));
add("resolve codemode per provider role false", ["resolve", ...DIRS, "--role", "builder", "--provider", "x", "--json"], USER({ providers: { x: { roles: { builder: { model: "m", codemode: false } } } } }));
add("resolve git and pr packs", ["resolve", ...DIRS, "--role", "reviewer", "--provider", "x", "--json"], USER({ tools: { git: true, pr: true }, providers: { x: { roles: { reviewer: { model: "m" } } } } }));
add("resolve custom role", ["resolve", ...DIRS, "--role", "scout", "--provider", "x", "--json"], USER({ roles: { scout: { tools: ["read", "bash", "foreman_report"], codemode: false } }, providers: { x: { roles: { scout: { model: "m" } } } } }));
add("resolve retro report off", ["resolve", ...DIRS, "--role", "explorer", "--provider", "x", "--json"], USER({ retro: { report: false }, providers: { x: { roles: { explorer: { model: "m" } } } } }));
add("merged roles of custom provider", ["merged", ...DIRS, "--provider", "x", "--json"], USER({ roles: { scout: { tools: ["read"] }, zeta: { tools: [] } }, providers: { x: { roles: { scout: { model: "m" }, builder: { model: "b" } } } } }));
add("display-name default", ["display-name", ...DIRS, "--role", "foreman"]);
add("display-name json", ["display-name", ...DIRS, "--role", "builder", "--json"]);
add("display-name preset", ["display-name", ...DIRS, "--role", "builder"], USER({ displayNames: "plain" , displayPresets: { plain: { builder: "Maker" } } }));
add("display-name dict", ["display-name", ...DIRS, "--role", "builder"], USER({ displayNames: { builder: "B" } }));
add("display-name unknown role", ["display-name", ...DIRS, "--role", "zzz"]);
add("display-name unknown preset", ["display-name", ...DIRS, "--role", "zzz"], USER({ displayNames: "nope" }));
add("display-name null preset", ["validate", ...DIRS], USER({ displayNames: "nope" }));

// layers
add("L2 file", ["merged", ...DIRS, "--json"], USER({ quiet: true, steward: { minNew: 3 } }));
add("L2 unreadable json", ["validate", ...DIRS], { "../agent/foreman.json": "{ nope" });
add("L2 not an object", ["validate", ...DIRS], { "../agent/foreman.json": "[1]" });
add("L2 empty file", ["validate", ...DIRS], { "../agent/foreman.json": "" });
add("L2 bad utf8", ["validate", ...DIRS], { "../agent/foreman.json": "ÿ" });
add("--user-file", ["merged", ...DIRS, "--user-file", "u.json", "--json"], { "u.json": J({ quiet: true }) });
add("--user-file missing", ["merged", ...DIRS, "--user-file", "nope.json"]);
add("--user-file directory", ["validate", ...DIRS, "--user-file", "."]);
add("trusted project", ["merged", ...DIRS, ...TP, "--json"], PROJ({ quiet: true }));
add("untrusted project ignored", ["merged", ...DIRS, "--json"], PROJ({ quiet: true }));
add("trusted project --project-dir", ["merged", ...DIRS, ...TP, "--project-dir", "p", "--json"], { "p/.pi/foreman.json": J({ quiet: true }) });
add("trusted project unreadable", ["validate", ...DIRS, ...TP], { ".pi/foreman.json": "{" });
add("trusted project not object", ["validate", ...DIRS, ...TP], { ".pi/foreman.json": "3" });
add("--l3 file", ["merged", ...DIRS, "--l3", "pkg-a/foreman.json", "--json"], { "pkg-a/foreman.json": J({ quiet: true }) });
add("--l3 twice", ["merged", ...DIRS, "--l3", "a.json", "--l3", "b.json", "--json"], { "a.json": J({ quiet: true }), "b.json": J({ steward: { minNew: 2 } }) });
add("--l3 missing", ["validate", ...DIRS, "--l3", "nope.json"]);
add("--l3 relative role file", ["merged", ...DIRS, "--l3", "d/c.json", "--json"], { "d/c.json": J({ roles: { builder: { file: "p.md" } } }) });
add("L2 relative role file", ["merged", ...DIRS, "--json"], USER({ roles: { builder: { file: "../x/p.md" }, scout: { file: "/abs/p.md" }, t: { file: "~/p.md" }, e: { file: "" }, n: { file: 3 } } }));
add("discovered L3 unscoped", ["merged", ...DIRS, "--json"], { "../agent/npm/node_modules/pkg-a/package.json": J({ name: "pkg-a", pi: { foreman: { config: "c.json" } } }), "../agent/npm/node_modules/pkg-a/c.json": J({ quiet: true }) });
add("discovered L3 scoped", ["merged", ...DIRS, "--json"], { "../agent/npm/node_modules/@s/pkg-b/package.json": J({ name: "@s/pkg-b", pi: { foreman: { config: "c.json" } } }), "../agent/npm/node_modules/@s/pkg-b/c.json": J({ quiet: true }), "../agent/npm/node_modules/@s/file.txt": "x" });
add("discovered L3 no name", ["merged", ...DIRS, "--json"], { "../agent/npm/node_modules/zed/package.json": J({ pi: { foreman: { config: "c.json" } } }), "../agent/npm/node_modules/zed/c.json": J({ quiet: true }) });
add("discovered L3 order", ["merged", ...DIRS, "--json"], {
  "../agent/npm/node_modules/b/package.json": J({ pi: { foreman: { config: "c.json" } } }), "../agent/npm/node_modules/b/c.json": J({ steward: { minNew: 2 } }),
  "../agent/npm/node_modules/a/package.json": J({ pi: { foreman: { config: "c.json" } } }), "../agent/npm/node_modules/a/c.json": J({ steward: { minNew: 5 } }),
});
add("discovered L3 broken package.json", ["merged", ...DIRS, "--json"], { "../agent/npm/node_modules/a/package.json": "{", "../agent/npm/node_modules/b/package.json": "[]", "../agent/npm/node_modules/c/package.json": J({ pi: 5 }), "../agent/npm/node_modules/d/package.json": J({ pi: { foreman: { config: 3 } } }), "../agent/npm/node_modules/e/x": "" });
add("discovered L3 config missing", ["validate", ...DIRS], { "../agent/npm/node_modules/a/package.json": J({ pi: { foreman: { config: "c.json" } } }) });
add("discovered L3 name not str", ["validate", ...DIRS], { "../agent/npm/node_modules/a/package.json": J({ name: 5, pi: { foreman: { config: "c.json" } } }) });
add("discovered L3 name list", ["validate", ...DIRS], { "../agent/npm/node_modules/a/package.json": J({ name: ["x"], pi: { foreman: { config: "c.json" } } }), "../agent/npm/node_modules/a/c.json": "{}" });
add("discovered L3 node_modules is a file", ["validate", ...DIRS], { "../agent/npm/node_modules": "x" });
add("discovered L3 config path absolute", ["merged", ...DIRS, "--json"], { "../agent/npm/node_modules/a/package.json": J({ pi: { foreman: { config: "/nonexistent/zz.json" } } }) });
add("--session-json", ["merged", ...DIRS, "--session-json", J({ quiet: true }), "--json"]);
add("--session-json invalid", ["validate", ...DIRS, "--session-json", "{"]);
add("--session-json list", ["validate", ...DIRS, "--session-json", "[1]"]);
add("--session-json empty", ["validate", ...DIRS, "--session-json", ""]);
add("--session-json compaction.maxTokens", ["validate", ...DIRS, "--session-json", J({ compaction: { maxTokens: 60000 } })]);
add("--session-json nan", ["validate", ...DIRS, "--session-json", '{"quiet": NaN}']);
// Windows caps a command line at 32767 characters (ENAMETOOLONG), so 100000 brackets cannot be passed as one argument there; 20000 is passed instead (that is the
// only reason for the win32 special case: 20000 is deeper than every 3.13 limit, so the answer is the same RecursionError). A host Python >= 3.14 skips the case (see HOST_DIFFERS).
add("--session-json deep", ["validate", ...DIRS, "--session-json", "[".repeat(process.platform === "win32" ? 20000 : 100000)]);
add("--session-json safety loosen", ["validate", ...DIRS, "--session-json", J({ safety: { subagents: { allowWorkflow: true }, scripts: { silentFixLines: 50 } } })]);
add("--session-json trailing", ["validate", ...DIRS, "--session-json", '{"a": 1} x']);
add("--session-json dup keys", ["merged", ...DIRS, "--json", "--session-json", '{"quiet": true, "quiet": false}']);
add("--session-json bom", ["validate", ...DIRS, "--session-json", "﻿{}"]);
add("--session-json big int", ["merged", ...DIRS, "--json", "--session-json", `{"wait": {"maxSeconds": ${"9".repeat(30)}}}`]);
add("--session-json float exp", ["merged", ...DIRS, "--json", "--session-json", '{"wait": {"maxSeconds": 1e2}}']);
add("--session-json unicode", ["merged", ...DIRS, "--json", "--session-json", '{"displayNames": {"builder": "\\ud83d\\ude00 Bü 日本"}}']);
add("--session-json lone surrogate", ["display-name", ...DIRS, "--role", "x", "--session-json", '{"displayNames": {"x": "\\ud800"}}']);
add("--session-json lone surrogate json", ["display-name", ...DIRS, "--role", "x", "--json", "--session-json", '{"displayNames": {"x": "\\ud800"}}']);

// the project and session layers: restrictions, tightening, loosening
const RESTRICT: [string, unknown][] = [
  ["profile", { profile: "x" }],
  ["paths.hubWorkflow", { paths: { hubWorkflow: "x" } }],
  ["providers.*.review", { providers: { p: { review: {} } } }],
  ["providers cache", { providers: { p: { cache: { ttlSeconds: 5, warmCompact: true, byModel: {} } } } }],
  ["providers cache non-object", { providers: { p: { cache: 3 } } }],
  ["providers roles idle/strong", { providers: { p: { roles: { builder: { idle: {}, strong: {}, model: "m" } } } } }],
  ["presence.command", { presence: { command: "x" } }],
  ["python", { python: { path: "x", other: 1 } }],
  ["roles file/mcp/skills", { roles: { builder: { file: "x", mcp: ["a"], skills: ["s"], strongAbove: 1, childMaxTurns: 3 } } }],
  ["roles.review", { roles: { review: {} } }],
  ["mcp", { mcp: { directProviders: [], directMaxTools: 3 } }],
  ["tools.pr*", { tools: { prHost: "gh", prGithubHosts: ["a.b"], prReadyLabel: "x", prSources: {}, prWake: [], prPhases: [] } }],
  ["skills.visible", { skills: { visible: ["x"] } }],
  ["pages", { pages: { server: { port: 1, bind: "x", baseUrl: "y" }, share: { masterName: "m", port: 2, host: "h" } } }],
  ["sidebar radar sync retro close", { sidebar: { strip: {}, watch: {} }, radar: { openPrs: {} }, sync: { repos: [] }, retro: { workspaceKey: "x" }, close: { worktreeDir: "x", childWaitMs: 5 } }],
  ["sessions", { sessions: { machines: {}, backend: "x", hc: {}, remote: {}, blockedNoticeSeconds: 1, worktree: {} } }],
  ["ceremony ignored", { ceremony: { checkpoint: "x", reviewModel: {}, reviewByOccasion: {} } }],
  ["resources sampleSeconds", { resources: { sampleSeconds: 3 } }],
  ["ladder", { ladder: { strongAbove: 1, childMaxTurns: 1, childPolicy: 1, rolePolicy: 1, maxTurns: 1, contextCap: 1, reviewerClimb: 1, research: 1, reviewPanel: 1, sizing: 1 } }],
  ["providers ranks etc", { providers: { p: { ranks: {}, modelDataFrom: "x", strongAbove: 1, childMaxTurns: 1 } } }],
  ["bridge", { bridge: { isolateClaudeConfig: true, promptCacheTtl: { main: "5m" } } }],
  ["gate locks", { gate: { tmpAccess: false, judgeReads: false, reviewTimeoutMs: 500, childAsk: "deny", protected: { check: "ask" }, log: {}, unclassified: "x", trustedSkillFolders: [] } }],
  ["gate not object", { gate: 5 }],
  ["gate null", { gate: null }],
  ["gate loosen", { gate: { tmpAccess: true, childAsk: "parent", protected: { check: "model" }, reviewTimeoutMs: 999999 } }],
  ["gate lower", { gate: { reviewTimeoutMs: 50 } }],
  ["codemode on", { roles: { builder: { codemode: true }, explorer: { codemode: false } }, providers: { p: { roles: { builder: { codemode: true }, nosuch: { codemode: false }, reviewer: { codemode: false } } } } }],
  ["roles add", { roles: { newrole: { tools: [] } } }],
  ["roles tools narrow", { roles: { builder: { tools: ["read", "zzz"], searchable: ["foreman_move", "yyy"] }, reviewer: { tools: "x", searchable: 3 } } }],
  ["roles tools remove searchable", { roles: { builder: { tools: ["read", "bash"] } } }],
  ["roles tools non-dict", { roles: { builder: 3 } }],
  ["roles non-dict", { roles: 3 }],
  ["tighten false_only", { ladder: { strongOnRevision: true, equalOnStrongRisk: true, idleDownshift: { enabled: true, causes: ["x"] } } }],
  ["tighten false_only ok", { ladder: { strongOnRevision: false } }],
  ["tighten providers keepalive", { providers: { p: { strongOnRevision: true, cache: { keepalive: { enabled: true, budgetShare: 0.9, compactMinTokens: 5, children: true } } } } }],
  ["tighten providers keepalive types", { providers: { p: { cache: { keepalive: { enabled: "x", budgetShare: "x", compactMinTokens: 1.5 } } } } }],
  ["tighten providers keepalive ok", { providers: { p: { cache: { keepalive: { budgetShare: 0.1, compactMinTokens: 200000, enabled: false } } } } }],
  ["tighten presence", { presence: { enabled: false, awayAfterMinutes: 20 } }],
  ["tighten presence low", { presence: { enabled: true, awayAfterMinutes: 3 } }],
  ["ceremony tighten", { ceremony: { requireTriage: false, reviewBeforePr: false, foremanEdits: "bounded", launchWait: "block", dedupeNotify: false, reviewGate: "verdict", ledgerHelper: "off", reviewPerRevision: false } }],
  ["ceremony tighten ok", { ceremony: { foremanEdits: "readonly", launchWait: "detach", reviewGate: "pass", ledgerHelper: "tool", requireTriage: true } }],
  ["ceremony not object", { ceremony: 5 }],
  ["ceremony inner not object", { ceremony: { required: 3, foremanReads: 3 } }],
  ["ceremony foremanReads bad", { ceremony: { foremanReads: { before: 3, after: { warn: 99, every: 1.5, x: 1 } } } }],
  ["ceremony required", { ceremony: { required: { trivial: ["builder", "bogus"], standard: "x", heavy: [] } } }],
  ["ceremony heavySignals", { ceremony: { heavySignals: ["delete", "x"] } }],
  ["ceremony heavySignals bad", { ceremony: { heavySignals: ["x", 1] } }],
  ["ceremony heavySignals not list", { ceremony: { heavySignals: "x" } }],
  ["ceremony default lower", { ceremony: { default: "trivial" } }],
  ["ceremony default bad", { ceremony: { default: "zzz" } }],
  ["ceremony default higher", { ceremony: { default: "heavy" } }],
  ["ceremony scratchDir narrow", { ceremony: { scratchDir: ".workflow/scratch/sub" } }],
  ["ceremony scratchDir wide", { ceremony: { scratchDir: ".workflow" } }],
  ["ceremony scratchDir abs", { ceremony: { scratchDir: "/tmp/x" } }],
  ["ceremony scratchDir dotdot", { ceremony: { scratchDir: "a/../b" } }],
  ["ceremony scratchDir empty", { ceremony: { scratchDir: "" } }],
  ["ceremony scratchDir dot", { ceremony: { scratchDir: "." } }],
  ["ceremony scratchDir int", { ceremony: { scratchDir: 5 } }],
  ["ceremony scratchDir backslash", { ceremony: { scratchDir: ".workflow\\scratch\\x" } }],
  ["ceremony scratchDir drive", { ceremony: { scratchDir: "C:x" } }],
  ["ceremony reads tighten", { ceremony: { foremanReads: { before: { warn: 99, every: 2 } }, childReads: { reviewer: { warn: 99, deny: 5, perFile: 0 } }, childTimeoutSeconds: 99999, launchTimeoutCapMinutes: 500, budgetUsd: 50, planReview: { trivial: true, heavy: false }, required: { trivial: ["reviewer"] } } }],
  ["roles timeout", { roles: { builder: { timeoutMinutes: 500 }, explorer: { timeoutMinutes: 0 }, reviewer: { timeoutMinutes: 1.5 } } }],
  ["roles timeout ok", { roles: { builder: { timeoutMinutes: 5 } } }],
  ["pages enabled", { pages: { server: { enabled: true } } }],
  ["intercom", { intercom: { allowRemote: true, allowOpenPane: true } }],
  ["wait", { wait: { ci: true, maxSeconds: 100000, maxActive: 100, maxTimers: 0 } }],
  ["wait ok", { wait: { ci: false, maxSeconds: 10, maxActive: 1, maxTimers: 1 } }],
  ["close", { close: { from: ["x", "y"], autoClean: true } }],
  ["close narrow", { close: { from: ["parent"] } }],
  ["close not list", { close: { from: "x" } }],
  ["compaction", { compaction: { maxTokens: 10, threshold: 5, priceTiers: [] } }],
  ["compaction maxTokens ok", { compaction: { maxTokens: 60000 } }],
  ["compaction not dict", { compaction: 4 }],
  ["resources", { resources: { maxLoadPerCore: 100, minFreeMemMB: 1, minFreeDiskGB: 0.5 } }],
  ["resources ok", { resources: { maxLoadPerCore: 0.5, minFreeMemMB: 100000, minFreeDiskGB: 99 } }],
  ["resources bad types", { resources: { maxLoadPerCore: "x", minFreeMemMB: 1.5, minFreeDiskGB: -1 } }],
  ["childMaxThinking", { childMaxThinking: "max" }],
  ["childMaxThinking low", { childMaxThinking: "low" }],
  ["childMaxThinking bad", { childMaxThinking: "zz" }],
  ["tools git pr", { tools: { git: true, pr: false } }],
  ["tools deferred union", { tools: { deferred: ["x"] } }],
  ["tools deferred not list", { tools: { deferred: "x" } }],
  ["skills hidden", { skills: { hidden: ["only-this"] } }],
  ["bridge ttl bad", { bridge: { promptCacheTtl: { main: "2h", subagent: 5 } } }],
  ["bridge ttl not object", { bridge: { promptCacheTtl: "1h" } }],
  ["bridge ttl ok", { bridge: { promptCacheTtl: { main: "inherit" } } }],
  ["removed compaction keys", { compaction: { priceTiers: [], threshold: 1 } }],
  ["trace dir ok", { trace: { dir: ".workflow/trace" } }],
  ["trace dir outside", { trace: { dir: "../outside" } }],
  ["trace dir abs outside", { trace: { dir: "/tmp/zz" } }],
  ["trace dir .git", { trace: { dir: ".git/trace" } }],
  ["trace dir .pi", { trace: { dir: "a/.PI/x" } }],
  ["trace dir root", { trace: { dir: "." } }],
  ["trace dir int", { trace: { dir: 5 } }],
  ["safety tighten", { safety: { requiredChildExtensions: ["x"], git: { protectedBranches: ["dev"] }, ops: { copyMaxBytes: 5 }, scripts: { silentFixLines: 2 } } }],
  ["safety loosen", { safety: { ops: { copyMaxBytes: 999999999999 }, scripts: { silentFixLines: 50 } } }],
  ["safety bad types", { safety: { ops: { copyMaxBytes: -1 }, requiredChildExtensions: "x", git: { protectedBranches: 3 }, scripts: { silentFixLines: 1.5 } } }],
  ["safety unknown", { safety: { preBash: { hooks: ["x"] }, ops: { baseBranch: "x", worktreeDisposable: [] }, subagents: { allowWorkflow: true }, other: 1 } }],
  ["safety not object", { safety: 3 }],
  ["safety null", { safety: null }],
  ["safety parent not object", { safety: { ops: 5 } }],
  ["safety permissions", { safety: { permissions: { profile: "x" } } }],
];
for (const [name, layer] of RESTRICT) {
  add(`project: ${name}`, ["validate", ...DIRS, ...TP, "--json"], PROJ(layer));
  add(`session: ${name}`, ["validate", ...DIRS, "--json", "--session-json", J(layer)]);
  add(`L2: ${name}`, ["validate", ...DIRS, "--json"], USER(layer));
}
add("project human output", ["validate", ...DIRS, ...TP], PROJ({ safety: { scripts: { silentFixLines: 50 } }, gate: { x: 1 }, profile: "z" }));
add("project over L2 tightened", ["validate", ...DIRS, ...TP, "--json"], { ...USER({ wait: { maxSeconds: 100 }, ceremony: { default: "heavy" }, ladder: { strongOnRevision: false } }), ...PROJ({ wait: { maxSeconds: 500 }, ceremony: { default: "trivial" }, ladder: { strongOnRevision: true } }) });
add("project over L2 safety", ["validate", ...DIRS, ...TP, "--json"], { ...USER({ safety: { ops: { copyMaxBytes: 1000 }, scripts: { silentFixLines: 2 } } }), ...PROJ({ safety: { ops: { copyMaxBytes: 2000 }, scripts: { silentFixLines: 3 } } }) });
add("session over project", ["validate", ...DIRS, ...TP, "--json", "--session-json", J({ wait: { maxSeconds: 10 } })], PROJ({ wait: { maxSeconds: 50 } }));
add("project denyTools grows", ["merged", ...DIRS, ...TP, "--json"], { ...USER({ roles: { builder: { denyTools: ["a"] } } }), ...PROJ({ roles: { builder: { denyTools: ["b", "a"] } } }) });
add("L2 L3 deep merge lists replaced", ["merged", ...DIRS, "--json", "--l3", "a.json"], { ...USER({ tools: { deferred: ["z"] } }), "a.json": J({ tools: { deferred: ["y"] }, roles: { builder: { denyTools: ["q"] } } }) });
add("L2 invalid review pairs", ["validate", ...DIRS, "--json"], USER({ ceremony: { reviewModel: { "a/b": "c/d", nopair: "x", "p/q": "", "r/s": 3, "t/u": "  " } } }));
add("project review pairs not dropped", ["validate", ...DIRS, ...TP, "--json"], PROJ({ ceremony: { reviewModel: { nopair: "x" } } }));
add("L2 reviewModel string", ["validate", ...DIRS, "--json"], USER({ ceremony: { reviewModel: "x/y" } }));
add("L2 removed compaction", ["validate", ...DIRS], USER({ compaction: { priceTiers: [1], threshold: 2, maxTokens: 70000 } }));
add("L2 malformed ceremony", ["validate", ...DIRS, "--json"], USER({ ceremony: { foremanEdits: "bogus", scratchDir: "/abs" } }));
add("L2 malformed ceremony foremanEdits list", ["validate", ...DIRS, "--json"], USER({ ceremony: { foremanEdits: ["x"], scratchDir: "a/../b" } }));
add("L2 malformed ceremony null", ["validate", ...DIRS, "--json"], USER({ ceremony: { foremanEdits: null, scratchDir: null } }));
add("L2 ceremony not dict", ["validate", ...DIRS, "--json"], USER({ ceremony: 5 }));
add("L2 scratchDir escape via symlink", ["validate", ...DIRS, "--json"], USER({ ceremony: { scratchDir: "link/x" } }), { flags: [FLAGS[0]!] });
add("L2 scratchDir dotted", ["validate", ...DIRS, "--json"], USER({ ceremony: { scratchDir: "./a//b/./c" } }));
add("L2 scratchDir workspace git", ["validate", ...DIRS, "--json"], { ...USER({ ceremony: { scratchDir: "out/x" } }), ".git/HEAD": "x" });
add("session scratchDir narrow", ["validate", ...DIRS, "--json", "--session-json", J({ ceremony: { scratchDir: ".workflow/scratch/n" } })]);

// safety drops: invalid values inside safety are removed with a warning
add("L2 invalid safety drops", ["validate", ...DIRS, "--json"], USER({ safety: { scripts: { silentFixLines: "x" }, ops: { copyMaxBytes: "big" }, git: { protectedBranches: [1, "x", 2] }, requiredChildExtensions: [3] } }));
add("L2 invalid safety all", ["validate", ...DIRS, "--json"], USER({ safety: 5 }));
add("L2 invalid safety list entries", ["validate", ...DIRS, "--json"], USER({ safety: { git: { protectedBranches: ["a", 1, "b", 2, 3] } } }));
add("L2 invalid safety fallback", ["merged", ...DIRS, "--json"], USER({ safety: { subagents: { allowWorkflow: "yes" } } }));
add("L2 safety unknown key", ["validate", ...DIRS, "--json"], USER({ safety: { zzz: 1, ops: { copyMaxBytes: 5, extra: 2 } } }));
add("L2 safety null", ["validate", ...DIRS, "--json"], USER({ safety: null }));
add("L2 safety permissions", ["merged", ...DIRS, "--json"], USER({ safety: { permissions: { profile: "x" } } }));
add("L2 safety.subagents drop", ["validate", ...DIRS, "--json"], USER({ safety: { subagents: { allowWorkflow: 3 } } }));
add("L2 safety index drop", ["validate", ...DIRS, "--json"], USER({ safety: { ops: { worktreeDisposable: ["a", 3, "b", 4] } } }));
add("L2 safety path key with dots", ["validate", ...DIRS, "--json"], USER({ safety: { "a.b": 1, "x[0]": 2, preBash: { hooks: 3 } } }));
add("session safety invalid", ["validate", ...DIRS, "--json", "--session-json", J({ safety: { ops: { copyMaxBytes: "x" } } })]);
add("session safety fallback", ["merged", ...DIRS, "--json", "--session-json", J({ safety: { ops: { copyMaxBytes: "x" } } })]);

// schema error kinds
const SCHEMA_CASES: [string, unknown][] = [
  ["string type", { quiet: "x" }],
  ["integer vs float", { wait: { maxSeconds: FLOAT1 } }],
  ["integer vs float 2", { wait: { maxSeconds: 5.5 } }],
  ["integer vs bool", { wait: { maxSeconds: true } }],
  ["number vs bool", { resources: { maxLoadPerCore: true } }],
  ["number float", { resources: { maxLoadPerCore: FLOAT1, minFreeDiskGB: "__RAW_2.5e-3__" } }],
  ["enum", { ceremony: { default: "zzz" } }],
  ["enum number", { ceremony: { launchWait: 5 } }],
  ["pattern", { sessions: { machines: { "bad name": {} } } }],
  ["pattern string", { profile: "x\n" }],
  ["minimum", { wait: { maxSeconds: -5 } }],
  ["minimum float", { resources: { maxLoadPerCore: -1.5 } }],
  ["maximum", { ceremony: { budgetUsd: 1.7e308 } }],
  ["required", { providers: { p: {} } }],
  ["additionalProperties false", { zzz: 1, wait: { zzz: 2 } }],
  ["unknown nested", { ceremony: { zzz: { a: 1 } } }],
  ["array items", { tools: { deferred: ["a", 1, "b", null, 3] } }],
  ["object where array", { tools: { deferred: {} } }],
  ["null where string", { profile: null }],
  ["list as root key value", { version: [] }],
  ["version float", { version: FLOAT1 }],
  ["version string", { version: "1" }],
  ["wait big", { wait: { maxSeconds: 10 ** 30 } }],
  ["null object", { ceremony: null }],
  ["machine name", { sessions: { machines: { "-bad": {}, ok: {}, "a b": {}, [`${"x".repeat(65)}`]: {}, "ünï": {}, "x\n": {} } } }],
  ["mcp deny", { roles: { foreman: { mcp: ["a"] }, "session-foreman": { mcp: ["b"] }, builder: { mcp: ["c"] }, other: { mcp: [] } } }],
  ["mcp deny not list", { roles: { foreman: { mcp: "a" } } }],
  ["pr hosts ok", { tools: { prGithubHosts: ["github.com", "ghe.example.com:8443", "A-b.c"] } }],
  ["pr hosts empty", { tools: { prGithubHosts: [] } }],
  ["pr hosts many", { tools: { prGithubHosts: Array.from({ length: 21 }, (_, i) => `h${i}.com`) } }],
  ["pr hosts invalid", { tools: { prGithubHosts: ["ok.com", "-bad", "x"] } }],
  ["pr hosts non-string", { tools: { prGithubHosts: [5] } }],
  ["pr hosts long", { tools: { prGithubHosts: ["a".repeat(300)] } }],
  ["pr hosts trailing newline", { tools: { prGithubHosts: ["a.com\n"] } }],
  ["pr hosts port", { tools: { prGithubHosts: ["a.com:123456"] } }],
  ["pr hosts unicode", { tools: { prGithubHosts: ["ünï.com", "a٠.com"] } }],
  ["pr host auto", { tools: { prHost: "auto" } }],
  ["pr host bad string", { tools: { prHost: "bitbucket" } }],
  ["pr host int", { tools: { prHost: 5 } }],
  ["pr host templates", { tools: { prHost: { create: "gh pr create --title {title}", status: "gh pr view {number}", zzz: "x" } } }],
  ["pr host shlex error", { tools: { prHost: { create: "gh 'unterminated", status: 'gh "x', checks: "gh \\" } } }],
  ["pr host placeholder first", { tools: { prHost: { create: "{repo} x" } } }],
  ["pr host bad placeholder", { tools: { prHost: { create: "gh {nope}", status: "gh x{repo}", comments: "gh }" } } }],
  ["pr host empty", { tools: { prHost: { create: "", status: "   ", checks: "#", comments: "a".repeat(1025) } } }],
  ["pr host non-string", { tools: { prHost: { create: 5, find: [], search: null } } }],
  ["pr host quoted placeholder", { tools: { prHost: { create: 'gh "{title}" \'{repo}\'' } } }],
  ["pr host comment", { tools: { prHost: { create: "gh x # {nope}" } } }],
  ["display unknown preset", { displayNames: "nope" }],
  ["display preset ok", { displayNames: "plain", displayPresets: { plain: {} } }],
  ["display int", { displayNames: 5 }],
  ["display presets list", { displayNames: "x", displayPresets: [] }],
  ["unicode keys", { "ключ": 1, "😀": { "日本": 2 }, wait: { "ü": 3 } }],
  ["astral key sorting", { "\u{10000}": 1, "￿": 2, "a": 3 }],
  ["tools prHost glab", { tools: { prHost: "glab" } }],
];
for (const [name, layer] of SCHEMA_CASES) {
  add(`schema: ${name}`, ["validate", ...DIRS, "--json"], USER(layer));
  add(`schema (human): ${name}`, ["validate", ...DIRS], USER(layer));
}
add("schema: python float literal 1.0 through session", ["merged", ...DIRS, "--json", "--session-json", '{"wait": {"maxSeconds": 1.0}}']);
add("schema: -0.0 and big floats", ["merged", ...DIRS, "--json", "--session-json", '{"resources": {"maxLoadPerCore": -0.0, "minFreeDiskGB": 1e22}}']);
add("schema: float repr", ["merged", ...DIRS, "--json", "--session-json", '{"resources": {"maxLoadPerCore": 1e-7, "minFreeDiskGB": 123456789012345678}}']);
add("schema: float inf", ["validate", ...DIRS, "--json", "--session-json", '{"resources": {"maxLoadPerCore": Infinity}}']);

// JSON error forms
const BAD_JSON: [string, string][] = [
  ["empty", ""], ["lone brace", "{"], ["trailing comma", '{"a": 1,}'], ["single quote", "{'a': 1}"], ["extra data", "{} {}"], ["unterminated string", '{"a": "x'],
  ["bad escape", '{"a": "\\x"}'], ["control char", '{"a": "\n"}'], ["missing colon", '{"a" 1}'], ["missing comma", '{"a": 1 "b": 2}'], ["bad number", "{\"a\": 01}"],
  ["bad literal", "{\"a\": tru}"], ["lone surrogate escape", '{"a": "\\ud800"}'], ["bad unicode escape", '{"a": "\\u12"}'], ["nan", '{"a": NaN}'], ["minus", '{"a": -}'],
  ["multi line", '{\n"a": 1,\n"b": }\n'], ["bom", "﻿{}"], ["whitespace only", " \n "], ["null", "null"], ["number", "5"], ["string", '"x"'], ["bare key", "{a: 1}"],
  ["crlf error", '{\r\n"a": x}'], ["big exponent", '{"a": 1e999}'], ["deep nesting", "[".repeat(5000) + "]".repeat(5000)], ["nul char", '{"a": "\u0000"}'],
  ["invalid utf8", "ÿþ"],
];
for (const [name, text] of BAD_JSON) {
  add(`json error L2: ${name}`, ["validate", ...DIRS], { "../agent/foreman.json": text });
  if (!text.includes("\u0000")) add(`json error session: ${name}`, ["validate", ...DIRS, "--session-json", text]);
}
add("json error project --json", ["validate", ...DIRS, ...TP, "--json"], { ".pi/foreman.json": '{"a" 1}' });
add("json raw invalid utf8 bytes", ["validate", ...DIRS], { "../agent/foreman.json": "{\"a\": \"\u0080\"}" });

// non-dict values -> uncaught exceptions
const NONDICT: [string, unknown][] = [
  ["safety list", { safety: [] }],
  ["roles list", { roles: [] }],
  ["roles value list", { roles: { builder: [] } }],
  ["roles builder null", { roles: { builder: null } }],
  ["providers list", { providers: [] }],
  ["providers value int", { providers: { p: 5 } }],
  ["providers roles list", { providers: { p: { roles: [] } } }],
  ["providers role entry int", { providers: { p: { roles: { builder: 5 } } } }],
  ["tools list", { tools: [] }],
  ["tools null", { tools: null }],
  ["tools int", { tools: 5 }],
  ["sessions int", { sessions: 5 }],
  ["sessions list", { sessions: [] }],
  ["resources list", { resources: [] }],
  ["resources int", { resources: 5 }],
  ["resources null", { resources: null }],
  ["ceremony list", { ceremony: [] }],
  ["displayNames list", { displayNames: [] }],
  ["displayNames int", { displayNames: 5 }],
  ["displayNames null", { displayNames: null }],
  ["displayPresets int", { displayNames: "x", displayPresets: 5 }],
  ["displayPresets inner list", { displayNames: "x", displayPresets: { x: [] } }],
  ["displayPresets inner null", { displayNames: "x", displayPresets: { x: null } }],
  ["displayPresets inner int", { displayNames: "x", displayPresets: { x: 5 } }],
  ["tools.prHost list", { tools: { prHost: [] } }],
  ["gate list", { gate: [] }],
  ["trace list", { trace: [] }],
  ["retro int", { retro: 5 }],
  ["bridge list", { bridge: [] }],
  ["maxThinking list", { maxThinking: [] }],
  ["maxThinking int", { maxThinking: 5 }],
];
for (const [name, layer] of NONDICT) {
  for (const prov of [[], ["--provider", "p"]]) {
    add(`nondict L2 ${name} ${prov.length ? "provider" : ""}`, ["merged", ...DIRS, ...prov, "--json"], USER(layer));
    add(`nondict validate ${name} ${prov.length ? "provider" : ""}`, ["validate", ...DIRS, ...prov], USER(layer));
  }
  add(`nondict session ${name}`, ["merged", ...DIRS, "--json", "--session-json", J(layer)]);
  add(`nondict project ${name}`, ["merged", ...DIRS, ...TP, "--json"], PROJ(layer));
  add(`nondict resolve ${name}`, ["resolve", ...DIRS, "--role", "builder", "--provider", "p"], USER(layer));
  add(`nondict display-name ${name}`, ["display-name", ...DIRS, "--role", "builder"], USER(layer));
}

// the unreadable L1, workspace key related, paths
add("agent dir from env", ["merged", "--json"]);
add("agent dir from HOME", ["merged", "--json"], {}, { env: { PI_CODING_AGENT_DIR: "" } });
add("agent dir empty arg", ["merged", "--json", "--agent-dir", ""]);
add("project-dir empty", ["merged", ...DIRS, ...TP, "--project-dir", ""], PROJ({ quiet: true }));
add("project-dir missing", ["merged", ...DIRS, ...TP, "--project-dir", "nowhere"]);
add("trace.dir with NUL", ["validate", ...DIRS, ...TP, "--json"], PROJ({ trace: { dir: "a\u0000b" } }));
add("scratchDir with NUL", ["validate", ...DIRS, "--json"], USER({ ceremony: { scratchDir: "a\u0000b" } }));
add("session scratchDir with NUL", ["validate", ...DIRS, "--json", "--session-json", J({ ceremony: { scratchDir: "a\u0000b" } })]);
add("discovered L3 config path with NUL", ["merged", ...DIRS, "--json"], { "../agent/npm/node_modules/a/package.json": J({ pi: { foreman: { config: "c\u0000.json" } } }) });
add("l3 empty", ["merged", ...DIRS, "--l3", ""]);
add("l3 dir", ["merged", ...DIRS, "--l3", "."]);
add("l3 name dotted", ["merged", ...DIRS, "--l3", "x/y.z/foreman.json"], { "x/y.z/foreman.json": "{}" });
add("l3 trailing slash", ["merged", ...DIRS, "--l3", "x/"], {});
add("unicode paths", ["merged", ...DIRS, "--l3", "日本/ü😀.json", "--json"], { "日本/ü😀.json": J({ quiet: true }) });
add("symlink-ish dotdot", ["merged", ...DIRS, "--user-file", "a/../u.json", "--json"], { "u.json": "{}", "a/x": "" });
add("trusted project dir trace default", ["validate", ...DIRS, ...TP, "--project-dir", "p", "--json"], { "p/.pi/foreman.json": J({ trace: { dir: "t" } }), "p/.git/HEAD": "" });
add("trusted project git above", ["validate", ...DIRS, ...TP, "--project-dir", "p/q", "--json"], { "p/q/.pi/foreman.json": J({ trace: { dir: "../outside" }, ceremony: { scratchDir: ".workflow/scratch/z" } }), "p/.git/HEAD": "" });

// the unported ops
add("generate-subagents", ["generate-subagents", ...DIRS]);
add("apply-preset", ["apply-preset", "x"]);
add("apply-preset full", ["apply-preset", "x", "--foreman", "m", "--dry-run", "--agent-dir", A]);

/**
 * Cases where CPython 3.14 differs from the 3.13 the port models, on every platform: the JSON scanner has no nesting count (a stack-size check; 20000 brackets
 * parse and fail at the end) and an unhashable dict key says `cannot use 'list' as a dict key (...)`. A host Python >= 3.14 skips these cases only; the skip is
 * keyed by the version the Python found reports, never by platform.
 */
const HOST_DIFFERS = new Set(["--session-json deep", "nondict display-name displayNames list", "json error L2: deep nesting", "json error session: deep nesting"]);
const hostVersion = new Map<string, string>();
function hostSkip(py: { executable: string }): string | null {
  let v = hostVersion.get(py.executable);
  if (v === undefined) {
    const r = runChildSync(py.executable, ["-I", "-c", "import sys\nprint('%d.%d.%d' % sys.version_info[:3])"], { encoding: "utf8" });
    v = r.stdout.trim();
    hostVersion.set(py.executable, v);
  }
  const [major, minor] = v.split(".").map(Number);
  return major! > 3 || (major === 3 && minor! >= 14) ? `this Python is ${v}: its JSON nesting and unhashable-key text are 3.14's, the port models 3.13` : null;
}

describe("foreman_config.py parity", () => {
  for (const c of CASES) {
    if (c.argv[0] === "generate-subagents" || c.argv[0] === "apply-preset") continue;
    test(c.name, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      const why = HOST_DIFFERS.has(c.name) ? hostSkip(py) : null;
      if (why) return t.skip(why);
      const files = { ...PKG, ...c.files };
      const results = await runLive(py, { python: { script: SCRIPT }, main, argv: c.argv, files, env: c.env ?? {}, flagSets: c.flags ?? FLAGS });
      for (const r of results) assert.equal(r.comparison.equal, true, `${r.flags.join(" ")}: ${JSON.stringify(r.comparison.diffs).slice(0, 1500)}`);
    });
  }
});

describe("foreman_config missing package files", () => {
  test("missing defaults file: the OSError text and path equal Python's", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    // a copy of the script in a package root without config/: Python's ROOT is that directory, which lies outside the sandbox; the port reads it as missing
    const pkg = fs.realpathSync.native(mkTestTmp("pf-cfgroot-"));
    try {
      fs.mkdirSync(path.join(pkg, "scripts"));
      fs.copyFileSync(SCRIPT, path.join(pkg, "scripts", "foreman_config.py"));
      const own: PortMain = (argv, io: PortIo) => runConfigWith(argv, io, { root: pkg, platform: process.platform });
      for (const r of await runLive(py, { python: { script: path.join(pkg, "scripts", "foreman_config.py") }, main: own, argv: ["merged", ...DIRS], files: {}, flagSets: FLAGS })) {
        assert.equal(r.comparison.equal, true, JSON.stringify(r.comparison.diffs));
        assert.equal(r.ts.exit, 2);
        assert.match(r.ts.stderr, /No such file or directory: '.*foreman\.defaults\.json'/);
      }
    } finally {
      rmTestTmp(pkg);
    }
  });
  test("unreadable schema: the same message form", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const results = await runLive(py, { python: { script: SCRIPT }, main, argv: ["merged", ...DIRS], files: { "../pkg/config/foreman.defaults.json": DEFAULTS }, flagSets: [FLAGS[0]!] });
    assert.match(results[0]!.ts.stderr, /foreman\.schema\.json'\r?\n$/);
  });
  test("defaults file with bad JSON: ValueError text of the loader", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const results = await runLive(py, { python: { script: SCRIPT }, main, argv: ["merged", ...DIRS], files: { "../pkg/config/foreman.defaults.json": "{", "../pkg/config/foreman.schema.json": SCHEMA }, flagSets: [FLAGS[0]!] });
    assert.equal(results[0]!.ts.exit, 2);
    assert.match(results[0]!.ts.stderr, /^cannot read L1 defaults or schema: Expecting property name enclosed in double quotes: line 1 column 2 \(char 1\)\r?\n$/);
  });
});

describe("foreman_config argv", () => {
  test("configCommand names the subcommand", () => {
    assert.equal(configCommand(["merged"]), "merged");
    assert.equal(configCommand(["--json", "validate"]), "other");
    assert.equal(configCommand(["apply-preset", "x"]), "other");
    assert.equal(configCommand([]), "other");
  });
});

export { CASES };
