// The live runner's snapshot keys: file names map like Python's os.fsdecode, a U+FEFF inside a name survives and no two files share a key.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { fsdecode, snapshot } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

describe("parity snapshot keys", () => {
  test("names with U+FEFF stay distinct keys equal to the names as written", () => {
    const dir = mkTestTmp("pf-snap-");
    try {
      const names = ["a﻿b", "﻿x", "ab"];
      for (const n of names) fs.writeFileSync(path.join(dir, n), n);
      const keys = [...snapshot(dir).keys()].sort();
      assert.deepEqual(keys, names.map((n) => path.join(dir, n)).sort());
    } finally {
      rmTestTmp(dir);
    }
  });

  test("fsdecode equals utf8 decoding for valid names and maps a stray byte to U+DC00+byte", () => {
    for (const n of ["plain", "a﻿b", "﻿", "﻿x﻿", "äö€😀"]) {
      assert.equal(fsdecode(Buffer.from(n, "utf8")), Buffer.from(n, "utf8").toString("utf8"));
    }
    assert.equal(fsdecode(Buffer.from([0x80])), "\uDC80");
    assert.equal(fsdecode(Buffer.from([0x61, 0xff, 0x62])), "a\uDCFFb");
  });
});
