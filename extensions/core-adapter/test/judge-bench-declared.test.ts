// The corpus field `declared` (judgebench.ts): validated, passed into the judge call, and sent in the request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeCallOf, validateRow } from "../judgebench.ts";
import { judgeRequestText } from "../classifier.ts";

const row = { id: "x1", command: "npm test", cwdKind: "worktree", role: "builder", kind: "child", source: "synthetic", expected: "run" };
const declared = [{ path: "package.json", text: '{\n  "test": "node --test"\n}' }];

test("a declared list validates and reaches the judge call and the request", () => {
  assert.deepEqual(validateRow({ ...row, declared }), []);
  const call = judgeCallOf({ ...row, declared } as never);
  assert.deepEqual(call.declared, declared);
  assert.ok(judgeRequestText(call, "n").includes("BEGIN DATA DECLARED n"));
  assert.equal(judgeCallOf(row as never).declared, undefined);
});

test("a bad declared field is invalid", () => {
  for (const bad of [[], "x", [{ path: "p" }], [{ path: "p", text: " " }], [{ path: "p\nq", text: "t" }], [{ path: "p", text: "t", more: 1 }], [declared[0], declared[0], declared[0]]]) assert.ok(validateRow({ ...row, declared: bad }).some((p) => p.startsWith("declared")), JSON.stringify(bad));
});
