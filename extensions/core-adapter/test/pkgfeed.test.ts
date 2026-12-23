// Which addresses, names and source strings the package update check accepts (pkgfeed.ts), and the environment of its git and npm calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultSpawner } from "../spawn.ts";
import { gitRefOf, isFeedUrl, isGitSource, isPackageName, isPlainSource, isRefName, npmSpecOf, quietEnv } from "../pkgfeed.ts";

test("feed addresses: https, ssh and git@ only, never with a credential", () => {
  for (const ok of ["https://github.com/a/b", "https://host.example:8443/a/b.git", "ssh://git@host.example/a/b.git", "ssh://git@host.example:22/a/b", "ssh://host.example/a/b", "git@github.com:a/b.git"]) assert.equal(isFeedUrl(ok), true, ok);
  for (const bad of [
    "http://host.example/a/b", "git://host.example/a/b", "file:///tmp/x", "ext::sh -c id", "ext::sh", "/tmp/x", "../x", "C:\\x", "", null,
    "https://user:pw@host.example/a/b", "https://token@host.example/a/b", "https://@host.example/a/b", "ssh://git:pw@host.example/a/b", "ssh://-oProxyCommand=x/a", "ssh://-x@host.example/a",
    "git@host.example::x", "git@-host:a/b", "https://host.example/a b", "https://host.example/a\nb", "https://user:pw@", "HTTPS://user:pw@host.example/a", "user:pw@host.example:a/b",
    "https://user:pw\\@host.example/a",
  ]) assert.equal(isFeedUrl(bad), false, String(bad));
});

test("source strings: npm specs and git sources; a credential in any form is refused", () => {
  for (const ok of ["npm:pi-tools", "npm:@scope/pi-tools@1.2.3", "npm:pi-tools@>=1.0 <2", "npm:pi-tools@next", "git:github.com/a/b", "git:github.com/a/b@v1.0.0", "git:git@github.com:a/b@main", "https://github.com/a/b@v1", "ssh://git@host.example/a/b"]) assert.equal(isPlainSource(ok), true, ok);
  for (const bad of ["npm:x@https://user:pw@host.example/x.tgz", "npm:x@npm:y@1", "npm:-x", "git:https://user:pw@host.example/a/b", "https://user:pw@host.example/a/b@v1", "git:user:pw@host.example/a/b", "http://host.example/a/b", "file:///x"]) assert.equal(isPlainSource(bad), false, bad);
  assert.deepEqual(npmSpecOf("npm:@scope/x@^1.2"), { name: "@scope/x", spec: "^1.2" });
  assert.deepEqual(npmSpecOf("npm:x"), { name: "x", spec: "" });
});

test("a git source is told from a path, and its ref is split off as Pi does", () => {
  for (const git of ["git:github.com/a/b", "https://github.com/a/b", "http://host.example/a/b", "ssh://git@host.example/a/b", "git://host.example/a/b"]) assert.equal(isGitSource(git), true, git);
  for (const path of ["./x", "/x/y", "C:\\x", "~/x", "x"]) assert.equal(isGitSource(path), false, path);
  for (const [source, ref] of [
    ["git:github.com/a/b", null], ["git:github.com/a/b@v1.0.0", "v1.0.0"], ["https://github.com/a/b.git@feature/x", "feature/x"], ["ssh://git@host.example/a/b", null],
    ["ssh://git@host.example:22/a/b@main", "main"], ["git:git@github.com:a/b", null], ["git:git@github.com:a/b@v1", "v1"], ["https://github.com/a/b#main", "main"],
  ] as const) assert.equal(gitRefOf(source), ref, source);
});

test("names and refs that could read as an option or carry control characters are refused", () => {
  for (const bad of ["-x", "a b", "a/b", "@a", "", "a\u001b[31m", "x".repeat(215)]) assert.equal(isPackageName(bad), false, bad);
  for (const ok of ["pi-foreman", "@scope/x.y"]) assert.equal(isPackageName(ok), true, ok);
  for (const bad of ["-main", "a b", "a*", "a\u202eb", ""]) assert.equal(isRefName(bad), false, bad);
  assert.equal(isRefName("feature/x-1"), true);
});

test("the call environment switches every prompt off, whatever the spelling in the caller's environment", () => {
  const env = quietEnv({ PATH: "/bin", GIT_ASKPASS: "/x/askpass", git_terminal_prompt: "1", NPM_CONFIG_YES: "true", GIT_ALLOW_PROTOCOL: "ext", UNSET: undefined });
  assert.deepEqual(env, {
    PATH: "/bin", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_ASKPASS: "", SSH_ASKPASS: "", SSH_ASKPASS_REQUIRE: "never",
    GIT_ALLOW_PROTOCOL: "https:ssh", GIT_SSH_COMMAND: "ssh -o BatchMode=yes", npm_config_yes: "false",
  });
});

test("git asks no askpass program for a password in the call environment", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-askpass-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const asked = path.join(dir, "asked");
  const askpass = path.join(dir, "askpass.sh");
  fs.writeFileSync(askpass, `#!/bin/sh\necho x >> "${asked}"\necho secret\n`, { mode: 0o755 });
  // the user's own helper is set as git's config and as the environment variables, and no credential is stored
  const own = { ...process.env, GIT_ASKPASS: askpass, SSH_ASKPASS: askpass, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.askPass", GIT_CONFIG_VALUE_0: askpass, GIT_CONFIG_KEY_1: "credential.helper", GIT_CONFIG_VALUE_1: "" };
  const fill = (env: NodeJS.ProcessEnv) => defaultSpawner("git", ["credential", "fill"], { cwd: dir, env: env as Record<string, string>, input: "protocol=https\nhost=git.example.invalid\n\n", timeoutMs: 20_000 });
  assert.equal((await fill(own)).code, 0);
  assert.ok(fs.existsSync(asked), "without the call environment it is asked");
  fs.rmSync(asked);
  const quiet = await fill(quietEnv(own));
  assert.deepEqual([quiet.code !== 0, quiet.timedOut, fs.existsSync(asked)], [true, false, false]);
});
