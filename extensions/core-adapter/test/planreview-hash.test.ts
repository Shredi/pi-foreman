import { test } from "node:test";
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { planVersionHash } from "../checkpoint.ts";

test("planVersionHash is SHA-256 of the bytes when there is no appendix", () => {
  const bytes = Buffer.from("# Plan A\n");
  const h = planVersionHash(bytes);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(h, crypto.createHash("sha256").update(bytes).digest("hex"));
});
