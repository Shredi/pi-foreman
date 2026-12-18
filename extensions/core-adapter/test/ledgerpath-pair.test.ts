import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { combineLedgerText, readLedgerPair } from "../ledgerpath.ts";
import { trackedTmp } from "./_tmpbase.ts";

describe("combineLedgerText", () => {
  test("returns live verbatim when done is null or empty", () => {
    const live = "# LEDGER\n```\nunclosed";
    assert.equal(combineLedgerText(live, null), live);
    assert.equal(combineLedgerText(live, ""), live);
  });

  test("closes an unclosed fence before appending done", () => {
    const live = "# LEDGER\n   ```ts\nconst x = 1;";
    const done = "- [x] 1. old\n";
    assert.equal(combineLedgerText(live, done), `${live}\n\`\`\`\n\n${done}`);
  });

  test("appends done with blank line when fences are balanced", () => {
    const live = "# LEDGER\n```\nok\n```\n- [ ] 2. open\n";
    const done = "- [x] 1. old\n";
    assert.equal(combineLedgerText(live, done), `${live}\n\n${done}`);
  });
});

describe("readLedgerPair", () => {
  test("returns all nulls for null or missing live ledger", () => {
    assert.deepEqual(readLedgerPair(null), { live: null, done: null, combined: null, path: null, donePath: null });
    const dir = trackedTmp("pf-pair-");
    assert.deepEqual(readLedgerPair(path.join(dir, ".workflow", "LEDGER-missing.md")), {
      live: null,
      done: null,
      combined: null,
      path: null,
      donePath: null,
    });
  });

  test("reads live without done when .done.md is missing", () => {
    const dir = trackedTmp("pf-pair-");
    const wf = path.join(dir, ".workflow");
    fs.mkdirSync(wf, { recursive: true });
    const livePath = path.join(wf, "LEDGER-a.md");
    fs.writeFileSync(livePath, "- [ ] 2. open\n");
    assert.deepEqual(readLedgerPair(livePath), {
      live: "- [ ] 2. open\n",
      done: null,
      combined: "- [ ] 2. open\n",
      path: livePath,
      donePath: null,
    });
  });

  test("reads live and regular .done.md pair and combines them", () => {
    const dir = trackedTmp("pf-pair-");
    const wf = path.join(dir, ".workflow");
    fs.mkdirSync(wf, { recursive: true });
    const livePath = path.join(wf, "LEDGER-a.md");
    const donePath = path.join(wf, "LEDGER-a.done.md");
    fs.writeFileSync(livePath, "- [ ] 2. open\n");
    fs.writeFileSync(donePath, "- [x] 1. done\n");
    assert.deepEqual(readLedgerPair(livePath), {
      live: "- [ ] 2. open\n",
      done: "- [x] 1. done\n",
      combined: "- [ ] 2. open\n\n\n- [x] 1. done\n",
      path: livePath,
      donePath,
    });
  });

  test("skips symlink or directory .done.md safely", () => {
    const dir = trackedTmp("pf-pair-");
    const wf = path.join(dir, ".workflow");
    fs.mkdirSync(wf, { recursive: true });
    const livePath = path.join(wf, "LEDGER-a.md");
    const realDone = path.join(wf, "real.done.md");
    const linkDone = path.join(wf, "LEDGER-a.done.md");
    fs.writeFileSync(livePath, "- [ ] 2. open\n");
    fs.writeFileSync(realDone, "- [x] 1. secret\n");
    fs.symlinkSync(realDone, linkDone);
    assert.deepEqual(readLedgerPair(livePath), {
      live: "- [ ] 2. open\n",
      done: null,
      combined: "- [ ] 2. open\n",
      path: livePath,
      donePath: null,
    });

    const liveB = path.join(wf, "LEDGER-b.md");
    fs.writeFileSync(liveB, "- [ ] 1. open\n");
    fs.mkdirSync(path.join(wf, "LEDGER-b.done.md"));
    assert.deepEqual(readLedgerPair(liveB), {
      live: "- [ ] 1. open\n",
      done: null,
      combined: "- [ ] 1. open\n",
      path: liveB,
      donePath: null,
    });
  });
});
