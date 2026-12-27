// Entries whose listing carries no type (d_type DT_UNKNOWN, as on some network, FUSE and old XFS file systems), on the real path of the running runtime:
// `scanNames` and the walk of `rmtree` (`children`). A preloaded library (fixtures/dtunknown.c, compiled here) rewrites the type of every listed name that
// starts with "dtu" in the C calls the runtime lists folders with; Node and Bun then build their entries from that listing themselves (Node looks such an entry
// up with lstat in `getDirent`). Run this file under each runtime (Node 22, Node 26, Bun): it starts a child of the same runtime with the library.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const MAC = process.platform === "darwin";
const POSIX = MAC || process.platform === "linux";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MARK = "-- the listings of the file root end here";

// The child: the file root's own calls first, then a mark in the log, then the runtime's own entries for the report.
const CHILD = `
const fs = await import("node:fs");
const { createFileRoot } = await import(process.env.DTU_KIT);
const dir = process.env.DTU_DIR;
const r = createFileRoot(dir, { cwd: dir });
const out = { scanNames: r.scanNames("s").sort((a, b) => (a.name < b.name ? -1 : 1)) };
try {
  await r.rmtree("t");
  out.rmtree = fs.existsSync(dir + "/t") ? "left" : "removed";
} catch (e) {
  out.rmtree = String(e.code ?? e.message);
}
fs.appendFileSync(process.env.DTU_LOG, ${JSON.stringify(MARK + "\n")});
const types = (all) => all.map((e) => [e.name, e.isDirectory(), e.isFile()]).sort();
out.readdir = types(fs.readdirSync(dir + "/s", { withFileTypes: true }));
const d = fs.opendirSync(dir + "/s");
const listed = [];
for (let e = d.readSync(); e; e = d.readSync()) listed.push(e);
d.closeSync();
out.opendir = types(listed);
process.stdout.write(JSON.stringify(out) + "\\n");
`;

test("an entry the system lists without a type: scanNames and rmtree still tell a folder from a file", { skip: !POSIX && "POSIX only: a Windows listing always carries the type" }, (t) => {
  const runtime = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`;
  const tmp = fs.realpathSync.native(mkTestTmp("pf-dtu-"));
  try {
    const lib = path.join(tmp, MAC ? "dtu.dylib" : "dtu.so");
    const cc = process.env.CC || "cc";
    const built = spawnSync(cc, [...(MAC ? ["-dynamiclib", "-Wno-deprecated-declarations"] : ["-shared", "-fPIC"]), "-o", lib, path.join(HERE, "fixtures", "dtunknown.c"), ...(MAC ? [] : ["-ldl"])], { encoding: "utf8" });
    if (built.error || built.status !== 0) {
      t.skip(`no C compiler to build the preload (${cc}): ${built.error?.message ?? built.stderr.trim().split("\n")[0]}`);
      return;
    }
    const dir = path.join(tmp, "tree");
    fs.mkdirSync(path.join(dir, "s", "dtu-sub"), { recursive: true });
    fs.writeFileSync(path.join(dir, "s", "dtu-file"), "");
    fs.mkdirSync(path.join(dir, "t", "dtu-sub", "dtu-inner"), { recursive: true });
    fs.writeFileSync(path.join(dir, "t", "dtu-sub", "dtu-inner", "dtu-file"), "");
    fs.writeFileSync(path.join(dir, "t", "dtu-top"), "");
    const log = path.join(tmp, "dtu.log");
    const env = { ...process.env, [MAC ? "DYLD_INSERT_LIBRARIES" : "LD_PRELOAD"]: lib, DTU_LOG: log, DTU_DIR: dir, DTU_KIT: pathToFileURL(path.join(HERE, "..", "paritykit.ts")).href };
    const args = process.versions.bun ? ["-e", CHILD] : ["--input-type=module", "-e", CHILD];
    const child = spawnSync(process.execPath, args, { env, encoding: "utf8" });
    assert.equal(child.status, 0, `child failed: ${child.stderr}`);
    const lines = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n") : [];
    const ours = lines.slice(0, Math.max(0, lines.indexOf(MARK)));
    const calls = (part: string[]): string => [...new Set(part.filter((l) => l.endsWith(" dtu-sub")).map((l) => l.split(" ")[0]))].join(", ") || "no call";
    const out = JSON.parse(child.stdout.trim().split("\n").at(-1)!) as Record<string, unknown>;
    // The facts for the report: the calls the type was made unknown in, for the file root and then for the runtime's own entries, and what those entries said.
    console.log(`${runtime} ${process.platform}: unknown in ${calls(ours)}; for the runtime's own entries in ${calls(lines.slice(lines.indexOf(MARK) + 1))}: ${JSON.stringify({ readdir: out.readdir, opendir: out.opendir })}`);
    if (!ours.some((l) => l.endsWith(" dtu-sub"))) {
      t.skip(`${runtime}: the type could not be made unknown: this runtime lists folders without the C calls the preload hooks`);
      return;
    }
    assert.ok(ours.some((l) => l.endsWith(" dtu-inner")), "rmtree's walk listed with unknown types too");
    assert.deepEqual(out.scanNames, [{ name: "dtu-file", dir: false, file: true }, { name: "dtu-sub", dir: true, file: false }]);
    assert.equal(out.rmtree, "removed");
  } finally {
    rmTestTmp(tmp);
  }
});
