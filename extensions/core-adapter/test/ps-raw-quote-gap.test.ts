import assert from "node:assert/strict";
import { test } from "node:test";
import { gateEvaluate } from "../gate.ts";

// Known gap 6dea3556c1: the raw-quote readers treat a typographic literal as computed. Pin the escalation, not an unchecked allow.
// These inputs are never executed.
for (const [label, body] of [["recursive system delete", "Remove-Item -Recurse ~"], ["credential print", "gh auth token"]]) {
  for (const [left, right] of [["‘", "’"], ["“", "”"]]) {
    test(`6dea3556c1: ${label} in U+${left.charCodeAt(0).toString(16)} quotes still escalates`, () => {
      const cwd = "/work";
      const literal = `iex ${left}${body}${right}`;
      for (const [tool, command] of [["powershell", literal], ["bash", `pwsh -c "${literal}"`]]) {
        for (const child of [false, true]) {
          const answer = gateEvaluate(tool, { command }, cwd, {
            env: () => ({ cwd, home: "/home/test", platform: "linux", writeRoots: [cwd], child, builder: child, resolver: () => null }),
            unclassified: "judge",
          });
          if (answer.result && "ask" in answer.result) assert.equal(answer.result.rule, "danger-delete-unknown-target", `${tool}: owner ask`);
          else assert.equal(answer.danger?.name, "danger-delete-unknown-target", `${tool}: judge look`);
        }
      }
    });
  }
}
