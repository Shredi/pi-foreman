// A temp agent dir with user packages and a stand-in for git and npm, for the tests of the package update check. Starts no process.
import type { TestContext } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GITHUB_API } from "../forksource.ts";
import { readUpdateState, updatesStateFile, type UpdateState } from "../pkgupdates.ts";
import { runCheck, type CheckInput, type PackageEntry } from "../pkgcheck.ts";
import { github, type Fake } from "./_forkrig.ts";
import type { SpawnOptions, SpawnResult } from "../spawn.ts";

export const DAY = 24 * 60 * 60 * 1000;
export const T0 = Date.UTC(2026, 0, 31, 12);
export const sha = (c: string): string => c.repeat(40);

export interface Call {
  command: string;
  args: string[];
  options: SpawnOptions;
}
type Answer = string | { code: number } | { timedOut: true } | undefined;

export function pkgRig(t: TestContext) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-pkgcheck-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const agentDir = path.join(base, "agent");
  const pkgRoot = path.join(base, "pkg");
  fs.mkdirSync(agentDir);
  fs.mkdirSync(pkgRoot);
  fs.writeFileSync(path.join(pkgRoot, "packages.lock.json"), JSON.stringify({ packages: [{ name: "bundled-one" }] }));
  const entries: PackageEntry[] = [];
  const calls: Call[] = [];
  const clones = new Map<string, Record<string, string>>();
  const rig = {
    base, agentDir, pkgRoot, entries, calls, now: T0,
    npmCommand: ["npm"],
    /** Answers of the feeds by "<npm spec> <field>" or "<url> <refs…>"; a missing one is a failed call. */
    feeds: new Map<string, Answer>(),
    /** The GitHub of a fork; without one every call fails. `asked` holds the addresses. */
    github: undefined as Fake | undefined,
    asked: [] as string[],
    fetch: (async (url) => {
      if (typeof url !== "string" || !url.startsWith(GITHUB_API)) throw new Error("not a GitHub call");
      rig.asked.push(url);
      if (!rig.github) throw new TypeError("fetch failed");
      const { status, remaining, body } = await github(rig.github).get(url.slice(GITHUB_API.length), 0);
      return new Response(body, { status, headers: remaining === null ? {} : { "x-ratelimit-remaining": remaining } });
    }) as typeof fetch,
    writeSettings: () => fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: entries.map((e) => e.source) })),
    /** Installs a package: its folder with a manifest, and its entry. `clone` makes it a git clone: origin, branch ("" = detached), head, further config. */
    install(source: string, manifest: Record<string, unknown> | null, clone?: { origin: string; branch?: string; head?: string; config?: Record<string, string> }) {
      const dir = path.join(base, "installed", String(entries.length));
      fs.mkdirSync(dir, { recursive: true });
      if (manifest) fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest));
      if (clone) {
        const branch = clone.branch ?? "main";
        clones.set(dir, { "config --get remote.origin.url": clone.origin, "symbolic-ref -q HEAD": branch && `refs/heads/${branch}`, "symbolic-ref -q refs/remotes/origin/HEAD": "refs/remotes/origin/trunk", "rev-parse HEAD": clone.head ?? sha("a"), ...clone.config });
      }
      entries.push({ source, installedPath: dir });
      rig.writeSettings();
      return dir;
    },
    setVersion: (dir: string, name: string, version: string) => fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version })),
    setHead: (dir: string, head: string) => (clones.get(dir)!["rev-parse HEAD"] = head),
    headOf: async (dir: string) => clones.get(dir)?.["rev-parse HEAD"] ?? null,
    spawner: async (command: string, args: string[], options: SpawnOptions): Promise<SpawnResult> => {
      calls.push({ command, args, options });
      const local = args[0] === "-C" ? clones.get(args[1]!)?.[args.slice(2).join(" ")] || { code: 1 } : undefined;
      const answer = local ?? rig.feeds.get(command === "git" ? args.slice(args.indexOf("--") + 1).join(" ") : args.slice(args.indexOf("view") + 1, args.indexOf("--json")).join(" ")) ?? { code: 1 };
      const result = { code: 0, stdout: "", stderr: "secret error text", timedOut: false };
      return typeof answer === "string" ? { ...result, stdout: local ? `${answer}\n` : answer } : "code" in answer ? { ...result, code: answer.code } : { ...result, code: null, timedOut: true };
    },
    /** The calls that would reach a server. */
    network: () => calls.filter((c) => c.args.includes("ls-remote") || c.args.includes("view")),
    input: (names: string[], more: Partial<CheckInput> = {}): CheckInput => ({
      agentDir, pkgRoot, piRoot: path.join(base, "pi"), names, env: { PATH: "/bin" }, spawner: rig.spawner, fetch: rig.fetch, now: () => rig.now, platform: "linux",
      packages: async () => ({ entries, npmCommand: rig.npmCommand }), ...more,
    }),
    async check(names: string[], more: Partial<CheckInput> = {}): Promise<UpdateState> {
      const outcome = await runCheck(rig.input(names, more), false);
      if (outcome !== "checked") throw new Error(outcome);
      return readUpdateState(agentDir)!;
    },
    stateText: () => fs.readFileSync(updatesStateFile(agentDir), "utf8"),
  };
  return rig;
}

/** `git ls-remote` output. */
export const refs = (list: Record<string, string>): string => Object.entries(list).map(([ref, commit]) => `${commit}\t${ref}\n`).join("");

/** A project folder with a planted `program`, made the current folder and searched first, as Windows does. Returns whether the planted one ran. POSIX only. */
export function plantProgram(t: TestContext, base: string, program: string): () => boolean {
  const project = path.join(base, "project");
  const mark = path.join(base, "planted-ran");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, program), `#!/bin/sh\n: > '${mark}'\nexit 1\n`, { mode: 0o755 });
  const [cwd, before] = [process.cwd(), process.env.PATH];
  t.after(() => {
    process.chdir(cwd);
    process.env.PATH = before;
  });
  process.chdir(project);
  process.env.PATH = `.${path.delimiter}${before}`;
  return () => fs.existsSync(mark);
}
