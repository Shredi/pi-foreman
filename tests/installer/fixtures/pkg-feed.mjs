// Local package sources for tests that run the real `pi` and npm: a sandbox (temp agent dir, HOME, npm and git config), an npm registry
// on 127.0.0.1 and git repositories. Nothing here reaches the network.
//
// Git address form: Pi takes only https, http, ssh, git and scp-like addresses as git sources; it reads `file://` as a local folder. So a
// feed has an https address on a host that cannot exist (`.invalid`), and the sandbox's git config maps it to a file:// address with
// `url.<base>.insteadOf`. The clone's remote.origin.url keeps the https address, as for a real install.
//
// Code that allows git only https and ssh (GIT_ALLOW_PROTOCOL) refuses that mapping. For it a feed also has an ssh address: `serveSsh` puts an `ssh`
// first on the sandbox's PATH that starts git's own server program in the repository, so git itself speaks its real ssh transport.
//
// The registry answers from the test's own process, so commands that use it must run through the async `run` here, not spawnSync.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const WIN = process.platform === "win32";
export const PI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "node_modules", "@earendil-works", "pi-coding-agent");
const GIT_HOST = "https://git.example.invalid/";
const SSH_HOST = "ssh://git@git.example.invalid/";

/** Runs a command with stdin closed; resolves to { status, stdout, stderr, out }. */
export function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr, out: `${stdout}${stderr}` }));
  });
}

/** The variables a process needs to start at all; everything else (npm_*, GIT_*, PI_*, proxies, tokens) stays out. */
const KEEP = /^(SystemRoot|SystemDrive|windir|ComSpec|PATHEXT|ProgramFiles|ProgramData|TMPDIR|TMP|TEMP|LANG)$/i;

/** A temp agent dir with its own HOME, npm and git configuration. `registry` is the address of `startRegistry`. */
export function createPkgSandbox({ registry }) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-pkg-feed-")));
  const dir = (name) => {
    fs.mkdirSync(path.join(base, name));
    return path.join(base, name);
  };
  const [agentDir, home, cwd, gitRoot] = ["agent", "home", "cwd", "git"].map(dir);
  const npmrc = path.join(base, "npmrc");
  fs.writeFileSync(npmrc, "");
  const gitConfig = path.join(base, "gitconfig");
  fs.writeFileSync(gitConfig, [
    `[url ${JSON.stringify(`${pathToFileURL(gitRoot).href}/`)}]`, `\tinsteadOf = ${GIT_HOST}`,
    "[user]", "\tname = t", "\temail = t@example.invalid", "[commit]", "\tgpgsign = false", "[tag]", "\tgpgsign = false",
    "[core]", "\tautocrlf = false", "[maintenance]", "\tauto = false", "[gc]", "\tauto = 0", "",
  ].join("\n"));
  const realNpm = process.env.FOREMAN_TEST_REAL_NPM;
  if (!realNpm) throw new Error("no real npm: import _hermetic-env.mjs first");
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => KEEP.test(k))),
    // the real npm before the refusing shim of _hermetic-env.mjs
    PATH: [path.dirname(realNpm), path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData"), LOCALAPPDATA: path.join(home, "LocalAppData"),
    PI_CODING_AGENT_DIR: agentDir, PI_SKIP_VERSION_CHECK: "1",
    GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
    npm_config_registry: registry, npm_config_userconfig: npmrc, npm_config_globalconfig: path.join(base, "npmrc-global"),
    npm_config_cache: path.join(base, "npm-cache"), npm_config_update_notifier: "false", npm_config_fetch_retries: "0",
  };
  const settingsFile = path.join(agentDir, "settings.json");
  const readSettings = () => JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  const cli = path.join(PI_ROOT, JSON.parse(fs.readFileSync(path.join(PI_ROOT, "package.json"), "utf8")).bin.pi);
  return {
    base, agentDir, cwd, env, npmrc, gitRoot,
    npmRoot: path.join(agentDir, "npm"),
    /** The real `pi` of node_modules. */
    pi: (args, extra = {}) => run(process.execPath, [cli, ...args], { cwd, env: { ...env, ...extra } }),
    /** The real npm; a .cmd file needs a shell on Windows. */
    npm: (args) => (WIN ? run([realNpm, ...args].map((a) => `"${a}"`).join(" "), [], { cwd, env, shell: true }) : run(realNpm, args, { cwd, env })),
    packages: () => readSettings().packages,
    setPackages: (packages) => fs.writeFileSync(settingsFile, `${JSON.stringify({ ...(fs.existsSync(settingsFile) ? readSettings() : {}), packages }, null, 2)}\n`),
    remove: () => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  };
}

