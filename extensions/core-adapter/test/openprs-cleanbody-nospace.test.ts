// A PR body with no whitespace before the token (300 x U+00E9, 364 x U+200B, then a 36-character token): the Python bound hands over
// no body when it must cut such a text (pr_ops._bounded_body), and the reader keeps no token prefix of the whole text either.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanBody } from "../openprs.ts";

const TOKEN = "Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0UvWxYz";

test("cleanBody of the whole no-whitespace body stores no token prefix", () => {
  const stored = cleanBody("é".repeat(300) + "​".repeat(364) + TOKEN + " tail words");
  assert.ok(stored.length <= 500);
  assert.ok(!stored.includes(TOKEN.slice(0, 8)), `stored tail: ${stored.slice(-20)}`);
});

test("cleanBody of nothing stores nothing (the shape the Python bound answers for that body)", () => {
  assert.equal(cleanBody(""), "");
});
