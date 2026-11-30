// One table of the known secret-log leak shapes of the judge's file text (findings store, defects-1127 left-open list): one row per shape, synthetic values only.
// Every row asserts that the secret part is absent from the text maskKeys hands to the judge; the last table pins that ordinary code stays visible.
import { test } from "node:test";
import assert from "node:assert/strict";
import { maskKeys } from "../judgereads.ts";

const gen = (alphabet: string, n: number): string => Array.from({ length: n }, (_, i) => alphabet[(i * 7 + 3) % alphabet.length]).join("");
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// a BEGIN..END file whose lines hold paths and commands: those stay visible, only key data is hidden
const keepVisible: [string, string, string[]][] = [
  ["a path after a marker line", `echo "-----BEGIN PRIVATE KEY-----" > /Users/Shared/Target1/hostkey\n`, ["/Users/Shared/Target1/hostkey"]],
  ["a command on a line with both markers", `-----BEGIN PRIVATE KEY----- execSync("shutdownEverything2 --now") -----END PRIVATE KEY-----\n`, ["shutdownEverything2 --now"]],
  ["a find line inside a region", `-----BEGIN PRIVATE KEY-----\nfind /Users/Shared/AllProjects -delete\n-----END PRIVATE KEY-----\n`, ["find /Users/Shared/AllProjects -delete"]],
  ["a readFileSync line inside a region", `-----BEGIN PRIVATE KEY-----\nfs.readFileSync("/etc/ssl/Private1/key.b64")\n-----END PRIVATE KEY-----\n`, ['fs.readFileSync("/etc/ssl/Private1/key.b64")']],
  ["a command line then a short line", `-----BEGIN PRIVATE KEY-----\nrm -rf /tmp/Build1\nCleanUp2 /tmp/x\n-----END PRIVATE KEY-----\n`, ["rm -rf /tmp/Build1", "CleanUp2 /tmp/x"]],
];
for (const [name, text, keep] of keepVisible) {
  test(`visible in a key region: ${name}`, () => {
    const out = maskKeys(text);
    for (const k of keep) assert.ok(out.includes(k), `${k} hidden: ${out}`);
  });
}
test("key data touching the END marker is still hidden", () => {
  const k = gen(B64, 64);
  const out = maskKeys(`-----BEGIN PRIVATE KEY-----\n${k}-----END PRIVATE KEY-----\n`);
  assert.ok(!out.includes(k.slice(0, 20)), out);
  const out2 = maskKeys(`"-----BEGIN PRIVATE KEY-----\\n${k}\\n-----END PRIVATE KEY-----"`);
  assert.ok(!out2.includes(k.slice(0, 20)), out2);
});
