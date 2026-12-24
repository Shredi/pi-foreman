// TEMPORARY: removed again once its output is committed as a fixture. Proves on the CI machines that the package update check starts the machine's own
// npm and git: one real check per kind, read-only, over the network. Each prints one line `PF-OS-PROBE {json}` without names or paths of the machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { isOffer, parseSemver } from "../pkgversion.ts";
import { defaultSpawner, type SpawnResult } from "../spawn.ts";
import { pkgRig, type Call } from "./_pkgrig.ts";

const skip = process.env.GITHUB_ACTIONS ? false : "network probe, runs on CI only";
const GIT_URL = "https://github.com/Shredi/pi-foreman";

/** The test's environment without the folder of the preload's failing `npm` stand-in (POSIX only). */
function realEnv(): Record<string, string | undefined> {
  const log = process.env.FOREMAN_FAKE_NPM_LOG;
  if (!log) return process.env;
  return { ...process.env, PATH: (process.env.PATH ?? "").split(path.delimiter).filter((d) => d !== path.dirname(log)).join(path.delimiter) };
}

/** Absolute paths, the host and the user name replaced; then what the TAP reporter would escape as %XX, so that decodeURIComponent gives the text back. */
function printable(text: string): string {
  let out = text.replace(/(?<![\w:/\\.])(?:[A-Za-z]:)?[\\/][^\s"']+/g, "<path>");
  for (const [name, mark] of [[os.hostname(), "<host>"], [os.userInfo().username, "<user>"]] as const) if (name) out = out.replaceAll(name, mark);
  return out.slice(0, 4000).replace(/[%"\\#\p{Cc}]/gu, (c) => encodeURIComponent(c));
}

const probes = [
  { kind: "npm", source: "npm:is-number@6.0.0", name: "is-number", installed: "6.0.0", word: "versions", call: "npm view is-number versions --json" },
  { kind: "git", source: `${GIT_URL}@v0.1.0`, name: "pi-foreman", installed: "0.1.0", word: "--tags", call: `git ls-remote --tags --refs -- ${GIT_URL}` },
];

for (const p of probes) {
  test(`OS probe: the update check reads real ${p.kind} output`, { skip }, async (t) => {
    const rig = pkgRig(t);
    const dir = rig.install(p.source, { name: p.name, version: p.installed });
    if (p.kind === "git") {
      execFileSync("git", ["init", "-q", dir]);
      execFileSync("git", ["-C", dir, "remote", "add", "origin", GIT_URL]);
    }
    const seen: { call: Call; result: SpawnResult }[] = [];
    const state = await rig.check([p.name], {
      env: realEnv(),
      platform: process.platform,
      spawner: async (command, args, options) => {
        const result = await defaultSpawner(command, args, options);
        seen.push({ call: { command, args, options }, result });
        return result;
      },
    });
    // on Windows the npm arguments are one cmd.exe line
    const hit = seen.find((s) => s.call.args.join(" ").includes(p.word));
    const r = hit?.result;
    const stdout = r?.stdout ?? "";
    const row = state.packages[0];
    const crlf = stdout.split("\r\n").length - 1;
    console.log(`PF-OS-PROBE ${JSON.stringify({
      platform: process.platform, node: process.versions.node, kind: p.kind, call: p.call,
      started: hit ? path.basename(hit.call.command).toLowerCase() : null, exit: r?.code ?? null, timedOut: r?.timedOut ?? null, error: (r?.error as NodeJS.ErrnoException | undefined)?.code ?? null,
      crlf, lf: stdout.split("\n").length - 1 - crlf, length: stdout.length, stdout: printable(stdout), ...(r?.stderr ? { stderr: printable(r.stderr) } : {}),
      row: row ? { pin: row.pin, installed: row.installed, latest: row.latest, tag: row.tag } : null, skipped: state.skipped.map((s) => s.reason),
    })}`);
    assert.equal(r?.code, 0);
    const versions = p.kind === "npm" ? (JSON.parse(stdout) as string[]) : stdout.trimEnd().split(/\r?\n/).map((l) => /^[0-9a-f]{40}\trefs\/tags\/v(\S+)$/.exec(l)?.[1]);
    assert.ok(versions.length > 1 && versions.every((v) => parseSemver(v)), "every entry is a version");
    assert.ok(row && isOffer(row.latest, p.installed), "the check offers a newer version");
    assert.equal(row.tag, p.kind === "git" ? `v${row.latest}` : "");
  });
}
