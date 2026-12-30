// The file root of a test, each of its members on one path, and the running OS made to answer as Windows does or to fail. Used by fsroot-ops.test.ts and fsroot-closed.test.ts.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import type { TestContext } from "node:test";
import type { EntryOps } from "../fsroot-ops.ts";
import { createFileRoot, type Effect, type FileRoot } from "../paritykit.ts";
import { inTempAsync, NotProven, WIN } from "./_oskinds.ts";

export type Root = FileRoot & EntryOps;
export const rootAt = (dir: string, onEffect?: (e: Effect) => void): Root => createFileRoot(dir, { cwd: fs.realpathSync.native(dir), onEffect }) as Root;

/** Every member of the file root with `p` as its path, once for each side it can stand on. */
export function membersOn(r: Root, p: string): Record<string, () => unknown> {
  const all: Record<string, () => unknown> = {
    resolve: () => r.resolve(p), readFile: () => r.readFile(p), readPrefix: () => r.readPrefix(p, 1), exists: () => r.exists(p), isDir: () => r.isDir!(p), lexists: () => r.lexists!(p), readlink: () => r.readlink!(p),
    statfs: () => r.statfs!(p), isExecutable: () => r.isExecutable!(p), readdir: () => r.readdir(p), realpath: () => r.realpath(p), realpathRaw: () => r.realpathRaw!(p), isFile: () => r.isFile(p),
    mtime: () => r.mtime(p), mode: () => r.mode!(p), lstat: () => r.lstat(p), readChecked: () => r.readChecked(p, { parent: {}, entry: {} }),
    scandir: () => r.scandir(p), scanNames: () => r.scanNames(p), entryExists: () => r.entryExists(p),
    symlink: () => r.symlink!("plain", p), "symlink target": () => r.symlink!(p, "x"), writeFile: () => r.writeFile(p, "w"), remove: () => r.remove(p), "remove recursive": () => r.remove(p, { recursive: true }),
    "rename from": () => r.rename(p, "x"), "rename to": () => r.rename("plain", p), mkdir: () => r.mkdir(p), "mkdir not recursive": () => r.mkdir(p, { recursive: false }), rmdir: () => r.rmdir(p),
    "copyFile from": () => r.copyFile(p, "x"), "copyFile to": () => r.copyFile("plain", p), "move from": () => r.move(p, "x"), "move to": () => r.move("plain", p), utime: () => r.utime(p),
    "copyTimes from": () => r.copyTimes!(p, "plain"), "copyTimes to": () => r.copyTimes!("plain", p), "copyTimes of the entry": () => r.copyTimes!("plain", p, { followSymlinks: false }), chmod: () => r.chmod!(p, 0o600),
    "link from": () => r.link(p, "x"), "link to": () => r.link("plain", p), "renameEntry from": () => r.renameEntry(p, "x"), "renameEntry to": () => r.renameEntry("plain", p), unlink: () => r.unlink(p),
    rmdirEntry: () => r.rmdirEntry(p), mkdirExclusive: () => r.mkdirExclusive(p), "copyExclusive from": () => r.copyExclusive(p, "x"), "copyExclusive to": () => r.copyExclusive("plain", p),
    "copyStat from": () => r.copyStat(p, "plain"), "copyStat to": () => r.copyStat("plain", p), writeTempExclusive: () => r.writeTempExclusive(p, "t", "u", ""),
    rmtree: () => r.rmtree(p, () => { throw new Error("rmtree began"); }), // a wrong pass deletes nothing
  };
  const members = Object.entries(r).filter(([, v]) => typeof v === "function").map(([k]) => k);
  assert.deepEqual([...new Set(Object.keys(all).map((k) => k.split(" ")[0]))].sort(), members.sort(), "each member is in the table");
  return all;
}
export const LOOKS = ["resolve", "exists", "isDir", "lexists", "readlink", "statfs", "readdir", "realpath", "isFile", "mtime", "mode", "lstat", "scandir", "scanNames", "entryExists"];

/** Without the text of a new link: Windows folds a `..` in it before it follows anything, so `entry\..\plain` there is the file beside. */
export const NO_TARGET = ["readFile", "readPrefix", "readChecked", "writeFile", "remove", "rename from", "rename to", "lstat", "scandir", "scanNames", "unlink", "renameEntry from", "renameEntry to", "copyExclusive from", "copyExclusive to", "rmtree"];

