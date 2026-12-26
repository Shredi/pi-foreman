// What Node and Python 3.13 do for the same file situation on the running OS (step 09, before the safe-ops port relies on it).
// Each row prints one line `SAFEOPS-PROBE {json}`; cut them out of a log with: grep -o 'SAFEOPS-PROBE {.*}' | cut -c15-
// (node's TAP reporter doubles a backslash, so rows hold none on purpose: relative names and error codes, never a path).
// The test asserts only that a row ran. A row that could not run prints `notProven` with the reason and is skipped, never passed.
// The recorded outputs are fixtures/safeops-os-probe.<os>.jsonl.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { needPython } from "./_parity.ts";
import { attempt, codeOf, inTemp, kindOf, make, NotProven, PY_KIND, py, tree, usePython, volumeOf, withMount, type Json } from "./_oskinds.ts";

interface Row { node: Json; python: Json; same: boolean }

/** The name of every row, also of those that are skipped on this OS. */
const ROWS: string[] = [];
/** Prints the row and settles its test. */
function row(name: string, run: () => Row): void {
  ROWS.push(name);
  test(`os probe: ${name}`, async (t) => {
    const info = await needPython(t);
    if (!info) return;
    usePython(info.executable);
    const bun = process.versions.bun;
    const on = { os: process.platform, ...(bun ? { bun } : { node: process.versions.node }), python: info.version };
    const print = (v: Json): void => console.log(`SAFEOPS-PROBE ${JSON.stringify({ row: name, on, ...v }, (_k, x: unknown) => (typeof x === "bigint" ? `${x}n` : x))}`);
    let result: Row;
    try {
      result = run();
    } catch (e) {
      if (!(e instanceof NotProven)) throw e;
      print({ notProven: e.message });
      t.skip(`not proven: ${e.message}`);
      return;
    }
    print({ ...result });
    assert.ok(result.node && result.python);
  });
}

/** The same operation by Node and by Python, each in its own fresh folder: the error and what is there afterwards. */
function operation(name: string, setup: (dir: string) => void, node: (at: (n: string) => string) => void, code: string): void {
  row(name, () => {
    const mine = inTemp((dir) => {
      setup(dir);
      return { ...attempt(() => node((n) => path.join(dir, n))), after: tree(dir) };
    });
    const theirs = inTemp((dir) => {
      setup(dir);
      return { ...py(dir, `out(attempt(lambda: ${code}))`), after: tree(dir) } as { code?: unknown; after: Json };
    });
    return { node: mine, python: theirs, same: mine.code === theirs.code && isDeepStrictEqual(mine.after, theirs.after) };
  });
}

for (const onto of ["file", "dangling-link"] as const) {
  operation(`hard link onto ${onto}`, (d) => { make(d, "src", "file"); make(d, "dst", onto); },
    (at) => fs.linkSync(at("src"), at("dst")), `os.link("src", "dst")`);
  operation(`exclusive create onto ${onto}`, (d) => make(d, "dst", onto),
    (at) => fs.closeSync(fs.openSync(at("dst"), "wx")), `open("dst", "xb").close()`);
}

for (const src of ["file", "folder", "file-link", "folder-link", "junction"] as const) {
  for (const onto of ["file", "empty-folder"] as const) {
    operation(`rename ${src} onto ${onto}`, (d) => { make(d, "src", src); make(d, "dst", onto); },
      (at) => fs.renameSync(at("src"), at("dst")), `os.rename("src", "dst")`);
  }
}

operation("unlink read-only-file", (d) => make(d, "entry", "read-only-file"), (at) => fs.unlinkSync(at("entry")), `os.unlink("entry")`);
operation("rmdir read-only-folder", (d) => make(d, "entry", "read-only-folder"), (at) => fs.rmdirSync(at("entry")), `os.rmdir("entry")`);
for (const kind of ["file-link", "folder-link", "junction", "read-only-file-link", "read-only-folder-link", "read-only-junction", "marked-file", "marked-folder"] as const) {
  operation(`unlink ${kind}`, (d) => make(d, "entry", kind), (at) => fs.unlinkSync(at("entry")), `os.unlink("entry")`);
  operation(`rmdir ${kind}`, (d) => make(d, "entry", kind), (at) => fs.rmdirSync(at("entry")), `os.rmdir("entry")`);
}

/** What each side can know about `dir`/entry without opening it. `fields` adds every number of Node's lstat. */
function look(dir: string, fields: boolean): Row {
  const p = path.join(dir, "entry");
  const node: Json = { dirent: kindOf(fs.readdirSync(dir, { withFileTypes: true }).find((e) => e.name === "entry")!), readlink: attempt(() => void fs.readlinkSync(p)).code ?? "ok" };
  try {
    const st = fs.lstatSync(p, { bigint: true });
    node.kind = kindOf(st);
    node.mode = (Number(st.mode) & 0o7777).toString(8);
    node.devOfParent = st.dev === fs.lstatSync(dir, { bigint: true }).dev;
    if (fields) Object.assign(node, { lstat: Object.fromEntries(Object.entries(fs.lstatSync(p))), lstatBigint: Object.fromEntries(Object.entries(st)) });
  } catch (e) {
    node.kind = `unreadable ${codeOf(e)}`;
  }
  const theirs = py(dir, `${PY_KIND}
import safe_ops
st = os.lstat("entry")
out({"kind": kind(st.st_mode), "mode": "%o" % stat.S_IMODE(st.st_mode), "devOfParent": st.st_dev == os.lstat(".").st_dev, "isLink": safe_ops.is_link("entry"), "ismount": os.path.ismount("entry"),
     "attributes": getattr(st, "st_file_attributes", None), "reparseTag": getattr(st, "st_reparse_tag", None)})`);
  return { node, python: theirs, same: node.kind === theirs.kind && node.devOfParent === theirs.devOfParent };
}

