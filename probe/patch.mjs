// Probe only: passes the two preloads as plain paths, because Bun on Windows rejects `--import file:///D:/...`.
// Fails when a call site is not found, so the run never tests an unpatched tree.
import fs from "node:fs";
const sites = [
  ["node_modules/pi-subagents/bundle/chunk-AJWRYQPH.js",
    'new URL("../../../runner-peer-preload.mjs", new URL("../src/runs/background/async-execution.js", import.meta.url).href).href',
    'fileURLToPath(new URL("../../../runner-peer-preload.mjs", new URL("../src/runs/background/async-execution.js", import.meta.url).href))'],
  ["node_modules/pi-subagents/src/runs/background/async-execution.js",
    'new URL("../../../runner-peer-preload.mjs", import.meta.url).href',
    'decodeURIComponent(new URL("../../../runner-peer-preload.mjs", import.meta.url).pathname.replace(/^\\/(?=[A-Za-z]:)/, ""))'],
  ["node_modules/pi-intercom/broker/spawn.ts", "pathToFileURL(getTsxLoaderPath(extensionDir)).href", "getTsxLoaderPath(extensionDir)"],
];
for (const [file, from, to] of sites) {
  const text = fs.readFileSync(file, "utf8");
  if (text.split(from).length !== 2) { console.error(`${file}: call site not found exactly once`); process.exit(1); }
  fs.writeFileSync(file, text.replace(from, () => to));
  console.log(`patched ${file}`);
}
