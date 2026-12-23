// Pi's model data folder, found by plain path lookup. Shared by setup.mjs and /foreman doctor; plain JS, no dependencies.
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

import { shimScript } from "./pi-shim.mjs";

export { shimScript };

const WIN = process.platform === "win32";

/** The @earendil-works/pi-coding-agent folder `file` (after symlinks) lies in, or null. */
function piPackageOf(file) {
  let d;
  try {
    d = fs.realpathSync(file);
  } catch {
    return null;
  }
  for (;;) {
    if (path.basename(d) === "pi-coding-agent" && path.basename(path.dirname(d)) === "@earendil-works") return d;
    if (path.dirname(d) === d) return null;
    d = path.dirname(d);
  }
}

/**
 * `npm root -g`: the answer recorded in the slot is reused ("" when npm failed; only a successful npm answer counts, unlike
 * owned.ts `resolveNpmRoot`, which falls back to a prefix guess); npm starts only when none is recorded, and the answer is
 * recorded for owned.ts `npmRootOnce`, so a process starts one `npm root -g` for both lookups. Exception: this sync call while
 * the first session's async lookup is still in flight (at most 4 s) cannot wait and starts its own. The answer and the test seam
 * (`seed`, set by the test preload) live in the slot owned.ts documents at `npmRootOnce`.
 */
function npmRootGlobal() {
  const slot = ((globalThis[Symbol.for("pi-foreman.npm-root")] ??= {}));
  if (slot.seed !== undefined) return slot.seed ?? "";
  if (slot.npmAnswer === undefined) {
    const r = spawnSync(WIN ? "npm.cmd" : "npm", ["root", "-g"], { encoding: "utf8", timeout: 30_000, shell: WIN, windowsHide: true });
    const last = r.status === 0 ? (r.stdout || "").trim().split(/\r?\n/).pop() : "";
    slot.npmAnswer ??= last && path.isAbsolute(last) ? last : "";
  }
  return slot.npmAnswer;
}

/**
 * Pi's model data folder (<provider>.json files), found by plain path lookup: no module resolution, no network.
 * Order: PI_FOREMAN_PI_AI_DATA (the folder itself; also the test hook), PI_FOREMAN_PI_BIN, every `pi` on PATH that
 * resolves into the pi-coding-agent package (a plain-file launcher is skipped), then `npm root -g`.
 * Returns { dir } or { error }.
 */
export function piModelDataDir() {
  const override = (process.env.PI_FOREMAN_PI_AI_DATA || "").trim();
  if (override) return fs.existsSync(override) ? { dir: path.resolve(override) } : { error: `PI_FOREMAN_PI_AI_DATA ${override} does not exist` };
  const found = () => {
    const bin = process.env.PI_FOREMAN_PI_BIN;
    const fromBin = bin ? piPackageOf(path.resolve(bin)) : null;
    if (fromBin) return fromBin;
    for (const dir of (process.env.PATH || process.env.Path || "").split(path.delimiter).filter(Boolean)) {
      for (const name of WIN ? ["pi.exe", "pi.cmd", "pi"] : ["pi"]) {
        const file = path.join(dir, name);
        if (!fs.existsSync(file)) continue;
        let target = file;
        if (name === "pi.cmd") {
          try {
            target = shimScript(file, dir);
          } catch {
            target = null;
          }
        }
        const pkg = target ? piPackageOf(target) : null;
        if (pkg) return pkg;
      }
    }
    const root = npmRootGlobal();
    const pkg = root ? path.join(root, "@earendil-works", "pi-coding-agent") : null;
    return pkg && fs.existsSync(pkg) ? pkg : null;
  };
  const pkg = found();
  if (!pkg) return { error: "the Pi package (@earendil-works/pi-coding-agent) was not found; set PI_FOREMAN_PI_BIN to its cli.js" };
  const rel = path.join("@earendil-works", "pi-ai", "dist", "providers", "data");
  for (const dir of [path.join(pkg, "node_modules", rel), path.join(path.dirname(path.dirname(pkg)), rel)]) if (fs.existsSync(dir)) return { dir };
  return { error: `no pi-ai model data under ${pkg}` };
}

/** Pi's chat models of one provider: Map<id, { contextWindow, tiers }> from <dir>/<provider>.json ({"<api>":{"chat:<id>":{...}}}); other prefixes are skipped. Empty when the file is absent. */
export function readProviderModels(dir, provider) {
  const out = new Map();
  const file = path.join(dir, `${provider}.json`);
  if (!fs.existsSync(file)) return out;
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const apiBlock of data && typeof data === "object" ? Object.values(data) : []) {
    if (!apiBlock || typeof apiBlock !== "object") continue;
    for (const [key, m] of Object.entries(apiBlock)) {
      if (!key.startsWith("chat:") || !m || typeof m !== "object") continue;
      out.set(key.slice(5), { contextWindow: m.contextWindow, tiers: m.cost && Array.isArray(m.cost.tiers) ? m.cost.tiers : [] });
    }
  }
  return out;
}

/**
 * The context window Pi lists for provider/id from the user's models.json (agentDir/models.json), read the way Pi applies it:
 * a chat `providers.<p>.models` entry with a contextWindow, then `providers.<p>.modelOverrides.<id>.contextWindow` on top (Pi's topmost
 * layer). `window` is null when neither sets one; `error` when the file exists but does not parse (Pi reads it as JSON too).
 *
 * @returns {{ window: number | null, error?: string }}
 */
export function modelsJsonWindow(agentDir, provider, id) {
  const file = path.join(agentDir, "models.json");
  if (!fs.existsSync(file)) return { window: null };
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    return { window: null, error: `${file} is not readable JSON (${err.message})` };
  }
  const block = data?.providers?.[provider];
  if (!block || typeof block !== "object") return { window: null };
  const entry = Array.isArray(block.models) ? block.models.find((m) => m?.id === id && (m.type === undefined || m.type === "chat")) : undefined;
  let window = null;
  if (typeof entry?.contextWindow === "number" && entry.contextWindow > 0) window = entry.contextWindow;
  const override = block.modelOverrides?.[id]?.contextWindow;
  if (typeof override === "number" && override > 0) window = override;
  return { window };
}

/**
 * The window Pi lists for a registry model: the user's models.json (modelsJsonWindow) over the catalog window in
 * <dataDir>/<provider>.json. Null when neither knows the model. `error` as in modelsJsonWindow.
 *
 * @returns {{ window: number | null, error?: string }}
 */
export function listedWindowFromFiles(agentDir, dataDir, provider, id) {
  const user = modelsJsonWindow(agentDir, provider, id);
  if (user.window !== null) return user;
  const catalog = dataDir ? readProviderModels(dataDir, provider).get(id)?.contextWindow : undefined;
  return { window: typeof catalog === "number" && catalog > 0 ? catalog : null, ...(user.error ? { error: user.error } : {}) };
}
