import fs from "node:fs";
import path from "node:path";
import { after, before } from "node:test";
import { GIT_HOUSEKEEPING_OFF } from "./_git-housekeeping.mjs";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

/** Isolate both direct starts and Git questions that fall through to real Git. */
export function isolateGitEnv(root: string): () => void {
  const config = path.join(root, "git-config");
  fs.writeFileSync(config, GIT_HOUSEKEEPING_OFF.map(([key, value]) => {
    const [section, name] = key.split(".");
    return `[${section}]\n\t${name} = ${value}\n`;
  }).join(""));
  const gitKeys = () => Object.keys(process.env).filter((key) => key.toUpperCase().startsWith("GIT_"));
  const saved = gitKeys().map((key) => [key, process.env[key]] as const);
  for (const [key] of saved) delete process.env[key];
  process.env.GIT_CEILING_DIRECTORIES = root;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_GLOBAL = config;
  return () => {
    for (const key of gitKeys()) delete process.env[key];
    for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
  };
}

/** Keep Git isolated for the entire test file, including teardown. */
export function isolateGitEnvForFile(): string {
  const root = fs.realpathSync.native(mkTestTmp("pf-gitask-env-"));
  let restore: (() => void) | undefined;
  before(() => { restore = isolateGitEnv(root); });
  after(() => {
    restore?.();
    rmTestTmp(root);
  });
  return root;
}
