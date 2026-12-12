// Tests of the argparse additions of ledgerargs.ts for step 08: the `append` action, `parents=[common]`, `add_help=False`, `add_parser` without help, and
// required options, checked against CPython's argparse on the parser of scripts/foreman_config.py (build_parser, lines 1556-1581 there).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { ArgExit, Parser, SUPPRESS, type Namespace } from "../ledgerargs.ts";
import { needPython } from "./_parity.ts";

function configParser(): Parser {
  const common = new Parser("common", undefined, 80, false);
  common.addOption(["--agent-dir"], { kind: "store", dest: "agent_dir", nargs: null, default: null });
  common.addOption(["--project-dir"], { kind: "store", dest: "project_dir", nargs: null, default: null });
  common.addOption(["--trusted-project"], { kind: "storeTrue", dest: "trusted_project", nargs: 0, default: false });
  common.addOption(["--session-json"], { kind: "store", dest: "session_json", nargs: null, default: null });
  common.addOption(["--l3"], { kind: "append", dest: "l3", nargs: null, default: [] });
  common.addOption(["--json"], { kind: "storeTrue", dest: "json", nargs: 0, default: false });
  const p = new Parser("foreman_config", undefined, 80);
  const sub = p.addSubparsers("cmd");
  sub.required = true;
  for (const name of ["merged", "validate"]) {
    const s = p.addParser(sub, name, undefined, [common]);
    s.addOption(["--user-file"], { kind: "store", dest: "user_file", nargs: null, default: null, help: "read this file as the user layer (L2) instead of <agent dir>/foreman.json" });
    s.addOption(["--provider"], { kind: "store", dest: "provider", nargs: null, default: null });
  }
  let s = p.addParser(sub, "resolve", undefined, [common]);
  s.addOption(["--role"], { kind: "store", dest: "role", nargs: null, default: null }).required = true;
  s.addOption(["--provider"], { kind: "store", dest: "provider", nargs: null, default: null }).required = true;
  p.addParser(sub, "generate-subagents", undefined, [common]);
  s = p.addParser(sub, "display-name", undefined, [common]);
  s.addOption(["--role"], { kind: "store", dest: "role", nargs: null, default: null }).required = true;
  return p;
}

function ts(argv: string[]): { ns: Record<string, unknown> | null; exit: number; stderr: string; stdout: string } {
  try {
    const ns: Namespace = configParser().parseArgs(argv);
    return { ns: Object.fromEntries(ns), exit: 0, stderr: "", stdout: "" };
  } catch (e) {
    if (e instanceof ArgExit) return { ns: null, exit: e.code, stderr: e.stderr, stdout: e.stdout };
    throw e;
  }
}

test("append: repeated options collect in order, the default list is kept and not shared between parses", () => {
  const a = ts(["merged", "--l3", "x", "--l3=y", "--json"]);
  assert.deepEqual(a.ns?.l3, ["x", "y"]);
  assert.equal(a.ns?.json, true);
  const b = ts(["merged"]);
  assert.deepEqual(b.ns?.l3, []);
  assert.equal(b.ns?.cmd, "merged");
  assert.deepEqual(ts(["merged", "--l3"]).stderr.split("\n").at(-2), "foreman_config merged: error: argument --l3: expected one argument");
  assert.equal(SUPPRESS, "==SUPPRESS==");
});

test("parents: the shared options exist in every sub-parser and each sub-parser has its own -h", () => {
  for (const cmd of ["merged", "validate", "resolve --role r --provider p", "generate-subagents", "display-name --role r"]) {
    const r = ts([...cmd.split(" "), "--agent-dir", "/a", "--trusted-project", "--l3", "q"]);
    assert.equal(r.exit, 0, cmd);
    assert.equal(r.ns?.agent_dir, "/a");
    assert.deepEqual(r.ns?.l3, ["q"]);
  }
  const h = ts(["display-name", "-h"]);
  assert.equal(h.exit, 0);
  assert.match(h.stdout, /--agent-dir AGENT_DIR/);
  assert.match(h.stdout, /--l3 L3/);
});

// (an invalid sub-command name is left out: its quoting of the choices is the known parity exception of step 02, see ledgerargs.ts getValues)
const ARGVS: string[][] = [
  [],
  ["merged"],
  ["merged", "--l3", "a", "--l3", "b", "--user-file", "u", "--provider", "p", "--json", "--trusted-project", "--agent-dir", "x", "--project-dir", "y", "--session-json", "{}"],
  ["merged", "--l"],
  ["merged", "--l3=a", "--l3"],
  ["merged", "--user", "f"],
  ["resolve"],
  ["resolve", "--role", "r"],
  ["resolve", "--provider", "p", "--role", "r", "--json"],
  ["resolve", "--role"],
  ["display-name"],
  ["display-name", "--role", "r", "extra"],
  ["validate", "--nope"],
  ["generate-subagents", "--json", "--l3", "z"],
  ["generate-subagents", "--j", "--agent-d", "k"],
  ["merged", "--trusted-project=1"],
  ["merged", "--", "--json"],
  ["--json", "merged"],
];

test("the config parser agrees with argparse on 18 argv lists (namespace, exit code, error text)", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const script = String.raw`
import argparse, contextlib, io, json, sys
common = argparse.ArgumentParser(add_help=False)
common.add_argument("--agent-dir")
common.add_argument("--project-dir")
common.add_argument("--trusted-project", action="store_true")
common.add_argument("--session-json")
common.add_argument("--l3", action="append", default=[])
common.add_argument("--json", action="store_true")
def build():
    p = argparse.ArgumentParser(prog="foreman_config")
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("merged", "validate"):
        s = sub.add_parser(name, parents=[common])
        s.add_argument("--user-file", help="read this file as the user layer (L2) instead of <agent dir>/foreman.json")
        s.add_argument("--provider")
    s = sub.add_parser("resolve", parents=[common])
    s.add_argument("--role", required=True)
    s.add_argument("--provider", required=True)
    sub.add_parser("generate-subagents", parents=[common])
    s = sub.add_parser("display-name", parents=[common])
    s.add_argument("--role", required=True)
    return p
out = []
for argv in json.load(sys.stdin):
    err = io.StringIO()
    so = io.StringIO()
    try:
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(so):
            ns = build().parse_args(argv)
        out.append({"ns": vars(ns), "exit": 0, "stderr": "", "stdout": ""})
    except SystemExit as e:
        out.append({"ns": None, "exit": e.code, "stderr": err.getvalue(), "stdout": so.getvalue()})
print(json.dumps(out))
`;
  const r = spawnSync(py.executable, ["-X", "utf8", "-I", "-c", script], { input: JSON.stringify(ARGVS), encoding: "utf8", env: { ...process.env, COLUMNS: "80" } });
  assert.equal(r.status, 0, r.stderr);
  const expected = JSON.parse(r.stdout) as unknown[];
  assert.deepEqual(
    ARGVS.map((a) => ts(a)),
    expected,
  );
});
