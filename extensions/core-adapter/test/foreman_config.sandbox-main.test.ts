// The registered `main` in the sandbox the shadow worker builds: real records run through `runPortOnRecord`. The record's read of the package's config files is
// where the sandbox puts it (under the sandbox home, under the repo top, or under `other/`), and `io.packageRoot` tells `main` where: Python exits 0 and prints the
// live result in each case. Without the package files in the sandbox: exit 2 like a missing file.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { PORTS } from "../parity-ports.ts";
import { createFileRoot, emptyRecord, throwingFetch, type ParityRecord, type PortIo } from "../paritykit.ts";
import { PACKAGE_ROOT } from "../foreman-config-cli.ts";
import { runPortOnRecord } from "./_parity.ts";

const FILES = ["foreman.defaults.json", "foreman.schema.json"];
const text = (f: string): string => fs.readFileSync(path.join(PACKAGE_ROOT, "config", f), "utf8");

function recordOf(roots: { home: string; repoTop: string }, withFiles: boolean): ParityRecord {
  const r = emptyRecord();
  r.module = "foreman_config";
  r.entry = "adapter";
  r.argv = ["merged", "--json"];
  r.roots = { home: roots.home, repoTop: roots.repoTop, agentDir: "/pf-rec-other/agent", cwd: "/pf-rec-other/cwd", tmp: "/pf-rec-other/tmp" };
  r.cwd = "/pf-rec-other/cwd";
  if (withFiles) r.reads = FILES.map((f) => ({ path: path.join(PACKAGE_ROOT, "config", f), blob: text(f) }));
  return r;
}

/**
 * The result of the live run (`io.fs` at the file-system root of the temp folder's drive) with an empty agent dir and cwd, paths of its temp folder made neutral.
 * The package files are read from a copy inside the temp folder (`io.packageRoot`): on Windows the package may lie on another drive than the temp folder, and a
 * file root holds one drive only.
 */
async function liveStdout(): Promise<string> {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-cfglive-")));
  try {
    fs.mkdirSync(path.join(dir, "agent"));
    fs.mkdirSync(path.join(dir, "cwd"));
    fs.mkdirSync(path.join(dir, "pkg", "config"), { recursive: true });
    for (const f of FILES) fs.writeFileSync(path.join(dir, "pkg", "config", f), text(f));
    const io: PortIo = {
      spawn: async () => {
        throw new Error("spawn");
      },
      fs: createFileRoot(path.parse(dir).root, { cwd: path.join(dir, "cwd") }),
      now: () => 0,
      stdin: "",
      env: { PI_CODING_AGENT_DIR: path.join(dir, "agent") },
      cwd: path.join(dir, "cwd"),
      fetch: throwingFetch,
      packageRoot: path.join(dir, "pkg"),
    };
    const r = await (await PORTS.foreman_config!.load())(["merged", "--json"], io);
    assert.equal(r.exit, 0, r.stderr);
    return r.stdout.split(dir).join("<D>");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const cases: [string, { home: string; repoTop: string }][] = [
  ["the package below the recorded home (the usual install)", { home: path.dirname(PACKAGE_ROOT), repoTop: "/pf-rec-other/repo" }],
  ["the package below the recorded repo top", { home: "/pf-rec-other/home", repoTop: path.dirname(PACKAGE_ROOT) }],
  ["the package outside every recorded root", { home: "/pf-rec-other/home", repoTop: "/pf-rec-other/repo" }],
];

for (const [name, roots] of cases) {
  test(`registered main in a replay sandbox: ${name}: exit 0, the live stdout`, async () => {
    const main = await PORTS.foreman_config!.load();
    const run = await runPortOnRecord(main, recordOf(roots, true));
    try {
      assert.equal(run.observed.exit, 0, `port exit ${run.observed.exit}: ${run.observed.stderr}`);
      assert.equal(run.observed.stdout.split(run.sandbox.roots.agentDir).join("<A>").split(run.sandbox.roots.cwd).join("<C>").includes('"layers"'), true);
      const live = (await liveStdout()).replace(/<D>\/agent/g, "<A>").replace(/<D>\/cwd/g, "<C>");
      assert.equal(run.observed.stdout.split(run.sandbox.roots.agentDir).join("<A>").split(run.sandbox.roots.cwd).join("<C>"), live);
    } finally {
      run.sandbox.remove();
    }
  });
}

test("registered main in a replay sandbox without the package files: unreadable L1, exit 2 like a missing file", async () => {
  const main = await PORTS.foreman_config!.load();
  const run = await runPortOnRecord(main, recordOf({ home: path.dirname(PACKAGE_ROOT), repoTop: "/pf-rec-other/repo" }, false));
  try {
    assert.equal(run.observed.exit, 2);
    assert.match(run.observed.stderr, /cannot read L1 defaults or schema/);
  } finally {
    run.sandbox.remove();
  }
});
