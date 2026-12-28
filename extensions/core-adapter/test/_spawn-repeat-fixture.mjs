// spawn-guard.test.ts and git-starts.test.ts load this before _spawn-count.mjs wraps the same calls.
import cp from "node:child_process";
import fs, { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { inspect } from "node:util";

const params = new URL(import.meta.url).searchParams;
if (params.has("gitRoot")) globalThis[Symbol.for("pi-foreman.git-starts")] = { root: params.get("gitRoot"), data: params.get("gitData"), platform: params.get("gitPlatform") ?? undefined };
if (params.has("watchGitData")) {
  const original = fs.readFileSync;
  fs.readFileSync = function (file, ...args) {
    if ((file instanceof URL ? fileURLToPath(file) : file) === params.get("watchGitData")) process.stderr.write("read actual git-start data\n");
    return original.call(this, file, ...args);
  };
  syncBuiltinESMExports();
}
const dir = params.get("countDir");
const replay = params.has("replay");
const counts = {};
function count(file) {
  const name = path.basename(file).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
  const kind = name === "npx" ? "npm" : name.startsWith("python") ? "python" : ["git", "node", "npm"].includes(name) ? name : "other";
  counts[kind] = (counts[kind] ?? 0) + 1;
}

if (dir) {
  // Both spawn and execFile go through this prototype. Leave all async starts real.
  const proto = cp.ChildProcess.prototype;
  const original = proto.spawn;
  proto.spawn = function (options) {
    const result = original.apply(this, arguments);
    if (this.pid > 0) count(options.file);
    return result;
  };
  process.on("exit", () => writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ file: "extensions/core-adapter/test/spawn-guard.test.ts", ...counts })));
}

for (const name of ["spawnSync", "execFileSync", "execSync"]) {
  const original = cp[name];
  const recorded = new Map();
  cp[name] = function (...args) {
    // These fixtures use small, fixed argument shapes. Keep cwd forms and BigInt arguments distinct,
    // without invoking option getters. Only the first call of each shape reaches Node.
    const key = replay ? inspect(args, { depth: null, maxStringLength: null, getters: false }) : undefined;
    const prior = recorded.get(key);
    if (prior) {
      if ("error" in prior) throw prior.error;
      return prior.result;
    }
    const file = name === "execSync" ? "sh" : args[0];
    let result;
    try {
      result = original.apply(this, args);
    } catch (error) {
      if (error?.pid > 0) {
        if (dir) count(file);
        if (replay) recorded.set(key, { error });
      }
      throw error;
    }
    if (name !== "spawnSync" || result.pid > 0) {
      if (dir) count(file);
      if (replay) recorded.set(key, { result });
    }
    return result;
  };
}
