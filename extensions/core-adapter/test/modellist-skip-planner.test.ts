import assert from "node:assert/strict";
import { test } from "node:test";
import { LadderState } from "../ladder.ts";
import { ReviewerSkips } from "../reviewerskip.ts";
import { listed, plan } from "./_listlaunch.ts";

const weak = "p/weak:low", alternate = "q/strong:high", last = "p/strong:high";
const ranks = new Map([["p", [{ match: "*/strong", tier: 1 }, { match: "weak", tier: 2 }]]]);

test("heavy floor skips a noted strong entry, but not down to an unnoted weak entry", () => {
  const roles = { builder: listed(weak, alternate, last) };
  const propose = (onlyLast: boolean) => {
    const input = { agent: "builder" };
    const result = plan(input, roles, new LadderState(), { ranks, tier: "heavy", outageOf: (entry) => entry === last || (!onlyLast && entry === alternate) ? "limit" : null });
    return { pick: result.picks.get(input), notices: result.notices };
  };
  assert.equal(propose(true).pick?.written, alternate);
  assert.equal(propose(false).pick?.written, last);
  assert.match(propose(false).notices[0], /retrying p\/strong:high.*all eligible entries/);
});

test("a skip note expires at one hour and its receipt cleans the entry into one line", () => {
  const dirty = "p/first\nmodel\u0007";
  const skips = new ReviewerSkips();
  const hour = 60 * 60 * 1000;
  const now = Date.now();
  const pick = () => {
    const input = { agent: "explorer" };
    const result = plan(input, { explorer: listed(dirty, alternate) }, new LadderState(), { outageOf: skips.outageState(() => []) });
    return { written: result.picks.get(input)?.written, notices: result.notices };
  };
  skips.note("old", dirty, { cause: "limit", provider: "p" }, now - hour);
  assert.deepEqual(pick(), { written: dirty, notices: [] });
  skips.note("active", dirty, { cause: "login", provider: "p" }, now - hour + 60_000);
  assert.deepEqual(pick(), { written: alternate, notices: ["pi-foreman: explorer skipped p/first model (login)."] });
});
