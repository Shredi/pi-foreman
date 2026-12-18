// ledgerrules.ts: each export against the behaviour of the Python sources (ledger_guard_stop.py, ledger_guard_write.py, ledger.py), by hand-made vectors and,
// with Python present, by the same vectors run through the Python functions.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { describe, test } from "node:test";
import { ITEM_RE, randomName } from "../ledgercore.ts";
import {
  donePathOf,
  fenceMask,
  gettempdir,
  insertLedgerRefsLines,
  isLiveLedgerName,
  ITEM_LINE_MAX,
  ITEM_LINE_RE,
  itemLineRefusal,
  logPathOf,
  OPEN_ITEM_RE,
  openItemFindAll,
  openItemMatch,
  outsideFences,
  REF_HEADER_RE,
  sessionMarkerPath,
  tempdirCandidates,
} from "../ledgerrules.ts";
import { needPython } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

import * as fs from "node:fs";
const SCRIPTS = path.resolve(import.meta.dirname, "..", "..", "..", "core", "scripts");

describe("OPEN_ITEM_RE", () => {
  test("matches an open item with either bullet and any indent", () => {
    for (const l of ["- [ ] 1. a", "* [ ] 1. a", "   - [ ] x", "\t- [ ]", "- [ ] ", "- [ ]\tx", "\u3000- [ ] x"]) assert.equal(openItemMatch(l), true, l);
  });
  test("does not match done, deferred or plain text", () => {
    for (const l of ["- [x] 1. a", "- [~] 1. a", "- [ ]x", "-[ ] 1.", "+ [ ] 1.", "text - [ ] 1.", "- [  ] 1."]) assert.equal(openItemMatch(l), false, l);
  });
  test("`\\s` is Python's: U+001F and U+0085 are space, U+FEFF is not", () => {
    assert.equal(openItemMatch("\u001f- [ ] a"), true);
    assert.equal(openItemMatch("\u0085- [ ] a"), true);
    assert.equal(openItemMatch("\ufeff- [ ] a"), false);
  });
  test("`.` stops at \\n only and `$` is before \\n only (re.M): \\r and U+2028 are ordinary text", () => {
    assert.equal(openItemMatch("- [ ] a\u2028b"), true);
    assert.equal(openItemMatch("- [ ] a\rb"), true);
    // the match is the whole first line, so the findall of a text lists each open line once
    assert.deepEqual(openItemFindAll("- [ ] a\nx\n* [ ] b\r\n- [x] c\n"), ["- [ ] a", "* [ ] b\r"]);
  });
  test("a search finds an open line in the middle of a text", () => {
    assert.equal(OPEN_ITEM_RE.test("head\n- [ ] 1. a\ntail"), true);
    assert.equal(OPEN_ITEM_RE.test("head\n- [x] 1. a"), false);
  });
  test("`.match` anchors at the start of the text, a search does not", () => {
    assert.equal(openItemMatch("head\n- [ ] 1. a"), false);
  });
});

describe("fenceMask and outsideFences", () => {
  test("fence lines and everything between are masked; the rest is kept", () => {
    assert.deepEqual(fenceMask(["a", "```", "b", "```", "c"]), [true, false, false, false, true]);
  });
  test("a fence may be indented by any Python space; ```lang opens too; an unclosed fence masks to the end", () => {
    assert.deepEqual(fenceMask(["\u3000```js", "x", "~~~", "```", "y"]), [false, false, false, false, true]);
    assert.deepEqual(fenceMask(["```", "x", "y"]), [false, false, false]);
  });
  test("outsideFences splits like str.splitlines and joins with \\n", () => {
    assert.equal(outsideFences("a\r\n```\nb\n```\nc\f- [ ] d\n"), "a\nc\n- [ ] d");
    assert.equal(outsideFences(""), "");
  });
});

