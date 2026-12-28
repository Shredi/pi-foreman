import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { win32 as win } from "node:path";
import { comparableFs, firstMissing, lexUnder, longForm, memoLookup, nativeResolver, withLookupCache } from "../pathnorm.ts";
import { realDefault, realPlace, realSpelling } from "../pathrules.ts";
import { mulberry32 } from "./_prng.ts";
import { trackedTmp } from "./_tmpbase.ts";

// Reference: the Windows walk before the raw-dot fast path. firstMissing is unchanged and
// returns null on these raw dot paths. In particular neither oracle calls the new spelling code.
const oldReal = (p: string): string | null => p.length > 32_767 ? null : memoLookup(`oracle:n:${p}`, () => {
  try { return fs.realpathSync.native(p); } catch { return null; }
});
function oldLong(abs: string): string {
  const cut = firstMissing(abs);
  const tail = cut ? [cut.tail] : [];
  for (let a = cut?.head ?? abs; ; a = win.dirname(a)) {
    const r = oldReal(a);
    if (r !== null) return win.join(r, ...tail.reverse());
    if (win.dirname(a) === a) return abs;
    tail.push(win.basename(a));
  }
}
function oldFollow(abs: string): string {
  const missing = (p: string): string => {
    const dir = win.dirname(p);
    return dir === p || win.join(dir, win.basename(p)) !== p ? oldLong(p) : win.join(oldLong(dir), win.basename(p));
  };
  let cur = abs;
  for (let hop = 0; hop < 8; hop++) {
    const r = oldReal(cur);
    if (r !== null) return r;
    try {
      if (!fs.lstatSync(cur).isSymbolicLink()) return missing(cur);
      cur = win.resolve(oldLong(win.dirname(cur)), fs.readlinkSync(cur));
    } catch { return missing(cur); }
  }
  return oldLong(cur);
}
function oldSpelling(abs: string, link: boolean): string {
  if (!link) return oldFollow(abs);
  const dir = win.dirname(abs);
  return dir === abs ? abs : win.join(oldLong(dir), win.basename(abs));
}
function oldPlace(cwd: string, at: string): string | null {
  const root = oldFollow(cwd);
  if (lexUnder("win32", cwd, at)) return win.resolve(root, win.relative(cwd, at));
  const top = comparableFs("win32", root);
  const within = (p: string): boolean => {
    const c = comparableFs("win32", p);
    return c === top || c.startsWith(top.endsWith("/") ? top : `${top}/`);
  };
  const cut = firstMissing(at);
  let found: string | null = null;
  for (let a = cut?.head ?? at; ; a = win.dirname(a)) {
    const real = oldFollow(a);
    if (within(real)) found = win.resolve(real, win.relative(a, at));
    if (win.dirname(a) === a) break;
  }
  if (found !== null || !cut) return found;
  const real = oldFollow(at);
  return within(real) ? win.resolve(real) : null;
}