for (const kind of ["file", "folder", "file-link", "folder-link", "junction", "marked-file", "marked-folder", "fifo", "socket"] as const) {
  row(`lstat ${kind}`, () => inTemp((dir) => {
    make(dir, "entry", kind);
    return look(dir, kind.startsWith("marked"));
  }));
}

row("directory order", () => inTemp((dir) => {
  for (const n of ["b", "a", "C", "d", "10", "9", "_x", "é", "Z", "y.txt", ".dot", "~t"]) fs.writeFileSync(path.join(dir, n), "");
  const opened: string[] = [];
  const handle = fs.opendirSync(dir);
  for (let e = handle.readSync(); e; e = handle.readSync()) opened.push(e.name);
  handle.closeSync();
  const node = { readdir: fs.readdirSync(dir), opendir: opened };
  const theirs = py(dir, `out({"listdir": os.listdir("."), "scandir": [e.name for e in os.scandir(".")]})`);
  return { node, python: theirs, same: isDeepStrictEqual(node.readdir, theirs.listdir) };
}));

for (const which of ["same volume", "other volume"] as const) {
  const volume = (): string => volumeOf(which);
  row(`lstat mounted ${which}`, () => withMount(volume(), (dir) => look(dir, true)));
  /**
   * A delete of the mount point. On the same volume a file of our own, beside the mount point, is on the mounted volume too: it is read through the mount
   * first, so its survival proves that the delete takes the mount point and not what the volume holds. The other volume is never read, written or listed.
   */
  const deletes = (name: string, node: (p: string) => void, code: string): void => row(`${name} mounted ${which}`, () => {
    const id = volume();
    const side = (act: (dir: string) => Json): Json => withMount(id, (dir) => {
      const file = path.join(dir, "kept");
      try {
        const proof: Json = {};
        if (which === "same volume") {
          fs.writeFileSync(file, "kept");
          const real = fs.realpathSync.native(dir);
          proof.seenThroughMount = fs.readFileSync(path.join(dir, "entry", path.relative(path.parse(real).root, real), "kept"), "utf8") === "kept";
        }
        // Only the entry itself is looked at afterwards.
        const result: Json = { ...act(dir), after: attempt(() => void fs.lstatSync(path.join(dir, "entry"))).code ?? "still there", ...proof };
        if (which === "same volume") {
          result.fileStays = fs.existsSync(file) && fs.readFileSync(file, "utf8") === "kept";
          assert.deepEqual([result.seenThroughMount, result.fileStays], [true, true], "the file on the mounted volume must be there before and after");
        }
        return result;
      } finally {
        fs.rmSync(file, { force: true });
      }
    });
    const mine = side((dir) => attempt(() => node(path.join(dir, "entry"))));
    const theirs = side((dir) => py(dir, `out(attempt(lambda: ${code}))`));
    return { node: mine, python: theirs, same: mine.code === theirs.code && mine.after === theirs.after };
  });
  deletes("rmdir", fs.rmdirSync, `os.rmdir("entry")`);
  deletes("unlink", fs.unlinkSync, `os.unlink("entry")`);
}

const recorded = (os: string): string[] =>
  fs.readFileSync(path.join(import.meta.dirname, "fixtures", `safeops-os-probe.${os}.jsonl`), "utf8").split("\n").filter((l) => l.trim() !== "");
/** Fails unless `lines` hold every row of this probe exactly once for each runtime in them. A row that was skipped is there with its reason. */
function assertComplete(os: string, lines: string[]): void {
  const runs = new Map<string, string[]>();
  for (const line of lines) {
    const { row: name, on } = JSON.parse(line) as { row: string; on: { os: string } };
    assert.equal(on.os, os);
    const run = JSON.stringify(on);
    runs.set(run, [...(runs.get(run) ?? []), name]);
  }
  assert.ok(runs.size > 0, `${os}: no rows`);
  for (const [run, names] of runs) assert.deepEqual({ run, rows: names.sort() }, { run, rows: [...ROWS].sort() });
}
for (const os of ["darwin", "linux", "win32"]) {
  test(`the recorded outputs hold exactly the rows of this probe, once for each runtime: ${os}`, () => assertComplete(os, recorded(os)));
}
test("a recorded output without rows, without one of them or with one twice is not complete", () => {
  const lines = recorded("win32");
  assert.throws(() => assertComplete("win32", []), /win32: no rows/);
  assert.throws(() => assertComplete("win32", lines.slice(1)), assert.AssertionError);
  assert.throws(() => assertComplete("win32", [...lines, lines[0]!]), assert.AssertionError);
});
