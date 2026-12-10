// The registered `main` in the sandbox the shadow worker builds (paritykit runPortOnRecord: createFileRoot(sandbox.dir)): the package's config files are not
// below the sandbox, a record keeps its read of them under `<sandbox>/other/<package path>`, and Python exits 0 there.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { PORTS } from "../parity-ports.ts";
import { createFileRoot } from "../paritykit.ts";
import { PACKAGE_ROOT } from "../foreman-config-cli.ts";

function ioOf(dir: string, cwd: string, env: Record<string, string>) {
  return {
    spawn: async () => {
      throw new Error("spawn");
    },
    fs: createFileRoot(dir, { cwd }),
    now: () => 0,
    stdin: "",
    env,
    cwd,
    fetch: async () => {
      throw new Error("fetch");
    },
  };
}

test("registered main finds the package files where a record's read of them lands in the sandbox", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-cfgsb-")));
  try {
    const cwd = path.join(dir, "cwd");
    fs.mkdirSync(path.join(dir, "agent"), { recursive: true });
    fs.mkdirSync(cwd);
    const other = path.join(dir, "other", ...PACKAGE_ROOT.replace(/^([A-Za-z]):/, "$1").split(/[\\/]/).filter(Boolean), "config");
    fs.mkdirSync(other, { recursive: true });
    for (const f of ["foreman.defaults.json", "foreman.schema.json"]) fs.copyFileSync(path.join(PACKAGE_ROOT, "config", f), path.join(other, f));
    const main = await PORTS.foreman_config!.load();
    const r = await main(["merged", "--json"], ioOf(dir, cwd, { PI_CODING_AGENT_DIR: path.join(dir, "agent") }));
    assert.equal(r.exit, 0, `port exit ${r.exit}: ${r.stderr}`);
    assert.match(r.stdout, /"layers"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("registered main with no package files in the sandbox: unreadable L1, exit 2 like a missing file", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-cfgsb-")));
  try {
    const cwd = path.join(dir, "cwd");
    fs.mkdirSync(cwd);
    const main = await PORTS.foreman_config!.load();
    const r = await main(["merged", "--json"], ioOf(dir, cwd, { PI_CODING_AGENT_DIR: path.join(dir, "agent") }));
    assert.equal(r.exit, 2);
    assert.match(r.stderr, /cannot read L1 defaults or schema/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
