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
  /** The sandbox copy of the package (its `config/` defaults and schema): `ctx.root`. */
  pkg: string;
  ctx: ConfigCtx;
  env: Record<string, string>;
  write(p: string, text: string): string;
  load(o?: Partial<LoadOptions>): ConfigResult;
}

export function sandbox(prefix = "cfgtwin-", env: Record<string, string> = {}): Sandbox {
  const tmp = fs.realpathSync.native(mkTestTmp(prefix));
  after(() => rmTestTmp(tmp));
  const agent = path.join(tmp, "agent");
  const project = path.join(tmp, "proj");
  fs.mkdirSync(agent, { recursive: true });
  fs.mkdirSync(path.join(project, ".pi"), { recursive: true });
  // The file root is the temp dir's drive and the package may lie on another one (Windows CI: C: and D:): the L1 files are read from a copy inside the sandbox.
  const pkg = path.join(tmp, "pkg");
  fs.mkdirSync(path.join(pkg, "config"), { recursive: true });
  for (const f of ["foreman.defaults.json", "foreman.schema.json"]) fs.copyFileSync(path.join(PACKAGE_ROOT, "config", f), path.join(pkg, "config", f));
  const e: Record<string, string> = { PI_CODING_AGENT_DIR: agent, ...env };
  const ctx: ConfigCtx = {
    fs: createFileRoot(path.parse(tmp).root, { cwd: tmp }),
    env: e,
    cwd: tmp,
    platform: process.platform,
    root: pkg,
  };
  return {
    tmp, agent, project, pkg, ctx, env: e,
    write: (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; },
    load: (o = {}) => loadConfig(ctx, { agentDir: null, projectDir: project, trustedProject: false, sessionJson: null, l3Paths: [], userFile: null, ...o }),
  };
}

export type { D, V };

import * as nodePath from "node:path";
import { pyJsonParse } from "../pyjson.ts";

/** Plain JS data -> port value (Map dict, bigint int): what the port gets from a JSON file. */
export const mk = (o: unknown): V => pyJsonParse(JSON.stringify(o));
/** Nested `.get` chain on a port value (every step a dict). */
export function at(v: V | undefined, ...keys: string[]): V {
  let cur = v;
  for (const k of keys) cur = (cur as D).get(k);
  return cur as V;
}

export interface Fx extends Sandbox {
  l2(data: unknown): void;
  proj(data: unknown): void;
  /** `self.load(**kw)` -> result with `config` as a port value; `p(res.config)` is plain. */
  cfg(kw?: Partial<LoadOptions>): D;
}

/** The `ConfigTest` fixture of tests/test_foreman_config.py: `l2`, `proj`, `load`. */
export function fx(prefix?: string): Fx {
  const sb = sandbox(prefix);
  return {
    ...sb,
    l2: (data) => void sb.write(nodePath.join(sb.agent, "foreman.json"), J(data)),
    proj: (data) => void sb.write(nodePath.join(sb.project, ".pi", "foreman.json"), J(data)),
    cfg: (kw = {}) => sb.load(kw).config,
  };
}
