// D306: `foreman doctor` (and its help) is skip-only; `doctor warm`, any other subcommand and any extra argument are not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SKIP_ONLY, skipOnlyOk } from "../fastallow.ts";

test("foreman doctor and its help are skip-only", () => {
  assert.ok(SKIP_ONLY.has("foreman"));
  for (const a of [["doctor"], ["doctor", "--help"], ["doctor", "-h"]]) assert.equal(skipOnlyOk("foreman", a), true, a.join(" "));
});

test("doctor warm, other subcommands and extra arguments are not skip-only", () => {
  for (const a of [[], ["doctor", "warm"], ["doctor", "x"], ["doctor", "--help", "x"], ["doctor", "-h", "-h"], ["setup"], ["--help"], ["x", "doctor"], ["doctor", ""]]) assert.equal(skipOnlyOk("foreman", a), false, a.join(" "));
});
