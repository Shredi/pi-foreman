import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { win32 as win } from "node:path";
import * as pathnorm from "../pathnorm.ts";
import { realPlace } from "../pathrules.ts";
import { mulberry32 } from "./_prng.ts";

const limit = 32_767;
const lab = "C:\\Lab";
const dotPad = "\\.".repeat(35);

function checkRaw(abs: string, real: pathnorm.Resolver, entry: (p: string) => pathnorm.WinEntry): void {
  const oldLong = (p: string): string => {
    const tail: string[] = [];
    for (let a = p; ; a = win.dirname(a)) {
      const hit = real(a);
      if (hit !== null) return win.join(hit, ...tail.reverse());
      if (a === win.dirname(a)) return p;
      tail.push(win.basename(a));
    }
  };
  const actual = pathnorm.walkWinDotAncestors(abs, real, entry, (end, resolved, tail, linkAt) => {
    const raw = abs.slice(0, end);
    assert.equal(resolved, real(raw), `realpath: ${raw}`);
    assert.equal(linkAt !== undefined, resolved === null && entry(raw) === "link", `lstat: ${raw}`);
    if (linkAt !== undefined) assert.equal(entry(linkAt), "link");
    assert.equal(resolved ?? tail?.text ?? raw, oldLong(raw), `long form: ${raw}`);
  });
  assert.equal(actual, oldLong(abs));
}

const trailingNames = new Map([
  ["existing.", `${lab}\\existing`], ["outside-link.", "C:\\Outside"], ["file-link", "C:\\Outside\\file"],
  ["mixed", `${lab}\\mixed`], ["mixed\\child", `${lab}\\mixed\\child`],
]);
function trailingReal(raw: string): string | null {
  const p = win.resolve(raw);
  if (p === "C:\\" || p === lab) return p;
  if (raw.endsWith("\\")) return null;
  return trailingNames.get(p.slice(lab.length + 1)) ?? null;
}
function trailingEntry(raw: string): pathnorm.WinEntry {
  if (trailingReal(raw) !== null) return "other";
  return win.resolve(raw) === `${lab}\\dangling-in` && !raw.endsWith("\\") ? "link" : "missing";
}
for (const rel of [
  "existing.\\\\sub\\..\\leaf", "outside-link.\\\\sub\\..\\missing", "file-link\\\\sub\\..\\leaf",
  "existing.\\..\\existing.\\", "dangling-in\\\\sub\\..", "mixed\\\\child", "mixed\\\\..\\mixed/",
]) test(`win32 raw prefix keeps its separator: ${rel}`, () => {
  checkRaw(`${lab}${dotPad}\\${rel}`, trailingReal, trailingEntry);
});

for (const shortExists of [true, false]) test(`win32 dot/space ancestry separates short and long raw visits (short exists: ${shortExists})`, () => {
  const exists = (raw: string): boolean => (raw.length < 260) === shortExists;
  const real = (raw: string): string | null => {
    const p = win.resolve(raw);
    if (p === "C:\\" || p === lab) return p;
    if (exists(raw) && p === `${lab}\\edge.\\child\\grandchild`) return `${lab}\\Edge\\Child\\Grandchild`;
    return null;
  };
  const entry = (raw: string): pathnorm.WinEntry => {
    const p = win.resolve(raw);
    if (p === `${lab}\\edge.\\child` && exists(raw)) return "link";
    return real(raw) !== null ? "other" : "missing";
  };
  const below = "\\edge.\\child\\grandchild";
  checkRaw(`${lab}${dotPad}${below}\\..\\..\\..${"\\.".repeat(132)}${below}`, real, entry);
});

test("win32 lstat is still checked on the far side of the raw realpath cutoff", () => {
  const abs = `${lab}\\maybe${"\\.".repeat(16_400)}`;
  // Keep the parents present: a link cannot have a missing parent, even at a different raw length.
  const real = (raw: string): string | null => raw === "C:\\" || raw === lab ? raw : null;
  const entry = (raw: string): pathnorm.WinEntry => real(raw) !== null ? "other" : raw.length > limit ? "link" : "missing";
  let linkAt: string | undefined;
  pathnorm.walkWinDotAncestors(abs, real, entry, (end, _r, _tail, link) => {
    if (end === abs.length) linkAt = link;
  });
  assert.ok(linkAt && linkAt.length > limit);
});

