// File names that are not UTF-8 (a raw byte is the lone surrogate U+DC00 + byte) in the file root and in the path helpers the ports use. Bun's node:path writes U+FFFD
// for such a character, which is the name of another file. The path text is proven on every POSIX system; the files themselves only where the file system takes such
// names (Linux; APFS refuses them), so there the disk rows are skipped.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { inFileRoot } from "../configvalue.ts";
import { type CompatRoot, realpath as compatRealpath } from "../fsroot-compat.ts";
import { createFileRoot, type Effect, encodeSurrogateEscapes } from "../paritykit.ts";
import { pyAbspath } from "../pypath.ts";
import { rawPath } from "../rawpath.ts";
import { membersOn, rootAt } from "./_fsroot.ts";
import { inTemp, inTempAsync } from "./_oskinds.ts";

const win = process.platform === "win32";
const posix = { skip: win && "a name Windows cannot hold" };
const RAW = "a\udcffb";
const ALIAS = "a\ufffdb";

test("on Windows the helper is node:path itself", { skip: !win && "Windows" }, () => assert.equal(rawPath, path));

test("each function gives the text Node gives, whatever lone surrogates it holds", posix, () => {
  assert.equal(rawPath.resolve("/r", `../${RAW}/.`, "\ud800"), `/${RAW}/\ud800`);
  assert.equal(rawPath.join("/r", RAW, "..", "x\udc80"), "/r/x\udc80");
  assert.equal(rawPath.normalize(`/r//${RAW}/./c/`), `/r/${RAW}/c/`);
  assert.equal(rawPath.dirname(`/r/${RAW}/c`), `/r/${RAW}`);
  assert.equal(rawPath.basename(`/r/${RAW}`), RAW);
  assert.equal(rawPath.relative(`/r/${RAW}/x`, `/r/${ALIAS}`), `../../${ALIAS}`);
  assert.equal(rawPath.relative(`/r/${ALIAS}`, `/r/${RAW}`), `../${RAW}`);
  assert.deepEqual(rawPath.parse(`/r/${RAW}.x`), { root: "/", dir: "/r", base: `${RAW}.x`, ext: ".x", name: RAW });
  assert.equal(rawPath.basename(`/r/${RAW}.x`, ".x"), RAW);
  assert.equal(rawPath.posix.join(RAW, "c"), `${RAW}/c`);
  // the text of a Windows path, which a port works out on any system
  assert.equal(rawPath.win32.resolve("C:\\r", RAW), `C:\\r\\${RAW}`);
  assert.equal(rawPath.win32.dirname(`C:\\${RAW}\\c`), `C:\\${RAW}`);
  // the stand-in the helper uses is a character a name may hold
  assert.equal(rawPath.join("\u0001dcff", "\u0001", RAW), `\u0001dcff/\u0001/${RAW}`);
});

test("random paths: the same as node:path of Node, where a raw name is any other name", posix, () => {
  const parts = ["/", "//", "..", ".", "a", RAW, ALIAS, "\udc80", "\ud800x", "\u0001", "\u{1f600}", "..\udcff", ".\udcff", " ", ""];
  // private characters in place of the lone surrogates: Bun keeps those
  const plain = (s: string): string => s.replace(/[\ud800-\udfff]/gu, (c) => String.fromCharCode(c.charCodeAt(0) - 0xd800 + 0xe000));
  let seed = 7;
  const next = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
  const some = (): string => Array.from({ length: 1 + next(6) }, () => parts[next(parts.length)]).join(next(2) ? "/" : "");
  for (let i = 0; i < 3000; i++) {
    const [a, b] = [`/${some()}`, some()];
    for (const f of ["resolve", "join", "relative"] as const) assert.equal(plain(rawPath[f](a, b)), path[f](plain(a), plain(b)), JSON.stringify([f, a, b]));
    for (const f of ["normalize", "dirname", "basename"] as const) assert.equal(plain(rawPath[f](b)), path[f](plain(b)), JSON.stringify([f, b]));
  }
});

test("the file root and the path helpers keep the name in every text they give", posix, () => inTemp((dir) => {
  const effects: Effect[] = [];
  const r = rootAt(dir, (e) => effects.push(e));
  const at = `${r.root}/${RAW}`;
  assert.equal(r.resolve(RAW), at);
  assert.equal(r.resolve(`x/../${RAW}/.`), at);
  assert.equal(r.realpathRaw!(`${RAW}/../${RAW}/c`), `${at}/c`);
  assert.equal(r.realpath(RAW), at);
  assert.equal(createFileRoot(dir, { cwd: at }).resolve("c"), `${at}/c`);
  assert.equal(compatRealpath({ ...r, realpath: undefined } as CompatRoot, `${RAW}/d/../e`), `${at}/e`);
  const loop = { ...r, realpath: undefined, readlink: () => `${RAW}/x` } as CompatRoot;
  assert.ok(compatRealpath(loop, RAW).startsWith(`${at}/x`));
  assert.equal(pyAbspath("linux", "/r", `x/../${RAW}`), `/r/${RAW}`);
  fs.mkdirSync(`${dir}/${ALIAS}`);
  const inner = createFileRoot(`${dir}/${ALIAS}`);
  assert.throws(() => inner.resolve(`${at}/c`), /outside the sandbox/);
  assert.equal(inFileRoot(inner, `${at}/c`), false);
}));