test("native Windows raw dot paths match the pre-repair walk", {
  skip: process.platform !== "win32" && "needs native Windows filesystem look-ups",
  timeout: 120_000,
}, (t) => {
  const base = fs.realpathSync.native(trackedTmp("pf-win-dot-oracle-"));
  const p = (...parts: string[]): string => win.join(base, ...parts);
  for (const dir of ["Work/sub", "Work/existing", "out/nest/child", "out/nest/existing", "existing/child", "x", "out/x", "İ"]) fs.mkdirSync(p(dir), { recursive: true });
  fs.writeFileSync(p("file"), "file");
  fs.writeFileSync(p("Work/file"), "file");
  fs.symlinkSync(p("out/nest"), p("junction"), "junction");
  fs.symlinkSync(p("out/nest"), p("outside-link"), "junction");
  fs.symlinkSync(p("Work"), p("session-alias"), "junction");
  fs.symlinkSync(p("Work/sub"), p("Work/inside-link"), "junction");
  fs.symlinkSync(p("Work/sub"), p("dir-link"), "dir");
  fs.symlinkSync(p("Work/file"), p("file-link"), "file");
  fs.symlinkSync("Work\\absent", p("dangling-in"), "dir");
  fs.symlinkSync(p("out/absent"), p("dangling-out"), "junction");
  const wt = p("Work");
  const reset = process.cwd();
  const driveLess = `/${base.slice(win.parse(base).root.length)}`;
  const show = (s: string | null): string | null => s === null ? null : s.replaceAll(base, "<base>").replaceAll(driveLess, "/<base>");
  const disk = (read: () => string): string | null => {
    try { return show(read()); } catch (e) { return (e as NodeJS.ErrnoException).code ?? "error"; }
  };
  const spell = (s: string): string => realSpelling("win32", s, realDefault);
  const missingDotSpace = [
    "missing\\p0.\\p1 \\leaf", "missing\\.. \\existing", "missing\\...\\existing",
    "missing\\p0.\\p1 \\..\\..\\..\\existing",
  ];
  const shapes = [
    "missing\\leaf", "missing\\..\\existing", "existing", "out\\nest\\child", "file", "file\\..\\existing",
    "dir-link", "dir-link\\child", "dir-link\\..\\existing", "file-link", "file-link\\..\\existing",
    "dangling-in", "dangling-out", "dangling-in\\child", "dangling-out\\child", "dangling-in\\.",
    "dangling-in\\..\\existing", "dangling-out\\..\\existing", "junction", "junction\\child", "junction\\..\\x",
    "existing.\\", "existing \\", "existing.\\child", "existing \\child", "existing.\\..\\existing", "existing \\..\\existing",
    "session-alias", "session-alias\\sub", "session-alias\\missing\\..\\Sub", "dir-link\\..\\session-alias\\sub",
    "session-alias\\..\\out\\missing", "out/..\\session-alias/missing\\.\\",
  ];
  const missingShapes = ["", "session-alias\\", "junction\\"].flatMap((head) => missingDotSpace.map((rel) => head + rel));
  const depth = base.slice(win.parse(base).root.length).split("\\").filter(Boolean).length;
  const pad = (s: string, n: number): string => "\\.".repeat(n - depth - s.split(/[\\/]+/).filter(Boolean).length) + "\\" + s;
  const beyond = (length: number, min: number): string => "\\.".repeat(Math.max(0, Math.ceil((min - length) / 2)));
  const random = mulberry32(221);
  const words = ["missing", "file", "child", "Sub", "..", ".", "junction", "session-alias", "dangling-in", "existing.", "existing "];
  const missingWords = [...words, "p0.", "p1 ", "...", ".. ", ". ."];
  const special = ["existing.", "existing ", "junction", "junction.", "file", "file-link", "dangling-in", "dangling-out", "dir-link", "session-alias"];
  const repeated = ["\\\\", "\\/", "/\\", "//"];
  const pick = <T>(a: readonly T[]): T => a[Math.floor(random() * a.length)];
  const reviewCases = [
    ["existing", "existing.\\\\sub\\..\\leaf"], ["out/nest", "outside-link.\\\\sub\\..\\missing"],
    ["Work/file", "file-link\\\\sub\\..\\leaf"], ["existing", "existing.\\..\\existing.\\"],
    ["Work/absent", "dangling-in\\\\sub\\.."],
  ];
  const cases = [
    ...shapes.flatMap((s, i) => [pad(s, 31 + i % 2), pad(s, 33 + i % 3)]),
    ...Array.from({ length: 60 }, (_, i) => {
      const mix = pick(shapes).replace(/[\\/]$/, "") + Array.from({ length: 2 + i % 15 }, () => pick(["\\", "/", "\\/"]) + pick(words)).join("");
      return pad(mix, pick([34, 48, 72, 113])) + (i % 3 === 0 ? "\\" : "");
    }),
    ...special.flatMap((name) => repeated.flatMap((sep) => [
      pad(`${name}${sep}child\\..`, 42), // separator first, then plain
      pad(`${name}\\..\\${name}${sep}child\\..`, 42), // plain first, then separator
    ])),
    ...["existing.", "existing ", "junction."].flatMap((name) => [261, 301].map((minimum) => {
      const first = pad(`${name}\\child\\..\\..`, 42);
      return first + beyond(base.length + first.length, minimum) + `\\${name}\\child\\..`;
    })),
    ...Array.from({ length: 40 }, (_, i) => {
      const mix = pick(special) + Array.from({ length: 2 + i % 9 }, () => pick(repeated) + pick(words)).join("");
      return pad(mix, pick([34, 48, 72, 113]));
    }),
  ];
  const mismatch: string[] = [];
  let compared = 0;
  try {
    process.chdir(wt);
    const fact = (rel: string, minimum = 0) => {
      const at = base + beyond(base.length + 1 + rel.length, minimum) + `\\${rel}`;
      return { rel, length: at.length, realpath: disk(() => fs.realpathSync.native(at)), lstat: disk(() => {
        const s = fs.lstatSync(at);
        return s.isSymbolicLink() ? "link" : s.isDirectory() ? "directory" : s.isFile() ? "file" : "other";
      }) };
    };
    const facts = ["junction\\..\\x", "missing\\..\\existing", "file\\..\\existing", "dangling-in\\..\\existing", "existing.\\", "existing \\", ...missingDotSpace];
    const longFacts = ["file\\", "file-link\\", "dangling-in\\", "junction\\", "existing.", "existing ", "existing.\\child"];
    t.diagnostic(`gate-path-walk-fact ${JSON.stringify([...facts.map((rel) => fact(rel)), ...longFacts.flatMap((rel) => [0, 261, 301].map((minimum) => fact(rel, minimum)))])}`);
    const check = (cwd: string, at: string, label: string): void => withLookupCache(() => {
      for (const [kind, before, after] of [
        ["longForm", oldLong(at), longForm("win32", at, nativeResolver)],
        ["realSpelling", oldSpelling(at, false), spell(at)],
        ["realSpelling(link)", oldSpelling(at, true), realSpelling("win32", at, realDefault, true)],
        ["realPlace", oldPlace(cwd, at), realPlace("win32", cwd, at, spell, true)],
      ] as const) {
        compared++;
        if (before !== after) mismatch.push(`${kind} ${label} at=${JSON.stringify(show(at)?.slice(0, 400))} cwd=${JSON.stringify(show(cwd))} old=${JSON.stringify(show(before)?.slice(0, 400) ?? null)} new=${JSON.stringify(show(after)?.slice(0, 400) ?? null)}`);
      }
    });
    const roots = [wt, p("Work/sub"), p("Work/absent"), p("out/absent"), p("out/nest"), p("existing")];
    const tooLong = `\\junction${(`\\${"n".repeat(2_000)}\\..`).repeat(17)}\\..\\existing`;
    cases.push(tooLong, ...missingShapes.flatMap((s, i) => [pad(s, 31 + i % 2), pad(s, 33 + i % 3)]));
    for (const shape of missingShapes) {
      const mix = shape + Array.from({ length: 8 }, () => pick(["\\", "/", ...repeated]) + pick(missingWords)).join("");
      cases.push(pad(mix, pick([34, 48, 72, 113])));
    }
    // Long names cross the raw cutoff without thousands of ancestor probes in the leaf-first oracle.
    const nested = Array.from({ length: 136 }, (_, i) => `\\p${i}${"n".repeat(240)}${i % 2 ? " " : "."}`).join("");
    const popOut = `\\missing${nested}${"\\..".repeat(137)}`;
    for (const [label, head] of [["drive", base], ["root-relative", driveLess]]) {
      assert.ok(head.length + popOut.length > 32_767);
      for (const [target, leaf] of [["existing", "existing"], ["Work/sub", "dir-link"], ["Work/absent", "dangling-in"]]) {
        check(p(target), `${head}${popOut}\\${leaf}`, `${label} beyond cutoff, back to ${leaf}`);
      }
      for (const [i, rel] of cases.entries()) check(roots[i % roots.length], head + rel, `${label} case=${i}`);
      for (const [root, rel] of reviewCases) check(p(root), head + pad(rel, 42), `${label} trailing separator`);
      check(wt, head + pad("session-alias\\inside-link\\leaf", 36), `${label} shortest ancestor wins`);
      // A normalized missing tail under the real base reaches a longer, folded top (İ -> i + combining dot).
      check(p("İ", "missing"), head + pad("İ\\missing\\child", 36), `${label} folded missing tail`);
    }
    for (const prefix of ["\\\\?\\", "\\\\.\\"]) check(wt, prefix + base + pad("dir-link\\..\\session-alias", 36), `device ${prefix}`);
  } finally { process.chdir(reset); }
  t.diagnostic(`gate-path-walk-oracle comparisons=${compared} mismatches=${mismatch.length}`);
  for (const detail of mismatch) t.diagnostic(detail);
  assert.equal(mismatch.length, 0, "native Windows walk mismatches (see diagnostics)");
});
