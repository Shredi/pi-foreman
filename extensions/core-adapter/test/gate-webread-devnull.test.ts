// A read-only GET that throws its body away (`-o /dev/null`, `-O /dev/null`) is a web read: check (d) accepts the exact target /dev/null.
import { test } from "node:test";
import assert from "node:assert/strict";
import { webReadAllow } from "../webread.ts";

const ctx = { cwd: "/w/repo", scratch: ["/s/scr"] };
const verdict = (line: string): string => {
  const v = webReadAllow("bash", { command: line }, ctx);
  return !v.candidate ? "no candidate" : v.ok ? "pass" : `failed ${v.why}`;
};

test("curl GET with -o /dev/null passes; wget -O /dev/null passes", () => {
  assert.equal(verdict("curl -sS https://example.com/a -o /dev/null"), "pass");
  assert.equal(verdict("curl -sS -o /dev/null -w '%{http_code}' https://example.com/a"), "pass");
  assert.equal(verdict("wget -q -O /dev/null https://example.com/a"), "pass");
});

test("a POST with -o /dev/null is still refused; other output targets stay refused", () => {
  assert.match(verdict("curl -sS -X POST -d x=1 https://example.com/a -o /dev/null"), /^failed|no candidate/);
  assert.notEqual(verdict("curl -sS -X POST -d x=1 https://example.com/a -o /dev/null"), "pass");
  assert.match(verdict("curl -sS https://example.com/a -o /tmp/x"), /^failed \(d\)/);
  assert.match(verdict("curl -sS https://example.com/a -o /dev/nullx"), /^failed \(d\)/);
  assert.match(verdict("wget -q -O /dev/nullx https://example.com/a"), /^failed \(d\)/);
});