test("a listing gives the names", () => inTemp((dir) => {
  fs.writeFileSync(path.join(dir, "ü 1"), "");
  const r = rootAt(dir);
  assert.deepEqual([r.readdir("."), r.scandir(".").map((e) => e.name)], [["ü 1"], ["ü 1"]]);
}));

const named = (dir: string, name: string): Buffer => Buffer.concat([Buffer.from(`${dir}/`), encodeSurrogateEscapes(name)]);
const latin = (name: string): string => encodeSurrogateEscapes(name).toString("latin1");

/** Every entry below `dir` with its kind or content, names as Latin-1 text of their bytes. */
function bytesOf(dir: Buffer): string[] {
  return (fs.readdirSync(dir, { encoding: "buffer" }) as unknown as Buffer[]).flatMap((n) => {
    const p = Buffer.concat([dir, Buffer.from("/"), n]);
    const st = fs.lstatSync(p);
    const what = st.isDirectory() ? "folder" : st.isSymbolicLink() ? `-> ${fs.readlinkSync(p, { encoding: "buffer" }).toString("latin1")}` : fs.readFileSync(p, "latin1");
    const name = n.toString("latin1");
    return [`${name}: ${what} ${(st.mode & 0o777).toString(8)}`, ...(st.isDirectory() ? bytesOf(p).map((x) => `${name}/${x}`) : [])];
  });
}

/** Opens a folder again that a member closed (a file's mode put on it), else only root could look into it or remove it; returns the mode it had. */
function reopen(p: Buffer): string {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st?.isDirectory() || (st.mode & 0o700) === 0o700) return "open";
  fs.chmodSync(p, 0o755);
  return (st.mode & 0o777).toString(8);
}

/** The entry `name` beside one whose name holds U+FFFD, and what `member` answers, notes and leaves for it. */
async function act(member: string, name: string, kind: "file" | "folder"): Promise<unknown> {
  return inTempAsync(async (dir) => {
    for (const n of new Set([name, ALIAS])) {
      if (kind === "folder") fs.mkdirSync(named(dir, n));
      fs.writeFileSync(kind === "folder" ? Buffer.concat([named(dir, n), Buffer.from("/in")]) : named(dir, n), n === ALIAS ? "alias" : "right");
    }
    fs.writeFileSync(path.join(dir, "plain"), "p");
    const notes: Effect[] = [];
    const r = rootAt(dir, (e) => notes.push(e));
    const call = member === "rmtree" ? () => r.rmtree(name) : membersOn(r, name)[member]!; // the table's rmtree only begins
    const answer = await (async () => call())().then((v) => v ?? null, (e: Error & { code?: string }) => `throws ${e.code ?? e.message}`);
    const text = JSON.stringify({ answer, notes }, (k, v) => (typeof v === "bigint" || k === "bavail" || (k === "id" && v) ? "<n>" : v))
      .replaceAll(JSON.stringify(name).slice(1, -1), "<name>").replaceAll(r.root, "<root>").replace(/\d+\.\d+/, "<time>");
    const closed = [name, ALIAS].map((n) => reopen(named(dir, n)));
    const left = bytesOf(Buffer.from(dir)).map((x) => x.replaceAll(latin(name), "<name>"));
    return { member, closed, text: text.replace(/t[a-z0-9_]{8}u/g, "<temp>"), left: left.map((x) => x.replace(/t[a-z0-9_]{8}u/, "<temp>")).sort() };
  });
}

const members = inTemp((dir) => Object.keys(membersOn(rootAt(dir), "x")));
const holdsRawNames = !win && inTemp((dir) => {
  try {
    fs.writeFileSync(named(dir, RAW), "");
    return true;
  } catch {
    return false;
  }
});
for (const kind of ["file", "folder"] as const) {
  test(`each member acts on the ${kind} with the raw name as on any other, never on the one beside it whose name holds U+FFFD`,
    { skip: !holdsRawNames && "not proven here: the file system refuses such names" }, async () => {
      for (const member of members) assert.deepEqual(await act(member, RAW, kind), await act(member, "a.b", kind));
    });
  test(`where no ${kind} can have the raw name, no member touches or names the one beside it`, { ...posix, ...(holdsRawNames && { skip: "the file system takes such names" }) }, () => inTempAsync(async (dir) => {
    if (kind === "folder") fs.mkdirSync(path.join(dir, ALIAS));
    fs.writeFileSync(path.join(dir, ALIAS, ...(kind === "folder" ? ["in"] : [])), "alias");
    fs.writeFileSync(path.join(dir, "plain"), "p");
    const beside = (): string[] => bytesOf(Buffer.from(dir)).filter((x) => x.startsWith(latin(ALIAS)));
    const before = beside();
    const r = rootAt(dir);
    for (const member of members) {
      const call = member === "rmtree" ? () => r.rmtree(RAW) : membersOn(r, RAW)[member]!;
      const said = await (async () => call())().then((v) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? "" : x)) ?? "", (e: Error & { code?: string }) => e.code ?? e.message);
      assert.ok(!/alias|�/.test(said), `${member}: ${said}`);
      assert.deepEqual(beside(), before, member);
    }
  }));
}