test("Bun win32 lstat does not reuse a link across its raw byte limit", { skip: !process.versions.bun }, () => {
  const first = `${lab}\\${"字".repeat(32_000)}\\..${"\\.".repeat(400)}\\link`;
  const abs = `${first}\\..\\${"字".repeat(800)}\\..\\link`;
  const fits = (p: string): boolean => Buffer.byteLength(p) < limit * 3 + 1;
  assert.ok(first.length > limit && fits(first) && !fits(abs));
  let linkAt: string | undefined;
  pathnorm.walkWinDotAncestors(abs, () => null, (p) => p.endsWith("\\link") && fits(p) ? "link" : "other", (end, _r, _tail, link) => {
    if (end === abs.length) linkAt = link;
  });
  assert.equal(linkAt, undefined);
});

test("Bun win32 drive-less visits do not reuse a link across the wide buffer limit", { skip: !process.versions.bun }, () => {
  const volume = "C:";
  const prefix = "\\Lab\\";
  const suffix = "\\..\\link";
  const first = prefix + "x".repeat(limit - volume.length - 1 - prefix.length - suffix.length) + suffix;
  const abs = first + "\\.";
  const cwd = Object.getOwnPropertyDescriptor(process, "cwd")!;
  let linkAt: string | undefined;
  try {
    Object.defineProperty(process, "cwd", { ...cwd, value: () => lab });
    pathnorm.walkWinDotAncestors(abs, () => null, (p) => (p.endsWith(suffix) || p.endsWith(`${suffix}\\.`)) && p.length + volume.length < limit ? "link" : "other", (end, _r, _tail, link) => {
      if (end === abs.length) linkAt = link;
    });
  } finally { Object.defineProperty(process, "cwd", cwd); }
  assert.equal(linkAt, undefined);
});

test("win32 missing cut stays bounded when every ancestor has an extra separator", () => {
  const abs = `${lab}\\absent${"\\\\x".repeat(16_000)}`;
  let probes = 0;
  const result = pathnorm.walkWinDotAncestors(abs, trailingReal, (p) => { probes++; return trailingEntry(p); });
  assert.equal(result, win.normalize(abs));
  assert.equal(probes, 2, "the cut uses the absent node's plain spelling");
});

for (const visit of [false, true]) test(`win32 missing cut bounds distinct dot/space descendants (visit: ${visit})`, (t) => {
  const body = Array.from({ length: 5_000 }, (_, i) => `\\pn${i}${i % 2 ? " " : "."}\\.`).join("");
  const abs = `${lab}\\missing${body}`;
  assert.ok(abs.length > limit);
  let calls = 0;
  const result = pathnorm.walkWinDotAncestors(abs, (p) => {
    calls++;
    return p === "C:\\" || p === lab ? p : null;
  }, () => { calls++; return "missing"; }, visit ? () => {} : undefined);
  assert.equal(result, win.normalize(abs));
  t.diagnostic(`${abs.length} characters, ${calls} look-ups`);
  assert.ok(calls <= 6, `expected at most six realpath and lstat calls combined; got ${calls}`);
});