/** One ustar entry: header block plus padded content. */
function tarEntry(name, content) {
  const body = Buffer.from(content);
  const header = Buffer.alloc(512);
  const octal = (value, width) => `${value.toString(8).padStart(width - 1, "0")}\0`;
  header.write(name, 0);
  header.write(octal(0o644, 8), 100);
  header.write(octal(0, 8), 108);
  header.write(octal(0, 8), 116);
  header.write(octal(body.length, 12), 124);
  header.write(octal(0, 12), 136);
  header.write("        0", 148); // blank checksum field, then the type "regular file"
  header.write("ustar\x0000", 257);
  header.write(`${header.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

/** An npm registry on 127.0.0.1: packuments and tarballs of what `publish` was given. `requests` lists the served paths. */
export async function startRegistry() {
  const packages = new Map();
  const tarballs = new Map();
  const requests = [];
  const server = http.createServer((req, res) => {
    const route = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
    requests.push(route);
    const tarball = tarballs.get(route);
    const packument = packages.get(route.slice(1));
    if (tarball) res.writeHead(200, { "content-type": "application/octet-stream" }).end(tarball);
    else if (packument) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(packument));
    else res.writeHead(404, { "content-type": "application/json" }).end('{"error":"not found"}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  return {
    url, requests,
    /** Adds one version. `manifest` is merged into its package.json, `files` are further files; `tag` is the dist tag that moves to it. */
    publish(name, version, { manifest = {}, files = {}, tag = "latest" } = {}) {
      const pkg = { name, version, ...manifest };
      const entries = Object.entries({ "package.json": JSON.stringify(pkg), ...files }).map(([file, text]) => tarEntry(`package/${file}`, text));
      const data = zlib.gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
      const route = `/${name}/-/${name.split("/").pop()}-${version}.tgz`;
      tarballs.set(route, data);
      const dist = {
        tarball: new URL(route.slice(1), url).href,
        shasum: crypto.createHash("sha1").update(data).digest("hex"),
        integrity: `sha512-${crypto.createHash("sha512").update(data).digest("base64")}`,
      };
      const packument = packages.get(name) ?? { name, "dist-tags": {}, versions: {} };
      packument.versions[version] = { ...pkg, dist };
      packument["dist-tags"][tag] = version;
      packages.set(name, packument);
      return dist;
    },
    unpublish: (name, version) => void delete packages.get(name).versions[version],
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}

/**
 * Makes the ssh addresses of this sandbox's git feeds work (macOS, Linux). Git calls `ssh <options> <host> "git-upload-pack '/<repo>'"`.
 * `rules({headsOnly, down})`: a server that gives only what a branch or tag points to; one that does not answer. `calls()`: the lines of all calls.
 */
export function serveSsh(sandbox) {
  const bin = path.join(sandbox.base, "ssh-bin");
  fs.mkdirSync(bin);
  const [log, headsOnly, down] = ["log", "heads-only", "down"].map((f) => path.join(bin, f));
  fs.writeFileSync(log, "");
  // without GIT_PROTOCOL the server speaks version 0, which refuses a commit that no ref names
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh
echo "prompt=$GIT_TERMINAL_PROMPT $*" >> "${log}"
[ -e "${down}" ] && exit 255
[ -e "${headsOnly}" ] && unset GIT_PROTOCOL
for last; do :; done
repo=\${last#*\\'}
exec git upload-pack "${sandbox.gitRoot}\${repo%\\'}"
`, { mode: 0o755 });
  sandbox.env.PATH = `${bin}${path.delimiter}${sandbox.env.PATH}`;
  const mark = (file, on) => (on ? fs.writeFileSync(file, "") : fs.rmSync(file, { force: true }));
  return {
    bin,
    rules: (o) => (mark(headsOnly, o.headsOnly), mark(down, o.down)),
    calls: () => fs.readFileSync(log, "utf8").trim().split("\n"),
  };
}

/** A git repository behind an https address, and an ssh address after `serveSsh` (see the top of this file), on branch `main`. */
export function createGitFeed(sandbox, repo) {
  const dir = path.join(sandbox.gitRoot, repo);
  fs.mkdirSync(dir, { recursive: true });
  const at = (cwd, ...args) => {
    const r = spawnSync("git", args, { cwd, env: sandbox.env, encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const git = (...args) => at(dir, ...args);
  git("init", "-q", "-b", "main");
  return {
    url: `${GIT_HOST}${repo}`,
    sshUrl: `${SSH_HOST}${repo}`,
    /** git in this repository, and in another folder with the same configuration. */
    git, at,
    /** Commits a package.json with this version, and `files`, on the current branch, so its head moves; returns the commit. */
    commit(version, manifest = {}, files = {}) {
      for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), text, { mode: 0o755 });
      }
      fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name: path.basename(repo), version, ...manifest })}\n`);
      git("add", ".");
      git("commit", "-q", "--allow-empty", "-m", version);
      return git("rev-parse", "HEAD");
    },
    tag: (name) => git("tag", name),
  };
}
