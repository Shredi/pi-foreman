// mermaid flatten: the <style> strip repeats until stable, so a removal cannot assemble a new <style> block (CodeQL 30).
import { test } from "node:test";
import assert from "node:assert/strict";
import { flatten } from "../mermaid.ts";

test("flatten: a nested <style> split by another one leaves no style tag", () => {
  const out = flatten('<svg width="10" height="10"><sty<style></style>le>a{}</style><g/></svg>', "dark");
  assert.doesNotMatch(out, /<style/i);
});

test("flatten: a plain style block is still removed", () => {
  assert.doesNotMatch(flatten('<svg width="10" height="10"><style>a{}</style><g/></svg>', "light"), /<style/i);
});
