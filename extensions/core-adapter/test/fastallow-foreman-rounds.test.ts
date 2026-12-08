// D348: `foreman rounds` with its five options is skip-only; any other option, a missing or odd value and an extra word are not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { skipOnlyOk } from "../fastallow.ts";

test("foreman rounds with its options is skip-only", () => {
  for (const a of [["rounds"], ["rounds", "--since", "30d"], ["rounds", "--json"], ["rounds", "--workspace", "here", "--branch", "round/x", "--pr", "12", "--since", "7d", "--json"], ["rounds", "--json", "--since", "30d"]]) assert.equal(skipOnlyOk("foreman", a), true, a.join(" "));
});

test("other options, odd values and extra words are not skip-only", () => {
  for (const a of [["rounds", "--since"], ["rounds", "--since", "--json"], ["rounds", "--since=30d"], ["rounds", "--out", "x"], ["rounds", "x"], ["rounds", "--since", "30d", "extra"], ["rounds", "--branch", "a b"], ["rounds", "--branch", "$(id)"], ["rounds", "--branch", "x;y"], ["rounds", "--json", "--json", "-x"], ["rounds", "--pr", ""], ["rounds", "-h"], ["Rounds"]]) assert.equal(skipOnlyOk("foreman", a), false, a.join(" "));
});
