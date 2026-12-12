// `herdr-app` is skip-only in exactly one word: ls, status, commands, --help, --version, --skill. Every other form (do, shot, check, feedback, no argument, extra words) is not listed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SKIP_ONLY, skipOnlyOk } from "../fastallow.ts";

test("herdr-app ls, status, commands, --help, --version and --skill are skip-only", () => {
  assert.ok(SKIP_ONLY.has("herdr-app"));
  for (const w of ["ls", "status", "commands", "--help", "--version", "--skill"]) assert.equal(skipOnlyOk("herdr-app", [w]), true, w);
});

test("herdr-app do, shot, check, feedback, no argument, two words and any other option are not skip-only", () => {
  const no: string[][] = [
    [], ["do"], ["do", "agent.focus", "--terminal", "t7"], ["shot"], ["shot", "x.png"], ["check", "x"], ["check"], ["feedback", "x"], ["feedback"],
    ["ls", "x"], ["status", "--x"], ["status", "--errors"], ["commands", "do"], ["--skill", "x"], ["--help", "do"], ["-h"], ["--x"], ["LS"], ["status "], [""], ["ls", ""],
  ];
  for (const a of no) assert.equal(skipOnlyOk("herdr-app", a), false, JSON.stringify(a));
});
