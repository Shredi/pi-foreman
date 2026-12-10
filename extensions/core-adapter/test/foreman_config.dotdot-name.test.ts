// `inFileRoot`: a name that only starts with two dots (`..x`) is inside the root; `..` and `../x` are not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inFileRoot } from "../configvalue.ts";

const root = (r: string) => ({ root: r }) as unknown as Parameters<typeof inFileRoot>[0];

test("inFileRoot: a directory named ..x below the root is inside; the parent and a sibling are outside", () => {
  assert.equal(inFileRoot(root("/r/sb"), "/r/sb/..x/f"), true);
  assert.equal(inFileRoot(root("/r/sb"), "/r/other"), false);
  assert.equal(inFileRoot(root("/r/sb"), "/r"), false);
});
