// Probe only: the small changes that let pi-foreman run inside the official standalone Pi program (Bun inside), without `node`.
// Fails when a call site is not found, so the run never tests an unpatched tree.
import fs from "node:fs";
import path from "node:path";
const npmPi = JSON.stringify(path.resolve("node_modules/@earendil-works/pi-coding-agent"));
const AD = "extensions/core-adapter/";
const sites = [
  // Pi's virtual start file cannot be resolved on disk
  ["scripts/foreman_release_steps.mjs", "if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)))", "if (process.argv[1] === fileURLToPath(import.meta.url))", 1],
  // helper scripts run by the Pi program itself, acting as Bun
  [AD + "testrunowner.ts", "env: o.env ?? process.env", 'env: { ...(o.env ?? process.env), BUN_BE_BUN: "1" }', 2],
  [AD + "testruntool.ts", "env: exec.env ?? process.env", 'env: { ...(exec.env ?? process.env), BUN_BE_BUN: "1" }', 2],
  [AD + "pageserver.ts", "env: { ...env, PI_CODING_AGENT_DIR: agentDir },", 'env: { ...env, PI_CODING_AGENT_DIR: agentDir, BUN_BE_BUN: "1" },', 1],
  [AD + "shareserver.ts", "env: { ...env, PI_CODING_AGENT_DIR: agentDir },", 'env: { ...env, PI_CODING_AGENT_DIR: agentDir, BUN_BE_BUN: "1" },', 1],
  // stand-in for an MCP config loader of our own: read Pi's loader from the npm package
  [AD + "mcpchild.ts", "  return installed();", `  return process.versions.bun ? ${npmPi} : installed();`, 1],
  // the message broker of pi-intercom
  ["node_modules/pi-intercom/broker/spawn.ts", "command: getNodeCommand(nodePath),", "command: nodePath,", 1],
  ["node_modules/pi-intercom/broker/spawn.ts", 'args: ["--import", pathToFileURL(getTsxLoaderPath(extensionDir)).href, brokerPath],', "args: [brokerPath],", 1],
  ["node_modules/pi-intercom/broker/spawn.ts", 'NODE_NO_WARNINGS: "1" },', 'NODE_NO_WARNINGS: "1", BUN_BE_BUN: "1" },', 1],
  // the test rig: start the Pi program, and the MCP test servers on Bun
  ["tests/replay/driver.py", '[_tool("node"), str(pi_cli())] +', '[os.environ["PROBE_PI_BIN"]] +', 1],
  ["tests/replay/test_replay.py", 'shutil.which("node")', 'shutil.which("bun")', 1],
  ["tests/replay/test_replay_child_mcp_scope.py", '"command": "node"', '"command": "bun"', 2],
  ["tests/replay/test_replay_child_mcp_frozen.py", '"command": "node"', '"command": "bun"', 1],
];
for (const [file, from, to, n] of sites) {
  const text = fs.readFileSync(file, "utf8");
  const found = text.split(from).length - 1;
  if (found !== n) { console.error(`${file}: expected ${n} call site(s), found ${found}: ${from}`); process.exit(1); }
  fs.writeFileSync(file, text.replaceAll(from, () => to));
  console.log(`patched ${file} (${n})`);
}