test("win32 missing cut preserves raw anchors across dot/space steps in a seeded tree", () => {
  const entries = new Map([
    ["C:\\", "C:\\"], [lab, lab], [`${lab}\\existing`, `${lab}\\Existing`],
    [`${lab}\\existing\\child`, `${lab}\\Existing\\Child`], [`${lab}\\link`, "C:\\Other"],
  ]);
  const canonical = (raw: string): string => {
    const parts = win.resolve(raw).slice(3).split("\\").filter(Boolean);
    const names: string[] = [];
    for (const [i, part] of parts.entries()) {
      // Model a dot/space spelling that acts as a step up only when used as a directory.
      if (part === ".. " && i < parts.length - 1) names.pop();
      else names.push(/[^. ]/.test(part) ? part.replace(/[. ]+$/, "") : part);
    }
    return `C:\\${names.join("\\")}`;
  };
  const real = (raw: string): string | null => entries.get(canonical(raw)) ?? null;
  const entry = (raw: string): pathnorm.WinEntry =>
    canonical(raw) === `${lab}\\dangling` ? "link" : real(raw) === null ? "missing" : "other";
  const rand = mulberry32(65);
  const parts = ["missing", "existing", "existing.", "existing ", "link", "dangling", "p0.", "p1 ", "...", ".. ", ". .", ".", ".."];
  const pick = <T>(a: readonly T[]): T => a[Math.floor(rand() * a.length)];
  const starts = ["missing\\p0.\\p1 ", "missing\\.. \\existing", "missing\\p0.\\p1 \\..\\..\\..\\existing", "existing.\\child"];
  for (const start of starts) {
    checkRaw(`${lab}${dotPad}\\${start}`, real, entry);
    for (let i = 0; i < 20; i++) {
      const tail = Array.from({ length: 1 + i }, () => pick(["\\", "//", "/\\"]) + pick(parts)).join("");
      checkRaw(`${lab}${dotPad}\\${start}${tail}`, real, entry);
    }
  }
});

test("win32 an all-dot/space directory below a missing folder can lead back to an existing entry", () => {
  const abs = `${lab}${dotPad}\\missing\\.. \\existing`;
  const existing = `${lab}\\Existing`;
  const real = (p: string): string | null => p === abs ? existing : p === "C:\\" || win.resolve(p) === lab ? win.resolve(p) : null;
  checkRaw(abs, real, (p) => real(p) === null ? "missing" : "other");
});

test("win32 realPlace compares the folded length of a raw prefix without a real anchor", () => {
  const native = fs.realpathSync.native;
  const lstat = fs.lstatSync;
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const top = "C:\\İ";
  const at = `${top}\\mapped${dotPad}\\leaf`;
  // The parent cannot be opened, but its child maps elsewhere. Only the raw parent is inside top.
  fs.realpathSync.native = ((raw: string) => {
    if (win.resolve(raw) === `${top}\\mapped`) return "D:\\Elsewhere";
    throw Object.assign(new Error("unavailable"), { code: "EACCES" });
  }) as typeof native;
  Object.assign(fs, { lstatSync: () => { throw Object.assign(new Error("unavailable"), { code: "EACCES" }); } });
  syncBuiltinESMExports();
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    assert.equal(realPlace("win32", "Z:\\alias", at, () => top, true), win.resolve(at));
  } finally {
    Object.defineProperty(process, "platform", platform);
    fs.realpathSync.native = native;
    Object.assign(fs, { lstatSync: lstat });
    syncBuiltinESMExports();
  }
});

