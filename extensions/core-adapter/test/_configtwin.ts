// Shared fixture of the foreman_config twin tests (step 08): a sandbox (agent dir, project dir) on a real file root, a ConfigCtx over the package's own config
// files, `load` (= `fc.load_config`) and `plain` (port value -> plain JS value for deepEqual). A twin carries the Python test id in its name.
import * as fs from "node:fs";
import * as path from "node:path";
import { after } from "node:test";
import { createFileRoot } from "../paritykit.ts";
import { PACKAGE_ROOT } from "../foreman-config-cli.ts";
import { loadConfig, type ConfigResult, type LoadOptions } from "../configload.ts";
import type { ConfigCtx, D, V } from "../configcore.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

export const J = (o: unknown): string => JSON.stringify(o);

/** Port value (Map dict, bigint int) as plain JS: Map -> object, bigint -> number. */
export function plain(v: V | undefined): unknown {
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, x]) => [k, plain(x)]));
  if (Array.isArray(v)) return v.map(plain);
  if (typeof v === "bigint") return Number(v);
  return v;
}

export interface Sandbox {
  tmp: string;
  agent: string;
  project: string;
  ctx: ConfigCtx;
  env: Record<string, string>;
  write(p: string, text: string): string;
  load(o?: Partial<LoadOptions>): ConfigResult;
}

export function sandbox(prefix = "cfgtwin-", env: Record<string, string> = {}): Sandbox {
  const tmp = fs.realpathSync(mkTestTmp(prefix));
  after(() => rmTestTmp(tmp));
  const agent = path.join(tmp, "agent");
  const project = path.join(tmp, "proj");
  fs.mkdirSync(agent, { recursive: true });
  fs.mkdirSync(path.join(project, ".pi"), { recursive: true });
  const e: Record<string, string> = { PI_CODING_AGENT_DIR: agent, ...env };
  const ctx: ConfigCtx = {
    fs: createFileRoot(path.parse(tmp).root, { cwd: tmp }),
    env: e,
    cwd: tmp,
    platform: process.platform,
    root: fs.realpathSync(PACKAGE_ROOT),
  };
  return {
    tmp, agent, project, ctx, env: e,
    write: (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; },
    load: (o = {}) => loadConfig(ctx, { agentDir: null, projectDir: project, trustedProject: false, sessionJson: null, l3Paths: [], userFile: null, ...o }),
  };
}

export type { D, V };
