import { test } from "node:test";
import assert from "node:assert/strict";
import { win32 as win } from "node:path";
import * as pathnorm from "../pathnorm.ts";
import { mulberry32 } from "./_prng.ts";

const limit = 32_767;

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
