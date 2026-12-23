// Run by plain Node, outside Pi: `node pi-packages.mjs <pi root> <cwd> list|resolve`. Loads Pi through piroot.ts and prints the configured
// packages as JSON; `resolve` first does the package lookup Pi does at every start.
import { importPi } from "../../../extensions/core-adapter/piroot.ts";

const [piRoot, cwd, action] = process.argv.slice(2);
const { DefaultPackageManager, SettingsManager } = await importPi([piRoot]);
const agentDir = process.env.PI_CODING_AGENT_DIR;
const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: false }) });
if (action === "resolve") await manager.resolve();
console.log(JSON.stringify(manager.listConfiguredPackages()));