describe("isLiveLedgerName", () => {
  test("LEDGER*.md with ledger a whole segment, case-insensitive, not archived or done", () => {
    for (const n of ["LEDGER.md", "LEDGER-x.md", "ledger_x.md", "Ledger.topic.MD", "LEDGER-a-b.md", "LEDGER-done-work.md"]) assert.equal(isLiveLedgerName(n), true, n);
    for (const n of ["LEDGERX.md", "LEDGER.txt", "notes.md", "LEDGER-x-archive.md", "ledger_old_archive.md", "LEDGER-x.done.md", "ledger_x.DONE.md", "LEDGER.done.md", "xLEDGER.md", "LEDGER", "ledge.md", ""]) assert.equal(isLiveLedgerName(n), false, n);
  });
});

describe("donePathOf, logPathOf, REF_HEADER_RE and insertLedgerRefsLines", () => {
  test("sibling path helpers replace trailing .md case-insensitively or append suffix", () => {
    assert.equal(donePathOf(".workflow/LEDGER-a.md"), ".workflow/LEDGER-a.done.md");
    assert.equal(donePathOf(".workflow/LEDGER-a.MD"), ".workflow/LEDGER-a.done.md");
    assert.equal(donePathOf(".workflow/LEDGER-a"), ".workflow/LEDGER-a.done.md");
    assert.equal(logPathOf(".workflow/LEDGER-a.md"), ".workflow/LEDGER-a.log");
    assert.equal(logPathOf(".workflow/LEDGER-a.MD"), ".workflow/LEDGER-a.log");
    assert.equal(logPathOf(".workflow/LEDGER-a"), ".workflow/LEDGER-a.log");
  });

  test("insertLedgerRefsLines places link under Tier:, else under # Title, else index 0, once", () => {
    const underTier = ["# LEDGER a\n", "tier: standard\n", "\n", "- [ ] 1. x\n"];
    assert.equal(insertLedgerRefsLines(underTier, ".workflow/LEDGER-a.md", "\n"), true);
    assert.deepEqual(underTier, ["# LEDGER a\n", "tier: standard\n", "Done: LEDGER-a.done.md | Log: LEDGER-a.log\n", "\n", "- [ ] 1. x\n"]);
    assert.equal(insertLedgerRefsLines(underTier, ".workflow/LEDGER-a.md", "\n"), false);

    const underTitle = ["# LEDGER a\r\n", "\r\n", "- [ ] 1. x\r\n"];
    assert.equal(insertLedgerRefsLines(underTitle, ".workflow/LEDGER-a.md", "\r\n"), true);
    assert.deepEqual(underTitle, ["# LEDGER a\r\n", "Done: LEDGER-a.done.md | Log: LEDGER-a.log\r\n", "\r\n", "- [ ] 1. x\r\n"]);

    const atTop = ["- [ ] 1. x\n"];
    assert.equal(insertLedgerRefsLines(atTop, "C:\\repo\\.workflow\\LEDGER-a.md", "\n", (p) => path.win32.basename(p)), true);
    assert.deepEqual(atTop, ["Done: LEDGER-a.done.md | Log: LEDGER-a.log\n", "- [ ] 1. x\n"]);

    const hasLog = ["# LEDGER a\n", "  Log: LEDGER-a.log\n", "- [ ] 1. x\n"];
    assert.equal(REF_HEADER_RE.test(hasLog[1]!), true);
    assert.equal(insertLedgerRefsLines(hasLog, ".workflow/LEDGER-a.md", "\n"), false);
  });
});

describe("sessionMarkerPath and the temp dir", () => {
  test("no id: null, and the temp dir is never asked", () => {
    let asked = 0;
    for (const id of [undefined, null, ""]) assert.equal(sessionMarkerPath(id, () => (asked++, "/t")), null);
    assert.equal(asked, 0);
  });
  test("keeps letters, digits, - and _ of the id (Unicode letters too)", () => {
    assert.equal(sessionMarkerPath("a/b c-d_e!ü1٣²", () => "/t"), path.join("/t", "fable-orch-model-abc-d_eü1٣².json"));
  });
  test("candidates: TMPDIR, TEMP, TMP when non-empty, then the platform list, then the cwd; relative ones resolve against the cwd", () => {
    assert.deepEqual(tempdirCandidates({ TMPDIR: "/a", TEMP: "", TMP: "rel" }, "/w", "linux"), ["/a", "/w/rel", "/tmp", "/var/tmp", "/usr/tmp", "/w"]);
    assert.deepEqual(tempdirCandidates({}, "/w", "linux"), ["/tmp", "/var/tmp", "/usr/tmp", "/w"]);
  });
  test("gettempdir takes the first usable candidate and fails like Python when none is", () => {
    assert.equal(gettempdir({ TMPDIR: "/a", TMP: "/b" }, "/w", (d) => d === "/b", "linux"), "/b");
    assert.throws(() => gettempdir({}, "/w", () => false, "linux"), /No usable temporary directory found/);
  });
});

