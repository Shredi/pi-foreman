// Runs each adapter test file in its own `bun test`; a file that fails is run once under Node as the control.
// usage: node probe/sweep.mjs <i>/<n>. Writes probe/out/sweep-<i>.tsv and one log per failure. Always exits 0 when complete.
import { globSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";

const [i, n] = process.argv[2].split("/").map(Number);
const preload = "./extensions/core-adapter/test/_hermetic-env.mjs";
const all = globSync(["extensions/core-adapter/test/*.test.ts", "extensions/core-adapter/test/retired/*.test.ts",
  "integrations/herdr-app/pi-foreman/*.test.mjs", "integrations/herdr-app/pi-foreman-plan/*.test.mjs"])
  .map((f) => f.split(path.sep).join("/")).sort();
const files = all.filter((_, k) => k % n === i - 1);
const out = "probe/out";
mkdirSync(out, { recursive: true });
const tsv = `${out}/sweep-${i}.tsv`;
writeFileSync(tsv, "file\tbun\tnode\tfirst_error\n");
const LIMIT = 180_000;

function run(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let text = "", late = false;
    for (const s of [child.stdout, child.stderr]) s.setEncoding("utf8").on("data", (d) => { text += d; });
    const timer = setTimeout(() => { late = true; spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)]); }, LIMIT);
    const done = (r) => { clearTimeout(timer); resolve({ result: late ? "timeout" : r, text }); };
    child.on("error", (e) => done(`spawn ${e.code}`));
    child.on("exit", (code) => setTimeout(() => done(code === 0 ? "pass" : "fail"), 300));
  });
}

const count = { pass: 0, both: 0, bunOnly: 0 };
let next = 0;
async function worker() {
  while (next < files.length) {
    const file = files[next++];
    const bun = await run(path.resolve("probe/shim/bun.exe"), ["test", "--preload", preload, "--timeout", "120000", `./${file}`]);
    if (bun.result === "pass") { count.pass++; continue; }
    const node = await run(process.execPath, ["--import", preload, "--test", file]);
    if (node.result === "pass") count.bunOnly++; else count.both++;
    const lines = bun.text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split(/\r?\n/).map((s) => s.trim());
    const first = lines.find((s) => /^(?:error:|\w*Error:|panic)/i.test(s)) ?? lines.find((s) => /^\(fail\)/.test(s)) ?? "";
    const row = `${file}\t${bun.result}\t${node.result}\t${first.replaceAll("\t", " ").slice(0, 200)}`;
    appendFileSync(tsv, `${row}\n`);
    console.log(row);
    writeFileSync(`${out}/${path.basename(file)}.log`, bun.text);
  }
}
await Promise.all([worker(), worker(), worker()]);
console.log(`shard ${i}/${n}: ${files.length} files, ${count.pass} pass under Bun, ${count.bunOnly} fail only under Bun, ${count.both} fail under both`);
process.exit(0);