/** Each member refuses each path. `only` names the members to try where a wrong pass would act on a folder the test did not make. */
export async function refusedOn(r: Root, paths: string[], only?: string[]): Promise<void> {
  for (const p of paths) {
    for (const [name, f] of Object.entries(membersOn(r, p))) {
      if (!only || only.includes(name)) await assert.rejects(async () => f(), /outside the sandbox/, `${name} ${p}`);
    }
  }
}

/** Not proven is a skip on a developer's machine and a failure on the Windows runner, so these rows cannot go silent there. */
export function notProven(t: TestContext, e: unknown): void {
  if (!(e instanceof NotProven) || (WIN && process.env.CI)) throw e;
  t.skip(`not proven: ${e.message}`);
}

/**
 * What the named paths show: `mounts` are links here, but `lstat` gives what lies behind them (their Dirent still has the mark); `lost` have no real path (`lostAs`: the
 * code, ENOENT by default); `denied`, `noStat` and `noLink` give that code to `lstat`, `stat` and `readlink`; `closed` cannot be listed, `unlisted` is left out of the
 * listing. With `posix` the rest stays as the running OS has it.
 */
export interface Fake { mounts?: string[]; lost?: string[]; denied?: Record<string, string>; noStat?: Record<string, string>; noLink?: Record<string, string>; closed?: string[]; unlisted?: string[]; lostAs?: string; posix?: boolean }

/** Runs `f` as on Windows. `listed` collects the folders that are listed. */
export async function likeWindows(fake: Fake, f: (listed: string[]) => unknown): Promise<void> {
  const { lstatSync, statSync, opendirSync, readdirSync, readlinkSync, realpathSync } = nodeFs;
  const native = realpathSync.native;
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const listed: string[] = [];
  const fail = (code: string, p: unknown): never => { throw Object.assign(new Error(`${code}: ${String(p)}`), { code, path: p }); };
  const list = <A extends unknown[], T>(real: (...a: A) => T) => (...a: A): T => {
    listed.push(path.resolve(String(a[0])));
    return fake.closed?.includes(path.resolve(String(a[0]))) ? fail("EPERM", a[0]) : real(...a);
  };
  const failing = (real: (...a: unknown[]) => unknown, codes: Record<string, string> = {}) => (...a: unknown[]): unknown => {
    const code = codes[String(a[0])];
    return code ? fail(code, a[0]) : real(...a);
  };
  Object.assign(nodeFs, {
    lstatSync: (p: fs.PathLike, o?: fs.StatSyncOptions) => {
      const denied = fake.denied?.[String(p)];
      return denied ? fail(denied, p) : fake.mounts?.includes(String(p)) ? statSync(p, o) : lstatSync(p, o);
    },
    statSync: failing(statSync as (...a: unknown[]) => unknown, fake.noStat),
    readlinkSync: failing(readlinkSync as (...a: unknown[]) => unknown, fake.noLink),
    opendirSync: list(opendirSync),
    readdirSync: list((...a: unknown[]) => {
      const all = (readdirSync as (...a: unknown[]) => unknown[])(...a);
      return fake.unlisted ? all.filter((e) => !fake.unlisted!.includes(path.join(String(a[0]), (e as fs.Dirent).name ?? String(e)))) : all;
    }),
  });
  realpathSync.native = ((p: string) => (fake.lost?.some((l) => p === l || p.startsWith(l + path.sep)) ? fail(fake.lostAs ?? "ENOENT", p) : native(p))) as typeof native;
  syncBuiltinESMExports();
  if (!fake.posix) Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    await f(listed);
  } finally {
    Object.defineProperty(process, "platform", platform);
    realpathSync.native = native;
    Object.assign(nodeFs, { lstatSync, statSync, readlinkSync, opendirSync, readdirSync });
    syncBuiltinESMExports();
  }
}

/** above/root with a file and `mnt`, a link to `target` that `likeWindows` turns into a mounted volume. */
export async function mountedFake(target: (dir: string) => string, f: (dir: string, at: (...n: string[]) => string) => Promise<void>): Promise<void> {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    const at = (...n: string[]): string => path.join(dir, "above", "root", ...n);
    fs.mkdirSync(at(), { recursive: true });
    fs.mkdirSync(path.join(dir, "volume"));
    fs.writeFileSync(path.join(dir, "volume", "kept"), "kept");
    fs.writeFileSync(at("plain"), "p");
    fs.symlinkSync(target(dir), at("mnt"), "dir");
    await f(dir, at);
  });
}