describe("item line limit and the guard's item regex", () => {
  test("the limit is 1000 and the refusal text is the guard's", () => {
    assert.equal(ITEM_LINE_MAX, 1000);
    assert.equal(
      itemLineRefusal("3", 1234),
      "item 3 would be 1234 characters, over the limit of 1000 for an item line (text and notes); keep evidence in a file and link it",
    );
  });
  test("ITEM_LINE_RE names the id of an item line, with or without a deferred prefix", () => {
    assert.equal(ITEM_LINE_RE.exec("- [ ] 7. text")?.groups?.id, "7");
    assert.equal(ITEM_LINE_RE.exec("  * [x] V. verify")?.groups?.id, "V");
    assert.equal(ITEM_LINE_RE.exec("- [~] deferred: why — 4. text")?.groups?.id, "4");
    assert.equal(ITEM_LINE_RE.exec("- [ ] 12.")?.groups?.id, "12");
    assert.equal(ITEM_LINE_RE.exec("- [ ] 12.x"), null);
    assert.equal(ITEM_LINE_RE.exec("- [ ]12. a"), null);
  });
  test("the guard's regex and ledger.py's ITEM_RE accept the same lines and read the same id", () => {
    const lines = [
      "- [ ] 1. a", "* [x] 2. b", "- [~] deferred: r — 3. c", "- [ ] V. v", "- [ ] 1.", "- [ ] 1.x", "-  [ ] 1. a", "- [ ]  1. a", "- [?] 9. z", "- [ ] ٣. n", "- [ ] 007. z",
      "\u3000- [ ] 1. a", "\ufeff- [ ] 1. a", "- [ ] deferred: a — b — 5. t", "- [ ] 1.\n", "- [ ] 1.\nx", "- [ ] 1.\t", "- [😀] 1. a", "- [\n] 1. a", "text", "",
    ];
    for (const l of lines) {
      const a = ITEM_LINE_RE.exec(l);
      const b = ITEM_RE.exec(l);
      assert.equal(a === null, b === null, JSON.stringify(l));
      assert.equal(a?.groups?.id, b?.groups?.id, JSON.stringify(l));
    }
  });
});

