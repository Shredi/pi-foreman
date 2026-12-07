// `foreman share serve` (share-cli.ts): dispatch to the server, no extra arguments.
import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../share-cli.ts";
import type { CliDeps } from "../share-cli.ts";

test("serve runs the server and returns its exit code; extra arguments print usage", async () => {
  let ran = 0;
  const deps = (): CliDeps => ({ agentDir: "/nowhere", host: "", now: Date.now, serve: async () => (ran++, 3) });
  let err = "";
  assert.equal(await main(["serve"], () => undefined, (s) => (err += s), deps), 3);
  assert.equal(ran, 1);
  assert.equal(await main(["serve", "now"], () => undefined, (s) => (err += s), deps), 2);
  assert.equal(ran, 1);
  assert.match(err, /usage: foreman share cert \[renew\] \| serve/);
});
