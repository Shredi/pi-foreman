// shellWriteTargets resolves a segment's write redirects once: the result equals the earlier per-target scan, and the redirect targets are read a linear number of times.
// Lines are data strings, never run.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { segWriteWords, shellWriteTargets, type ShellWriteTarget } from "../defaults.ts";
import { nullDevice } from "../pathnorm.ts";
import { physicalTarget, resolveWord, type GateRoots } from "../pathrules.ts";
import { parseShell, type ShellSegment } from "../shellast.ts";
import type { ShellRedirect } from "../shellredirect.ts";

const SINK = new Set(["-", "/dev/null", "/dev/stdout", "/dev/stderr", ""]);

/** The earlier loop, kept here only as the reference: it scanned and resolved all redirects of the segment again for each target. */
function reference(segments: ShellSegment[], platform: string, cwd = "/", real?: GateRoots["realpath"]): ShellWriteTarget[] {
  const out: ShellWriteTarget[] = [];
  const physical: ShellWriteTarget[] = [];
  for (const seg of segments) {
    for (const t of segWriteWords(seg)) {
      if (/[$`]/.test(t.w) || SINK.has(t.w) || nullDevice(platform, t.w)) continue;
      if (seg.cwd === null && !path.isAbsolute(t.w) && !path.win32.isAbsolute(t.w)) continue;
      const abs = resolveWord(platform, seg.cwd ?? "/", t.w);
      if (!abs) continue;
      const redirect = seg.redirects.some((r) => r.op !== "<" && r.op !== "dup" && resolveWord(platform, seg.cwd ?? cwd, r.target) === abs);
      const target: ShellWriteTarget = { path: abs, named: !t.any, redirect, ...(t.list ? { list: true } : {}), ...(t.implicit ? { implicit: true } : {}), seg };
      out.push(target);
      const other = physicalTarget(platform, seg.cwd, t.w, real);
      if (other !== null && other !== abs) physical.push({ ...target, path: other });
    }
  }
  return out.concat(physical);
}

const segment = (program: string, argv: string[], redirects: ShellRedirect[], cwd: string | null): ShellSegment =>
  ({ program, argv, redirects, heredoc: false, cwd, wrappers: [], opaque: null, depth: 0 }) as ShellSegment;
const out = (target: string, op: ShellRedirect["op"] = ">"): ShellRedirect => ({ op, fd: null, target });
/** The resolved words of a powershell line as the write redirects of one segment, as gate.ts passes them. */
const words = (targets: string[], cwd: string | null): ShellSegment => segment("true", [], targets.map((t) => out(t)), cwd);

const links = new Map([["/w/link", "/elsewhere/deep"], ["C:\\w\\link", "D:\\elsewhere\\deep"]]);
const real = (p: string): string | null => links.get(p) ?? p;

const cases: Array<{ name: string; platform: string; cwd: string; segments: () => ShellSegment[] }> = [
  { name: "posix words with relative and repeated targets", platform: "linux", cwd: "/w", segments: () => [words(["a", "/w/a", "./a", "b/../c", "link/../f", "a", "/dev/null", "-", "$X"], "/w")] },
  { name: "posix words under an unknown cwd", platform: "linux", cwd: "/w", segments: () => [words(["a", "/abs/a", "/abs/a", "rel/x"], null)] },
  { name: "posix read and dup redirects do not mark a write", platform: "linux", cwd: "/w", segments: () => [
    segment("cp", ["cp", "src", "f", "g", "1"], [out("f", "<"), out("1", "dup"), out("g", ">>"), out("h", "&>"), out("g", ">|")], "/w"),
  ] },
  { name: "posix zero redirects", platform: "linux", cwd: "/w", segments: () => [segment("touch", ["touch", "a", "b"], [], "/w"), segment("tee", ["tee", "c"], [], null)] },
  { name: "posix segments with different cwd", platform: "linux", cwd: "/w", segments: () => [
    words(["x", "y"], "/one"), words(["x", "/two/y"], "/two"), words(["/one/x"], null), segment("touch", ["touch", "x"], [out("x")], "/three"),
  ] },
  { name: "win32 words with relative, root-relative and repeated targets", platform: "win32", cwd: "C:\\w", segments: () => [
    words(["a", "C:\\w\\a", ".\\a", "b\\..\\c", "link\\..\\f", "\\root", "D:rel", "nul", "a"], "C:\\w"),
  ] },
  { name: "win32 words under an unknown cwd", platform: "win32", cwd: "C:\\w", segments: () => [words(["\\root", "C:\\abs", "C:\\abs", "rel"], null)] },
  { name: "win32 read and dup redirects do not mark a write", platform: "win32", cwd: "C:\\w", segments: () => [
    segment("cp", ["cp", "src", "f", "1"], [out("f", "<"), out("1", "dup"), out("g", ">")], "C:\\w"),
  ] },
  { name: "win32 segments with different cwd", platform: "win32", cwd: "C:\\w", segments: () => [words(["x"], "C:\\one"), words(["x", "C:\\one\\x"], "D:\\two"), words(["\\x"], null)] },
  { name: "parsed posix line with several redirects", platform: "linux", cwd: "/w", segments: () =>
    parseShell("cat a > f 2>&1 >> g < f; cd sub && tee h > h 2> i; cp x y < y > link/../z; touch $T > /dev/null", { cwd: "/w", platform: "linux", env: {} }) },
  { name: "parsed posix line under an unknown cwd", platform: "linux", cwd: "/w", segments: () => parseShell("cd \"$D\" && echo x > f > /abs/f; tee /abs/g > /abs/g", { cwd: "/w", platform: "linux", env: {} }) },
  { name: "parsed win32 line with several redirects", platform: "win32", cwd: "C:\\w", segments: () =>
    parseShell("cat a > f 2>&1 >> g < f; cp x y < y > z", { cwd: "C:\\w", platform: "win32", env: {} }) },
];

for (const c of cases) test(`shellWriteTargets matches the per-target redirect scan: ${c.name}`, () => {
  const segments = c.segments();
  const want = reference(segments, c.platform, c.cwd, real);
  const got = shellWriteTargets(segments, c.platform, c.cwd, real);
  assert.deepEqual(got, want);
  assert.ok(got.every((t, i) => t.seg === want[i].seg), "each record keeps its own segment");
  assert.ok(want.length > 0, "the case has targets");
});

test("the cases hold both redirect marks, an unknown cwd and physical spellings", () => {
  const all = cases.flatMap((c) => shellWriteTargets(c.segments(), c.platform, c.cwd, real));
  assert.ok(all.some((t) => t.redirect) && all.some((t) => !t.redirect));
  assert.ok(all.some((t) => t.seg.cwd === null));
  assert.ok(all.some((t) => t.path.includes("elsewhere")));
});

test("shellWriteTargets reads each redirect target a linear number of times", () => {
  for (const n of [10, 400]) {
    let reads = 0;
    const redirects = Array.from({ length: n }, (_, i) => {
      const r = { op: ">" as const, fd: null };
      Object.defineProperty(r, "target", { enumerable: true, get: () => (reads++, `f${i}`) });
      return r as ShellRedirect;
    });
    const targets = shellWriteTargets([segment("true", [], redirects, "/w")], "linux", "/w");
    assert.equal(targets.length, n);
    assert.ok(targets.every((t) => t.redirect));
    // segWriteWords reads each target once and the set reads it once more; the per-target scan read n * (n + 1) times.
    assert.ok(reads <= 3 * n, `${reads} reads for ${n} redirects`);
  }
});
