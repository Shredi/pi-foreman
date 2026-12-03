// scripts/foreman_test_run.mjs removeTicket: of several processes dropping the same ticket exactly one counts the drop.
import { test } from "node:test";
import "./_sandbox-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = pathToFileURL(path.join(ROOT, "scripts", "foreman_test_run.mjs")).href;

const CHILD = `
import * as fs from "node:fs";
const { removeTicket } = await import(process.argv[1]);
const dir = process.argv[2];
const names = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
process.stdout.write("ready\\n");
await new Promise((r) => process.stdin.once("data", r));
let wins = 0;
for (const n of names) if (removeTicket(dir, n)) wins++;
console.log(JSON.stringify({ wins }));
process.exit(0);
`;

test("several processes dropping the same tickets: one winner per ticket, nothing left behind", { timeout: 30_000 }, async (t) => {
  let kids = [];
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-drop-")));
  try {
    const q = path.join(dir, "q");
    fs.mkdirSync(q);
    const names = Array.from({ length: 200 }, (_, i) => `t-${String(i).padStart(4, "0")}`);
    for (const n of names) fs.writeFileSync(path.join(q, n), "{}");
    const list = path.join(dir, "names.json");
    fs.writeFileSync(list, JSON.stringify(names));
    kids = Array.from({ length: 4 }, () => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", CHILD, SCRIPT, q, list], { signal: t.signal, stdio: ["pipe", "pipe", "inherit"] });
      let out = "";
      c.stdout.on("data", (d) => (out += d));
      const ready = new Promise((resolve, reject) => {
        const t = setInterval(() => out.includes("ready") && (clearInterval(t), resolve()), 10);
        c.once("close", (code) => {
          clearInterval(t);
          reject(new Error(`child exited with code ${code} before printing ready; stdout: ${JSON.stringify(out)}`));
        });
      });
      const done = new Promise((r) => c.on("close", () => r(out)));
      return { c, ready, done };
    });
    await Promise.all(kids.map((k) => k.ready));
    for (const k of kids) k.c.stdin.write("go\n");
    const outs = await Promise.all(kids.map((k) => k.done));
    const wins = outs.map((o) => JSON.parse(o.trim().split("\n").pop()).wins);
    assert.equal(
      wins.reduce((a, b) => a + b, 0),
      names.length,
      `wins per process: ${wins.join(",")}`,
    );
    assert.deepEqual(fs.readdirSync(q), []);
  } finally {
    for (const k of kids) if (k.c.exitCode === null && k.c.signalCode === null) k.c.kill();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});