test("win32 prefix walk preserves the old raw anchors with a seeded tree and bounded look-ups", () => {
  const { walkWinDotAncestors } = pathnorm;
  assert.equal(typeof walkWinDotAncestors, "function");
  const known = new Map([
    ["C:\\", "C:\\"], ["C:\\Lab", "C:\\Lab"], ["C:\\Lab\\work", "C:\\Lab\\Work"],
    ["C:\\Lab\\work\\sub", "C:\\Lab\\Work\\Sub"], ["C:\\Lab\\out", "C:\\Lab\\Out"],
    ["C:\\Lab\\link", "C:\\Other\\Target"], ["C:\\Lab\\link\\sub", "C:\\Other\\Target\\Sub"],
    ["C:\\Lab\\unreadable\\sub", "C:\\Lab\\Work\\Sub"], ["C:\\Lab\\edge.\\sub", "C:\\Lab\\Work\\Sub"],
    ["\\\\host\\share\\", "\\\\host\\share\\"], ["\\\\host\\share\\lab", "\\\\host\\share\\Lab"],
  ].map(([p, r]) => [p.toLowerCase(), r]));
  const canon = (p: string): string => win.resolve("C:\\Lab", p).toLowerCase();
  const rawReal = (p: string): string | null => p.length <= limit ? known.get(canon(p)) ?? null : null;
  const rawEntry = (p: string): pathnorm.WinEntry => {
    const k = canon(p);
    if (known.has(k) || k === "c:\\lab\\unreadable") return "other";
    if (k === "c:\\lab\\dangling") return "link";
    return "missing";
  };
  const old = (abs: string): string => {
    const tail: string[] = [];
    for (let a = abs; ; a = win.dirname(a)) {
      const real = rawReal(a);
      if (real !== null) return win.join(real, ...tail.reverse());
      if (a === win.dirname(a)) return abs;
      tail.push(win.basename(a));
    }
  };
  const check = (abs: string): void => {
    let n = 0;
    const oldPrefixes: string[] = [];
    for (let a = abs; ; a = win.dirname(a)) {
      oldPrefixes.push(a);
      if (a === win.dirname(a)) break;
    }
    let i = oldPrefixes.length;
    const actual = walkWinDotAncestors(abs, rawReal, (p) => { n++; return rawEntry(p); }, (end, real, unresolved, linkAt, parentLong) => {
      const raw = abs.slice(0, end);
      assert.equal(raw, oldPrefixes[--i]);
      assert.equal(real, rawReal(raw), raw);
      assert.equal(real ?? unresolved?.text ?? raw, old(raw), raw);
      if (linkAt !== undefined) {
        assert.equal(parentLong(), old(win.dirname(raw)), raw);
        assert.equal(canon(linkAt), canon(raw), raw);
      }
      assert.equal(linkAt !== undefined, real === null && rawEntry(raw) === "link", raw);
    });
    assert.equal(i, 0);
    assert.equal(actual, old(abs), abs);
    assert.ok(n <= oldPrefixes.length, `at most one lstat per raw ancestor: ${n}`);
  };
  const rand = mulberry32(221);
  const parts = ["missing", "work", "sub", "SUB", "out", "..", ".", "link", "dangling", "unreadable"];
  for (const root of ["C:\\Lab", "/Lab", "d:/absent", "//host/share//lab"]) {
    for (let i = 0; i < 80; i++) {
      const tail = Array.from({ length: 1 + Math.floor(rand() * 65) }, () => {
        const sep = ["/", "\\", "/\\"][Math.floor(rand() * 3)];
        return sep + parts[Math.floor(rand() * parts.length)];
      });
      check(`${root}/.${tail.join("")}${i % 3 ? "" : "\\"}`);
    }
  }
  let calls = 0;
  const countReal = (p: string): string | null => { calls++; return rawReal(p); };
  assert.equal(walkWinDotAncestors(`C:\\Lab\\link${"\\.".repeat(1_000)}`, countReal, rawEntry), "C:\\Other\\Target");
  assert.equal(calls, 3, "resolve each distinct normalized prefix once");
  assert.equal(walkWinDotAncestors("C:\\Lab\\unreadable\\.\\sub", rawReal, rawEntry), "C:\\Lab\\Work\\Sub", "a failed realpath is not necessarily a missing prefix");
  assert.equal(walkWinDotAncestors("C:\\Lab\\edge.\\.\\sub", rawReal, rawEntry), "C:\\Lab\\Work\\Sub", "a trailing-dot entry is not used as a missing cut");

  // The raw look-up cutoff can turn a subsequent parent step into the parent of the link target.
  const over = `C:\\Lab\\link${"\\.".repeat(16_400)}\\..\\work`;
  assert.equal(walkWinDotAncestors(over, rawReal, rawEntry), "C:\\Other\\work");
  let probes = 0;
  const foundMissing = (p: string): pathnorm.WinEntry => { probes++; return rawEntry(p); };
  const missing = `C:\\Lab\\missing${"\\x".repeat(20_000)}${"\\..".repeat(20_001)}\\work`;
  const whole = walkWinDotAncestors(missing, rawReal, foundMissing);
  assert.equal(whole, "C:\\Lab\\work");
  assert.equal(probes, 1, "missing descendants are not probed");
  probes = 0;
  const back = `C:\\Lab\\missing${"\\x".repeat(100)}${"\\..".repeat(101)}\\work`;
  assert.equal(walkWinDotAncestors(back, rawReal, foundMissing), "C:\\Lab\\Work");
  assert.equal(probes, 1, "popping out of a missing subtree resumes look-ups");
});
