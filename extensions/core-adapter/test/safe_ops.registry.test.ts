// The registry entry of the safe_ops port: its operations, its files and its data. Its behaviour is checked by the safe_ops parity tests.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { NOT_PORTED } from "../board.ts";
import { moduleData, opOfRecord, PORTS } from "../parity-ports.ts";
import { emptyRecord, tempMap } from "../paritykit.ts";
import { main } from "../safe-ops.ts";

const DIR = "extensions/core-adapter/";
/** Modules the port loads without depending on what they do, with the names it takes from them. */
const LEFT_OUT: Record<string, string> = { "board.ts": "NOT_PORTED", "pyshlex.ts": "ShlexValueError", "parityhookjson.ts": "flagsArgv, isNullDeviceWrite, isObj, strOf" };

test("the entry loads the port and names the operation of a request", async () => {
  const entry = PORTS.safe_ops!;
  assert.equal(await entry.load(), main);
  assert.equal(entry.unrecorded, undefined);
  const op = (stdin: string): string => opOfRecord("safe_ops", { ...emptyRecord(), stdin });
  for (const n of ["move", "copy", "worktree_remove", "status", "log", "diff_stat", "branch_state"]) assert.equal(op(JSON.stringify({ op: n })), n);
  for (const s of ['{"op":"worktree_add"}', '{"op":"commit_ci"}', '{"op":"pr_create"}', '{"op":3}', "null", "no json", ""]) assert.equal(op(s), "other", s);
});

test("an operation that is not ported touches nothing", async () => {
  const io = new Proxy({} as Parameters<typeof main>[1], {
    get: (_t, key) => {
      if (key === "stdin") return stdin;
      if (key === "stdoutSurrogateEscape") return undefined;
      throw new Error(`the port asked for ${String(key)}`);
    },
  });
  let stdin = "";
  for (const op of ["worktree_add", "commit_ci"]) {
    stdin = JSON.stringify({ op, args: {} });
    assert.equal(await main([], io), NOT_PORTED, op);
  }
});

test("the files are every module the port takes a value from, but the ones left out", () => {
  const seen = new Set<string>();
  const follow = (name: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    const text = fs.readFileSync(path.resolve(import.meta.dirname, "..", name), "utf8");
    for (const [, clause, from] of text.matchAll(/^(?:import|export)\s+(?!type\b)([^;]*?)\s*from\s+"\.\/([^"]+)"/gm)) {
      const values = clause!.replace(/[{}]/g, "").split(",").map((x) => x.trim()).filter((x) => x && !x.startsWith("type "));
      if (values.length === 0) continue;
      if (from! in LEFT_OUT) assert.equal(values.join(", "), LEFT_OUT[from!], `${name} takes more from ${from}`);
      else follow(from!);
    }
  };
  follow("safe-ops.ts");
  // the spawner is handed in, so no import leads to it
  assert.deepEqual([...PORTS.safe_ops!.files].sort(), [...seen, "spawn.ts"].map((f) => DIR + f).sort());
});

test("the hooks folder is the one volatile name", () => {
  const { volatile, badVolatile, rules, roots } = moduleData("safe_ops");
  assert.deepEqual([badVolatile, rules, roots], [[], [], []]);
  assert.deepEqual(volatile.map((v) => v.name), ["nohooks-folder"]);
  assert.match("core.hooksPath=/tmp/pf-nohooks-a1b2_c3d", volatile[0]!.pattern);
});

test("a port's probe of the temp folder is not numbered while its git calls are matched", () => {
  const probe = "/T/tmpab_12345";
  const hooks = "/T/pf-nohooks-a1b2_c3d";
  const names = (blob: string, file = probe): string[] => tempMap([{ op: "write", path: file, blob }, { op: "remove", path: file }, { op: "mkdir", path: hooks }], "/T").names;
  assert.deepEqual(names("blat"), [hooks]);
  assert.deepEqual(names("other"), [probe, hooks]);
  assert.deepEqual(names("blat", "/T/notes"), ["/T/notes", hooks]);
});