describe("agreement with the Python functions", () => {
  const SNIPPET = [
    "import sys, json",
    "sys.path.insert(0, sys.argv[1])",
    "from ledger_guard_stop import OPEN_ITEM_RE, _fence_mask, _outside_fences",
    "from ledger_guard_write import _is_live_ledger_name, session_marker_path, item_line_refusal, _ITEM_LINE_RE, done_path_of, log_path_of, insert_ledger_refs",
    "v = json.load(sys.stdin)",
    "def run_refs(lines, lp, eol):",
    "  ls = list(lines)",
    "  ok = insert_ledger_refs(ls, lp, eol)",
    "  return {'ok': ok, 'lines': ls}",
    "out = {",
    "  'open': [bool(OPEN_ITEM_RE.match(s)) for s in v['open']],",
    "  'all': [OPEN_ITEM_RE.findall(s) for s in v['text']],",
    "  'mask': [_fence_mask(l) for l in v['lines']],",
    "  'outside': [_outside_fences(s) for s in v['text']],",
    "  'live': [_is_live_ledger_name(s) for s in v['names']],",
    "  'marker': [session_marker_path(s) for s in v['ids']],",
    "  'refusal': item_line_refusal('3', 1234),",
    "  'item': [(lambda m: m.group('id') if m else None)(_ITEM_LINE_RE.match(s)) for s in v['open']],",
    "  'done_paths': [done_path_of(p) for p in v['paths']],",
    "  'log_paths': [log_path_of(p) for p in v['paths']],",
    "  'refs': [run_refs(r['lines'], r['lp'], r['eol']) for r in v['refs']],",
    "}",
    "sys.stdout.buffer.write(json.dumps(out).encode())",
  ].join("\n");
  const open = ["- [ ] a", "* [ ] 1.", "\u001f- [ ] a", "\u0085- [ ] a", "\ufeff- [ ] a", "- [ ] a\u2028b", "- [ ] a\rb", "- [ ]x", "- [x] 1.", "\u3000* [ ]", "- [ ] 1.\n", "- [ ] 1.\nx", "x\n- [ ] 1.", "- [ ] ٣. a", ""];
  const text = ["a\r\n```\nb\n```\nc\f- [ ] d\n", "- [ ] a\n* [ ] b\r\n- [x] c\n", "```\n- [ ] 1.\n```\n- [ ] 2.\n", "x\u2028- [ ] y\u0085- [ ] z", "```", ""];
  const lines = [["a", "```", "b", "```", "c"], ["\u3000```js", "x", "```", "y"], ["```", "x"], ["\u001f```", "a"], [""]];
  const names = ["LEDGER.md", "ledger-x.md", "LEDGER_x_archive.md", "LEDGER-ARCHIVE.MD", "LEDGER-x.done.md", "ledger_x.DONE.md", "LEDGER.done.md", "LEDGERX.md", "Ledger.topic.md", "ledger.md.bak", "İledger.md"];
  const ids = ["abc", "a/b-c_d!", "größe٣²", "", "😀x"];
  const paths = [".workflow/LEDGER-a.md", ".workflow/LEDGER-a.MD", ".workflow/LEDGER-a", "LEDGER.md"];
  const refs = [
    { lines: ["# T\n", "Tier: standard\n", "- [ ] 1. a\n"], lp: ".workflow/LEDGER-a.md", eol: "\n" },
    { lines: ["# T\n", "- [ ] 1. a\n"], lp: ".workflow/LEDGER-a.md", eol: "\n" },
    { lines: ["- [ ] 1. a\n"], lp: ".workflow/LEDGER-a.md", eol: "\n" },
    { lines: ["# T\n", "Done: x\n"], lp: ".workflow/LEDGER-a.md", eol: "\n" },
  ];

  test("OPEN_ITEM_RE, findall, fence mask, outside_fences, live names, marker names, refusal text, guard item regex", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const tmp = fs.realpathSync.native(mkTestTmp("ledger-rules-"));
    const r = spawnSync(py.executable, ["-I", "-c", SNIPPET, SCRIPTS], { input: JSON.stringify({ open, text, lines, names, ids, paths, refs }), env: { TMPDIR: tmp }, encoding: "utf8" });
    rmTestTmp(tmp);
    assert.equal(r.status, 0, r.stderr);
    const want = JSON.parse(r.stdout) as Record<string, unknown>;
    assert.deepEqual(open.map(openItemMatch), want.open);
    assert.deepEqual(text.map(openItemFindAll), want.all);
    assert.deepEqual(lines.map((l) => fenceMask(l)), want.mask);
    assert.deepEqual(text.map(outsideFences), want.outside);
    assert.deepEqual(names.map(isLiveLedgerName), want.live);
    assert.deepEqual(ids.map((i) => sessionMarkerPath(i, () => tmp)), want.marker);
    assert.equal(itemLineRefusal("3", 1234), want.refusal);
    assert.deepEqual(open.map((s) => ITEM_LINE_RE.exec(s)?.groups?.id ?? null), want.item);
    assert.deepEqual(paths.map(donePathOf), want.done_paths);
    assert.deepEqual(paths.map(logPathOf), want.log_paths);
    assert.deepEqual(
      refs.map((x) => {
        const ls = [...x.lines];
        const ok = insertLedgerRefsLines(ls, x.lp, x.eol);
        return { ok, lines: ls };
      }),
      want.refs,
    );
  });
});

test("randomName: 8 characters, only [a-z0-9_]", () => {
  for (let i = 0; i < 200; i++) assert.match(randomName(), /^[a-z0-9_]{8}$/);
});
