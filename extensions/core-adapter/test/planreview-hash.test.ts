import { test } from "node:test";
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { sha256 } from "../checkpoint.ts";
import { planReviewHash } from "../planreview.ts";

test("planReviewHash is SHA-256 of the bytes", () => {
  const bytes = Buffer.from("# Plan A\n");
  const h = planReviewHash(bytes);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(h, crypto.createHash("sha256").update(bytes).digest("hex"));
  assert.equal(h, sha256(bytes));
});
