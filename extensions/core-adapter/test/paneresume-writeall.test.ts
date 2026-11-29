// writeAll (paneresume-cli.ts): a write that takes fewer bytes than asked is continued until the whole line is out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeAll } from "../paneresume-cli.ts";

test("writeAll continues after short writes until every byte is written, multi-byte characters included", () => {
  const got: Buffer[] = [];
  const data = "line äö 'x'\n";
  writeAll(3, data, (fd, buf, off) => {
    assert.equal(fd, 3);
    const n = Math.min(3, buf.length - off);
    got.push(buf.subarray(off, off + n));
    return n;
  });
  assert.equal(Buffer.concat(got).toString(), data);
  assert.ok(got.length > 2, "several writes");
});

test("writeAll passes a write error through", () => {
  assert.throws(() => writeAll(3, "x\n", () => { throw new Error("EBADF"); }), /EBADF/);
});
