#!/usr/bin/env node
// pi-foreman installer (design section 11). Plain Node >= 22.19 ESM; the dependency is @inquirer/prompts (picker), loaded lazily; --preview needs @earendil-works/pi-tui, a Pi-provided peer that a checkout installs as a devDependency.
//   node setup.mjs [--dry-run] [--project] [--overlay npm:<pkg>@<ver>] [--no-intercom] [--develop] [--remove] [--agent-dir <dir>]
//                  [--profile <name>] [--enable <id>[,<id>]] [--disable <id>[,<id>]] [--addon <id>] [--github-hosts <host>[,<host>]] [--pick] [--mods [--dry-run]]
// pi-foreman itself is installed with `pi install git:github.com/Shredi/pi-foreman` (it bundles pi-subagents
// and pi-intercom as dependencies); this script writes the config around it.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";
import {
  MODS, appHome, assignment, diffMods, equivalentCommand, installedAddons, loadAddons, loadFeatures, loadProfiles, planChanges, refreshMods, resolveSetupPython, splitBlockedMods, toggleable,
} from "./extensions/core-adapter/profiles.mjs";
import { applyRealHomeGuard, realHomeDir, realHomeGuard, writeTargets } from "./setup/real-home.mjs";
import { isolationDir, loginSigns } from "./extensions/core-adapter/bridgelogin.mjs";
import { migrateGateConfig, migrationDir } from "./scripts/foreman_migrate_gate.mjs";
import { loadSteps, readSeen, stepLines, unseenSteps, writeSeen } from "./scripts/foreman_release_steps.mjs";
import { harnessId, olderSessions, olderSessionsLines } from "./extensions/core-adapter/harnessid.mjs";

// The script needs `config/` and `extensions/core-adapter/profiles.mjs`, `bridgelogin.mjs` and `harnessid.mjs` beside it (imported statically above); `@inquirer/prompts` is loaded only when the picker opens.
// The compaction helpers are loaded softly: without them the install still runs, minus the compaction step.
const pointModule = await import("./extensions/core-adapter/compaction-point.mjs").catch(() => null);
const dataModule = await import("./extensions/core-adapter/pi-model-data.mjs").catch(() => null);
const modelRefModule = await import("./extensions/core-adapter/model-ref.mjs").catch(() => null);
const PI_DEFAULT_RESERVE = pointModule?.PI_DEFAULT_RESERVE ?? 16384;
const PI_DEFAULT_KEEP_RECENT = pointModule?.PI_DEFAULT_KEEP_RECENT ?? 20000;

const ROOT = fs.realpathSync(path.dirname(fileURLToPath(import.meta.url)));
const WIN = process.platform === "win32";
const MANAGED_KEYS = ["agentOverridesByProvider", "agentOverrides", "forceTopLevelAsync"]; // same keys as /foreman doctor
const BUILTIN_TOOL_SEARCH_OFF = "-builtin:tool-search";
/** Settings with Pi's built-in `tool-search` extension switched off (pi-foreman registers its own `tool_search`; Pi warns when it has to drop the built-in itself), or null when the settings already carry an entry for it. */
export function withBuiltinToolSearchOff(settings) {
  if (settings.extensions !== undefined && !Array.isArray(settings.extensions)) return null;
  const list = settings.extensions ?? [];
  if (list.some((e) => typeof e === "string" && e.replace(/^[+\-!]/, "") === "builtin:tool-search")) return null;
  return { ...settings, extensions: [...list, BUILTIN_TOOL_SEARCH_OFF] };
}
const OVERLAY_RE = /^npm:(@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*@\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const FOREMAN_INSTALL = "pi install git:github.com/Shredi/pi-foreman";
const FOREMAN_SOURCE = "git:github.com/Shredi/pi-foreman";
const USAGE = [
  "Usage: node setup.mjs [--dry-run] [--project] [--overlay npm:<pkg>@<ver>] [--no-intercom] [--develop] [--remove] [--agent-dir <dir>]",
  "                       [--profile <name>] [--enable <id>[,<id>]] [--disable <id>[,<id>]] [--addon <id>] [--github-hosts <host>[,<host>]] [--pick]",
  "                       [--intercom-hc [--machine-name <name>] [--remote-argv-word <word>]... [--peer <name>]] [--preview [screen]] [--mods [--dry-run]]",
  `  Install pi-foreman first: ${FOREMAN_INSTALL}  (unpinned follows main; append @<tag> to pin; use -l for project scope and run setup with --project).`,
  "  --no-intercom  filter pi-intercom out of the pi-foreman package entry and do not write its config",
  "                 (adds the filter only; delete the \"!node_modules/pi-intercom/**\" lines from settings.json to undo)",
  "  --develop      run from a checkout: write <checkout>/.pi/settings.json so the checkout replaces the installed",
  "                 package in that directory (project packages load only after Pi's trust prompt, or `pi -a`)",
  "  --intercom-hc  (remote, experimental) write crossMachine.transport \"hc\" (and, with --machine-name, crossMachine.machineName) into the pi-intercom config, so `name@machine` sends go over hc instead of SSH; off by default, intercom.allowRemote stays as is",
  "  --machine-name the name this machine goes by for pi-intercom (crossMachine.machineName); needs --intercom-hc",
  "  --remote-argv-word  one word of crossMachine.remoteArgv, the command that starts the relay on the other machine (repeat per word, replaces a set value); needs --intercom-hc.",
  "  --peer         with --remote-argv-word: write the words as crossMachine.machines.<name>.remoteArgv, the relay command for that one machine, instead of the single remoteArgv (<name> is the machine's name in hc)",
  "                 Without --remote-argv-word --intercom-hc fills an absent remoteArgv with this machine's own relay command (right for peers with the same OS and install paths)",
  "  --remove       drop the managed settings keys and config; then run `pi remove <pi-foreman source>` yourself",
  "  --profile      apply a feature profile (orchestration, standard, full) to the user foreman.json and record it",
  "  --enable/--disable  switch toggleable features on or off after the profile (comma lists, repeatable; `foreman features list` shows the ids)",
  "  --addon        install exactly these Pi add-ons from config/addons.json (repeatable); without it the default add-ons are installed (polish, quiver, memory)",
  "  --no-addons    install no add-on; --skip-addon <id> leaves one out (repeatable); --no-env does not write an add-on's environment variables to your shell profile or Windows user environment. background-tasks ships with pi-foreman: --addon and --skip-addon accept it and do nothing",
  "  --no-resume-hook  write no resume block to your shell startup file (the block that restarts a crashed Pi session in its pane) and remove an existing one; --no-env writes none either",
  "                 (`foreman setup --remove` removes it too; docs/install.md shows the block for adding it by hand)",
  "  --github-hosts the GitHub hosts the PR tracker covers (tools.prGithubHosts, 1-20 host names, comma list); the picker asks for them, a fresh install without the flag writes github.com",
  "  --pick         open the terminal picker again (needs a terminal; PI_FOREMAN_PICKER=off disables it, =force is a test aid)",
  "  --preview      draw a setup screen (home, plan, updates, config, models, workfolders, apply) from sample data; changes nothing and cannot be combined with other flags",
  "  --mods         refresh the installed herdr-app mods (pi-foreman, pi-foreman-plan) from this package: the changed files only, nothing else runs; a mod that is not installed is left alone",
  "  --dry-run      show what would change, write nothing",
].join("\n");
const NO_INTERCOM_GLOB = "!node_modules/pi-intercom/**";
const BUNDLED_RE = /^npm:(pi-subagents|pi-intercom|pi-background-tasks|@juicesharp\/rpiv-ask-user-question)(@.*)?$/;
/** The add-on id that ships with pi-foreman since the bundling: `--addon` and `--skip-addon` still accept it and do nothing. */
const SHIPPED_ADDON = "background-tasks";
const SHIPPED_ADDON_NOTE = `${SHIPPED_ADDON} ships with pi-foreman; nothing to install or skip`;
const REMOTE_FOREMAN_RE = /^(npm:pi-foreman(@[^/]+)?|(github\.com\/[^/\s]+\/pi-foreman(\.git)?(@[^/]+)?\/?)|git:[^/\s]+\/([^/\s]+\/)*pi-foreman(\.git)?(@[^/]+)?\/?|https?:\/\/[^/\s]+\/([^/\s]+\/)*pi-foreman(\.git)?(@[^/]+)?\/?|git:https?:\/\/[^/\s]+\/([^/\s]+\/)*pi-foreman(\.git)?(@[^/]+)?\/?)$/;
const NO_PROFILE_HINT = `features: no profile chosen yet; pass --profile <name> [--enable/--disable <id>] (/foreman setup --profile <name> in Pi), or run node "${path.join(ROOT, "setup.mjs")}" --pick in a terminal`;
export function bridgeLoginPresent(agentDir, { env = process.env, platform = process.platform, keychain } = {}) {
  return !loginSigns(isolationDir(agentDir), { env, platform, keychain }).next().done;
}

// Windows only: Pi runs its bash tool through Git Bash and reads the `shellPath` setting before it searches. findGitBash is pure over injected
// env, platform and exists (no child process); ensureShellPath writes `shellPath` into the user settings when it is unset.
const envGet = (env, name) => {
  if (typeof env[name] === "string" && env[name]) return env[name];
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key !== undefined && typeof env[key] === "string" ? env[key] : "";
};

/** The Git Bash executable, or null (also off Windows). Order: %ProgramFiles%, %ProgramFiles(x86)%, then PATH without the WSL launcher in the Windows directory. */
export function findGitBash({ env = process.env, platform = process.platform, exists = fs.existsSync, pathApi = path.win32 } = {}) {
  if (platform !== "win32") return null;
  for (const name of ["ProgramFiles", "ProgramFiles(x86)"]) {
    const root = envGet(env, name);
    if (!root) continue;
    const candidate = pathApi.join(root, "Git", "bin", "bash.exe");
    if (exists(candidate)) return candidate;
  }
  const norm = (p) => p.toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
  const winDir = norm(envGet(env, "SystemRoot") || envGet(env, "windir") || "C:\\Windows");
  for (const raw of envGet(env, "PATH").split(pathApi.delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    const n = norm(dir);
    if (n === winDir || n.startsWith(`${winDir}/`)) continue; // System32\bash.exe is the WSL launcher
    const candidate = pathApi.join(dir, "bash.exe");
    if (exists(candidate)) return candidate;
  }
  return null;
}

/** The PowerShell 7 executable (`pwsh.exe` on PATH, else `%ProgramFiles%\PowerShell\7`), or null. Pure over env and exists. */
export function findPwsh({ env = process.env, exists = fs.existsSync, pathApi = path.win32 } = {}) {
  for (const raw of envGet(env, "PATH").split(pathApi.delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1");
    if (dir && exists(pathApi.join(dir, "pwsh.exe"))) return pathApi.join(dir, "pwsh.exe");
  }
  const root = envGet(env, "ProgramFiles");
  const candidate = root ? pathApi.join(root, "PowerShell", "7", "pwsh.exe") : "";
  return candidate && exists(candidate) ? candidate : null;
}

// `[Documents folder, effective execution policy]` as one PowerShell edition reports them, or null.
export function queryPowerShell(exe) {
  const env = exe === "powershell" ? Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath")) : undefined;
  const r = spawnSync(exe, ["-NoProfile", "-NonInteractive", "-Command", "[Environment]::GetFolderPath('MyDocuments'); Get-ExecutionPolicy"], { env, encoding: "utf8", timeout: 15_000, windowsHide: true });
  if (r.status !== 0 || typeof r.stdout !== "string") return null;
  const [documents, policy] = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return documents ? { documents, policy } : null;
}

/**
 * What the resume hook needs on Windows: the PowerShell editions present, the Documents folder, the execution policy per edition and whether Git Bash is there.
 * With `PI_FOREMAN_HOME` set (a user setting too) no PowerShell is started: Documents is `<home>\Documents`, the editions come from the files on disk and no policy is read.
 * `PI_FOREMAN_TEST_PS_EDITIONS` ("pwsh,powershell") and `PI_FOREMAN_TEST_PS_POLICY` ("pwsh=Restricted,powershell=RemoteSigned") are test seams, read only when set.
 * `query` false (a removal) reads no policy and takes both editions, so a block is stripped wherever it is; Documents is resolved the same way as for the write.
 * `PI_FOREMAN_TEST_PS_DOCUMENTS` is a third test seam: it replaces the Documents folder.
 * Git Bash counts as present when `findGitBash` finds it, `~/.bashrc` exists, `<GIT_INSTALL_ROOT>\bin\bash.exe` exists (a scoop install) or `shellPath` (the user setting) names an existing `bash.exe`.
 */
export function windowsResumeContext(home, { env = process.env, query = true, shellPath = "", exists = fs.existsSync, pathApi = process.platform === "win32" ? path.win32 : path } = {}) {
  const installRoot = envGet(env, "GIT_INSTALL_ROOT");
  const gitBash = Boolean(findGitBash({ env })) || exists(path.join(home, ".bashrc"))
    || Boolean(installRoot && exists(pathApi.join(installRoot, "bin", "bash.exe")))
    || (isSetting(shellPath) && path.win32.basename(shellPath).toLowerCase() === "bash.exe" && exists(shellPath));
  const pwsh = findPwsh({ env });
  let editions = [...(pwsh ? ["pwsh"] : []), "powershell"];
  let documents = path.join(home, "Documents");
  const policy = {};
  if (env.PI_FOREMAN_HOME === undefined || env.PI_FOREMAN_HOME === "") {
    let found = false;
    for (const [edition, exe] of [["pwsh", pwsh], ["powershell", "powershell"]]) {
      if (!exe || !editions.includes(edition)) continue;
      const q = queryPowerShell(exe);
      if (!q) continue;
      if (!found) documents = q.documents;
      found = true;
      if (query && q.policy) policy[edition] = q.policy;
    }
  }
  if (env.PI_FOREMAN_TEST_PS_EDITIONS !== undefined) editions = env.PI_FOREMAN_TEST_PS_EDITIONS.split(",").map((s) => s.trim()).filter(Boolean);
  if (env.PI_FOREMAN_TEST_PS_DOCUMENTS) documents = env.PI_FOREMAN_TEST_PS_DOCUMENTS;
  if (!query) editions = ["pwsh", "powershell"];
  if (env.PI_FOREMAN_TEST_PS_POLICY !== undefined) {
    for (const pair of env.PI_FOREMAN_TEST_PS_POLICY.split(",")) {
      const [k, v] = pair.split("=").map((s) => s.trim());
      if (k && v) policy[k] = v;
    }
  }
  return { documents, editions, policy, gitBash };
}

const readJsonObject = (file) => {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return {};
    throw err;
  }
  const v = JSON.parse(text);
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("not a JSON object");
  return v;
};
const isSetting = (v) => typeof v === "string" && v.trim() !== "";

/**
 * Sets `shellPath` in the user settings file to `bash` when neither it nor a project settings file in `projectFiles` sets it.
 * Returns "written" | "kept" | "missing" (nothing found, nothing set) | "unreadable". A set value is never touched; project files are only read.
 */
export function ensureShellPath({ userFile, projectFiles = [], bash, dry = false, log }) {
  let user;
  try {
    user = readJsonObject(userFile);
  } catch (err) {
    log(`  shell: ${userFile} is not readable as JSON (${err.message}); shellPath left alone`);
    return "unreadable";
  }
  if (isSetting(user.shellPath)) {
    log(`  shell: shellPath already set in ${userFile} (${user.shellPath}); kept`);
    return "kept";
  }
  for (const file of projectFiles) {
    let project = {};
    try {
      project = readJsonObject(file);
    } catch {
      // an unreadable project file does not decide anything here
    }
    if (isSetting(project.shellPath)) {
      log(`  shell: shellPath already set in ${file} (${project.shellPath}); kept`);
      return "kept";
    }
  }
  if (!bash) return "missing";
  if (dry) {
    log(`  shell: would write shellPath ${bash} to ${userFile}`);
    return "written";
  }
  fs.mkdirSync(path.dirname(userFile), { recursive: true });
  const tmp = `${userFile}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ ...user, shellPath: bash }, null, 2)}\n`, { flag: "wx" });
    fs.renameSync(tmp, userFile);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  log(`  shell: wrote shellPath ${bash} to ${userFile}`);
  return "written";
}

const BRIDGE_HINT = "pi-claude-bridge: log in once, if you are not logged in yet. Run `CLAUDE_CONFIG_DIR=<agent dir>/pi-foreman/claude-config claude` and enter /login, or run `claude setup-token` and export CLAUDE_CODE_OAUTH_TOKEN (docs/install.md, \"Claude bridge: log in once\").";
const INTERCOM = "pi-intercom";
// pi-subagents runs this after creating a managed worktree (config: <agent dir>/extensions/subagent/config.json). POSIX only:
// pi-subagents spawns the hook without a shell, so a script cannot run on Windows (docs/safety.md, known limits).
const WORKTREE_HOOK_TIMEOUT_MS = 600000;
// pi-subagents delivers a child's attention notice on every channel of control.notifyChannels (default event, async, intercom):
// the event copy and the pi-intercom copy both start a parent turn. Only the event copy is deduped, so setup keeps that one.
const NOTICE_CHANNELS = ["event"];
// pi-subagents' open-tool watchdog (control.activeNoticeAfterMs, default 240000) tells the parent, with a model turn, when one tool call of a child stays open
// that long: a child waiting for a test run inside one script call trips it. Setup raises the limit to 10 minutes when the key is unset (a user value stays).
const ACTIVE_NOTICE_AFTER_MS = 600000;
const noticeChannelsSet = (cfg) => isObj(cfg.control) && JSON.stringify(cfg.control.notifyChannels) === JSON.stringify(NOTICE_CHANNELS);
// Defaults for pi-intercom's config.json when it is absent: wake on every inbound message, the human's input first.
const INTERCOM_CONFIG = { inboundTrigger: "always", busyDelivery: "human-first" };
const intercomHcKeys = (o) => ({ transport: "hc", ...(o.machineName ? { machineName: o.machineName } : {}) });
// The rule pi-intercom applies to crossMachine.remoteArgv (cross-machine-discovery.ts validateRemoteArgv); the value runs on the peer through hc, without a shell.
const REMOTE_ARGV_WORD = /^[A-Za-z0-9._:/\\ -]+$/;
const REMOTE_ARGV_MAX_WORDS = 8;
// The machine-name rule of foreman_session.py MACHINE_RE; crossMachine.machines keys are hc machine names.
const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function validateRemoteArgv(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > REMOTE_ARGV_MAX_WORDS) return `must be 1 to ${REMOTE_ARGV_MAX_WORDS} words`;
  for (const word of value) if (typeof word !== "string" || !REMOTE_ARGV_WORD.test(word)) return "words may contain letters, digits and . _ : / \\ space - only";
  if (value[0].trimStart().startsWith("-")) return "the first word must not start with -";
  if (value[0].trim() === "") return "the first word must not be blank";
  return undefined;
}
// Keys that change the program pi-intercom starts or enable sends over SSH or hc: trusted overrides, warned about.
const INTERCOM_RISKY_KEYS = ["brokerCommand", "brokerArgs", "crossMachine"];
// Providers an extension registers at runtime (no Pi registry file) that serve another provider's model ids: price tiers come from the base.
const BUILTIN_MODEL_DATA_FROM = { "claude-bridge": "anthropic" };

class Fatal extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

const say = (s = "") => console.log(s);

// ---------------------------------------------------------------- helpers

const csv = (v) => v.split(",").map((s) => s.trim()).filter(Boolean);

// tools.prGithubHosts: the same host pattern as the schema (config/foreman.schema.json), 1 to 20 items.
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*(?::[0-9]{1,5})?$/;
const MAX_HOSTS = 20;
const DEFAULT_HOST = "github.com";

/** A host list as { hosts } (lowercased, deduped, order kept) or { error } (a short reason). */
function validateHosts(list) {
  if (!Array.isArray(list)) return { error: "it must be a list of host names" };
  if (list.length === 0) return { error: "the list is empty" };
  if (list.length > MAX_HOSTS) return { error: `the list has more than ${MAX_HOSTS} hosts` };
  const bad = list.find((h) => typeof h !== "string" || h.length > 253 || !HOST_RE.test(h));
  if (bad !== undefined) return { error: `${JSON.stringify(bad)} is not a valid host name` };
  return { hosts: [...new Set(list.map((h) => h.toLowerCase()))] };
}

const sameHosts = (a, b) => !!a && !!b && a.length === b.length && a.every((h, i) => h === b[i]);

/**
 * The tools.prGithubHosts list setup writes to the user file, or null. `merged` is the merged value (undefined when unset in every layer,
 * valid or not), `answer` the --github-hosts list or the host step's answer (or null), `fresh` whether foreman.json is absent.
 * The answer when it differs from the merged value; github.com on a fresh install with the key unset; otherwise nothing, so an overlay's
 * value is never copied and an invalid value is not overridden without an answer.
 */
function hostsToWrite(merged, answer, fresh) {
  if (answer) {
    const a = validateHosts(answer);
    if (!a.hosts) return null;
    return sameHosts(merged === undefined ? null : validateHosts(merged).hosts, a.hosts) ? null : a.hosts;
  }
  return fresh && merged === undefined ? [DEFAULT_HOST] : null;
}

/** `cfg` with tools.prGithubHosts set, or `cfg` itself when there is nothing to write. */
const withGithubHosts = (cfg, hosts) => (hosts ? { ...cfg, tools: { ...(isObj(cfg.tools) ? cfg.tools : {}), prGithubHosts: hosts } } : cfg);

function parseArgs(argv) {
  const o = { dryRun: false, project: false, remove: false, overlay: null, agentDir: null, noIntercom: false, intercomHc: false, machineName: null, remoteArgvWords: [], peer: null, develop: false, profile: null, enable: [], disable: [], addon: [], noAddons: false, skipAddon: [], noEnv: false, noResumeHook: false, githubHosts: null, pick: false, preview: null, mods: false };
  for (let i = 0; i < argv.length; i++) {
    const eq = argv[i].startsWith("--") ? argv[i].indexOf("=") : -1;
    const flag = eq >= 0 ? argv[i].slice(0, eq) : argv[i];
    const inline = eq >= 0 ? argv[i].slice(eq + 1) : null;
    const value = () => {
      const v = inline ?? argv[++i];
      if (!v) throw new Fatal(`${flag} needs a value.\n${USAGE}`, 2);
      return v;
    };
    if (flag === "--dry-run") o.dryRun = true;
    else if (flag === "--project") o.project = true;
    else if (flag === "--remove") o.remove = true;
    else if (flag === "--no-intercom") o.noIntercom = true;
    else if (flag === "--intercom-hc") o.intercomHc = true;
    else if (flag === "--machine-name") {
      o.machineName = value().trim();
      if (!o.machineName || o.machineName.startsWith("--")) throw new Fatal(`${flag} needs a machine name, not an empty value or another flag.\n${USAGE}`, 2);
    }
    else if (flag === "--remote-argv-word") o.remoteArgvWords.push(value());
    else if (flag === "--peer") o.peer = value();
    else if (flag === "--develop") o.develop = true;
    else if (flag === "--overlay") o.overlay = value();
    else if (flag === "--agent-dir") o.agentDir = value();
    else if (flag === "--profile") o.profile = value();
    else if (flag === "--enable") o.enable.push(...csv(value()));
    else if (flag === "--disable") o.disable.push(...csv(value()));
    else if (flag === "--addon") o.addon.push(...csv(value()));
    else if (flag === "--no-addons") o.noAddons = true;
    else if (flag === "--skip-addon") o.skipAddon.push(...csv(value()));
    else if (flag === "--no-env") o.noEnv = true;
    else if (flag === "--no-resume-hook") o.noResumeHook = true;
    else if (flag === "--github-hosts") {
      const r = validateHosts(csv(value()));
      if (!r.hosts) throw new Fatal(`${flag}: ${r.error}.\n${USAGE}`, 2);
      o.githubHosts = r.hosts;
    }
    else if (flag === "--pick") o.pick = true;
    else if (flag === "--mods") o.mods = true;
    else if (flag === "--preview") o.preview = inline ?? (argv[i + 1] !== undefined && !argv[i + 1].startsWith("-") ? argv[++i] : "");
    else if (flag === "--help" || flag === "-h") throw new Fatal(USAGE, 0);
    else throw new Fatal(`Unknown argument: ${argv[i]}\n${USAGE}`, 2);
  }
  if (o.preview !== null) {
    const others = [o.dryRun && "--dry-run", o.project && "--project", o.remove && "--remove", o.overlay !== null && "--overlay", o.agentDir !== null && "--agent-dir", o.noIntercom && "--no-intercom", o.intercomHc && "--intercom-hc", o.machineName !== null && "--machine-name", o.remoteArgvWords.length && "--remote-argv-word", o.peer !== null && "--peer", o.develop && "--develop", o.profile && "--profile", o.enable.length && "--enable", o.disable.length && "--disable", o.addon.length && "--addon", o.noAddons && "--no-addons", o.skipAddon.length && "--skip-addon", o.noEnv && "--no-env", o.githubHosts && "--github-hosts", o.pick && "--pick", o.mods && "--mods"].filter(Boolean);
    if (others.length) throw new Fatal(`--preview cannot be combined with ${others.join(", ")}.`, 2);
    return o;
  }
  if (o.mods) {
    const others = [o.project && "--project", o.remove && "--remove", o.overlay !== null && "--overlay", o.noIntercom && "--no-intercom", o.intercomHc && "--intercom-hc", o.machineName !== null && "--machine-name", o.remoteArgvWords.length && "--remote-argv-word", o.peer !== null && "--peer", o.develop && "--develop", o.profile && "--profile", o.enable.length && "--enable", o.disable.length && "--disable", o.addon.length && "--addon", o.noAddons && "--no-addons", o.skipAddon.length && "--skip-addon", o.noEnv && "--no-env", o.githubHosts && "--github-hosts", o.pick && "--pick"].filter(Boolean);
    if (others.length) throw new Fatal(`--mods only refreshes the app mods and cannot be combined with ${others.join(", ")}.`, 2);
  }
  if (o.overlay !== null && !OVERLAY_RE.test(o.overlay)) {
    throw new Fatal(`--overlay needs an exact version, e.g. npm:@scope/pkg@1.2.3 (got "${o.overlay}"). Ranges and tags are refused.`, 2);
  }
  if (o.overlay && o.remove) throw new Fatal("--overlay and --remove cannot be combined.", 2);
  if (o.machineName !== null && !o.intercomHc) throw new Fatal("--machine-name needs --intercom-hc.", 2);
  if (o.remoteArgvWords.length && !o.intercomHc) throw new Fatal("--remote-argv-word needs --intercom-hc.", 2);
  if (o.peer !== null) {
    if (["__proto__", "constructor", "prototype"].includes(o.peer)) throw new Fatal(`--peer "${o.peer}" is reserved by pi-intercom (crossMachine.machines cannot hold it); nothing was written.`, 2);
    if (!MACHINE_NAME.test(o.peer)) throw new Fatal(`--peer needs a machine name (letters, digits, . _ -, at most 64 characters, starting with a letter or digit), got "${o.peer}".\n${USAGE}`, 2);
    if (!o.intercomHc) throw new Fatal("--peer needs --intercom-hc.", 2);
    if (!o.remoteArgvWords.length) throw new Fatal("--peer needs --remote-argv-word.", 2);
  }
  if (o.remoteArgvWords.length) {
    const bad = validateRemoteArgv(o.remoteArgvWords);
    if (bad) throw new Fatal(`--remote-argv-word: ${bad}.\n${USAGE}`, 2);
  }
  if (o.intercomHc && (o.noIntercom || o.remove)) throw new Fatal("--intercom-hc cannot be combined with --no-intercom or --remove.", 2);
  if (o.develop && (o.remove || o.project)) throw new Fatal("--develop cannot be combined with --remove or --project.", 2);
  const named = [o.profile && "--profile", o.enable.length && "--enable", o.disable.length && "--disable", o.addon.length && "--addon", o.noAddons && "--no-addons", o.skipAddon.length && "--skip-addon", o.githubHosts && "--github-hosts"].filter(Boolean);
  if (o.remove && (named.length || o.pick)) throw new Fatal(`${[...named, o.pick && "--pick"].filter(Boolean).join(", ")} cannot be combined with --remove.`, 2);
  if (o.pick && named.length) throw new Fatal(`--pick cannot be combined with ${named.join(", ")}: the picker opens only without feature or add-on flags.`, 2);
  const plan = planChanges({}, { profile: o.profile ?? undefined, enable: o.enable, disable: o.disable });
  if (plan.errors.length) throw new Fatal(plan.errors.join("\n"), 2);
  const addonIds = loadAddons().addons.map((a) => a.id);
  const badAddon = o.addon.filter((id) => id !== SHIPPED_ADDON && !addonIds.includes(id));
  if (badAddon.length) throw new Fatal(`unknown add-on ${badAddon.join(", ")}; valid: ${addonIds.join(", ")}`, 2);
  const badSkip = o.skipAddon.filter((id) => id !== SHIPPED_ADDON && !addonIds.includes(id));
  if (badSkip.length) throw new Fatal(`unknown add-on ${badSkip.join(", ")} in --skip-addon; valid: ${addonIds.join(", ")}`, 2);
  if (o.addon.length && (o.noAddons || o.skipAddon.length)) throw new Fatal("--addon names exactly the add-ons to install and cannot be combined with --no-addons or --skip-addon.", 2);
  if (o.noAddons && o.skipAddon.length) throw new Fatal("--no-addons already skips every add-on; drop --skip-addon.", 2);
  // the shipped add-on is a no-op: `--addon` then installs exactly the others (none when it names only that one); the flag still counts as given
  o.shippedAddon = o.addon.includes(SHIPPED_ADDON) || o.skipAddon.includes(SHIPPED_ADDON);
  o.addonOnlyShipped = o.addon.length > 0 && o.addon.every((id) => id === SHIPPED_ADDON);
  o.addon = o.addon.filter((id) => id !== SHIPPED_ADDON);
  o.skipAddon = o.skipAddon.filter((id) => id !== SHIPPED_ADDON);
  return o;
}

/** The long real form of a path (expands Windows 8.3 names such as RUNNER~1); an absent tail is kept as given, an unresolvable path is returned unchanged. */
function longRealPath(p, realpath = fs.realpathSync.native) {
  const tail = [];
  let cur = p;
  for (;;) {
    try {
      return path.join(realpath(cur), ...tail);
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return p;
      tail.unshift(path.basename(cur));
      cur = up;
    }
  }
}

/** This machine's own crossMachine.remoteArgv, `[node, <agentDir>/intercom/relay.mjs]`, with long real paths and forward slashes on Windows; { argv } or { reason }. */
export function hcRelayArgv(agentDir, { platform = process.platform, realpath = fs.realpathSync.native, execPath = process.execPath } = {}) {
  const fwd = (p) => (platform === "win32" ? p.replace(/\\/g, "/") : p);
  const relayFile = path.join(longRealPath(agentDir, realpath), "intercom", "relay.mjs");
  const argv = [fwd(longRealPath(execPath, realpath)), fwd(relayFile)];
  const bad = validateRemoteArgv(argv);
  if (bad) return { reason: `${JSON.stringify(argv)} cannot be used as crossMachine.remoteArgv (${bad})` };
  return { argv };
}

/**
 * The relay launcher for hc sends from other machines (docs/sessions.md, "Intercom between machines"): `hc exec` starts it without a
 * shell, so it is `node <agentDir>/intercom/relay.mjs`. The launcher pins PI_CODING_AGENT_DIR (the only way pi-intercom picks its
 * agent dir) and runs the bundled pi-intercom CLI. Returns the files to write and this machine's own remoteArgv, or a reason.
 */
function hcRelayPlan(agentDir) {
  const cli = path.join(ROOT, "node_modules", "pi-intercom", "cli.mjs");
  if (!fs.existsSync(cli)) return { reason: `${cli} does not exist (run npm ci in the checkout)`, files: [], argv: null };
  const own = hcRelayArgv(agentDir);
  if (!own.argv) return { reason: own.reason, files: [], argv: null };
  const { argv } = own;
  const relayFile = path.join(agentDir, "intercom", "relay.mjs");
  const script = [
    "// Generated by `foreman setup --intercom-hc`: starts the bundled pi-intercom CLI for this Pi folder (hc exec starts it without a shell).",
    `process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(agentDir)};`,
    `await import(${JSON.stringify(pathToFileURL(cli).href)});`,
    "",
  ].join("\n");
  return {
    reason: null,
    argv,
    files: [
      { file: relayFile, text: script },
      { file: path.join(agentDir, "intercom", "relay-argv.json"), text: toJson({ remoteArgv: argv }) },
    ],
  };
}

function resolveAgentDir(arg) {
  let d = arg || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  if (d === "~" || d.startsWith("~/") || d.startsWith("~\\")) d = path.join(os.homedir(), d.slice(1));
  return path.resolve(d);
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

function parseJsonObject(text, file) {
  if (text === null) return null;
  let v;
  try {
    v = JSON.parse(text.replace(/^﻿/, ""));
  } catch (err) {
    throw new Fatal(`${file} is not valid JSON (${err.message}). Fix it by hand; the installer will not overwrite it.`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Fatal(`${file} must contain a JSON object.`);
  return v;
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const toJson = (v) => `${JSON.stringify(v, null, 2)}\n`;

/** Stable stringify (sorted keys); same as canonical() in the adapter's config.ts. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
const sha = (v) => crypto.createHash("sha256").update(canonical(v)).digest("hex");

function pick(block) {
  const out = {};
  if (isObj(block)) for (const k of MANAGED_KEYS) if (block[k] !== undefined) out[k] = block[k];
  return out;
}

function timestamp() {
  return new Date().toISOString().replace(/[-:]/g, "").replace(".", "").replace("T", "-").replace("Z", "");
}

/** Line-level unified diff (LCS), 2 lines of context, one hunk per change cluster. */
export function unifiedDiff(label, before, after) {
  const a = before === null ? [] : before.replace(/\n$/, "").split("\n");
  const b = after.replace(/\n$/, "").split("\n");
  const n = a.length;
  const m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  // ops: [tag, text, aLine, bLine] with 0-based line numbers of the next line on each side.
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) ops.push([" ", a[i++], i, ++j]);
    else if (i < n && (j >= m || lcs[i + 1][j] >= lcs[i][j + 1])) ops.push(["-", a[i++], i, j]);
    else ops.push(["+", b[j++], i, j]);
  }
  const ctx = 2;
  const lines = [`--- ${before === null ? "/dev/null" : `a/${label}`}`, `+++ b/${label}`];
  const changed = ops.map((o, k) => (o[0] === " " ? -1 : k)).filter((k) => k >= 0);
  let g = 0;
  while (g < changed.length) {
    let h = g;
    while (h + 1 < changed.length && changed[h + 1] - changed[h] <= 2 * ctx + 1) h++;
    const start = Math.max(0, changed[g] - ctx);
    const end = Math.min(ops.length - 1, changed[h] + ctx);
    const slice = ops.slice(start, end + 1);
    const aCount = slice.filter((o) => o[0] !== "+").length;
    const bCount = slice.filter((o) => o[0] !== "-").length;
    const aStart = aCount ? slice.find((o) => o[0] !== "+")[2] : slice[0][2];
    const bStart = bCount ? slice.find((o) => o[0] !== "-")[3] : slice[0][3];
    lines.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (const o of slice) lines.push(`${o[0]}${o[1]}`);
    g = h + 1;
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- Pi

/** The JS entry a Windows `pi.cmd` shim in `dir` launches, or null. */
function shimScript(cmd, dir) {
  const m = /%dp0%[\\/]+([^"\r\n]+?\.(?:c|m)?js)"/i.exec(fs.readFileSync(cmd, "utf8"));
  return m ? path.resolve(dir, m[1]) : null;
}

/** The first executable file named `pi` in the PATH directories (no shell, no `which`), or "pi on PATH" when none is found. */
function posixPiOnPath(cwd = process.cwd()) {
  // An empty PATH entry means the current directory; pi is spawned with `cwd`, so that is the directory searched.
  for (const entry of (process.env.PATH || "").split(path.delimiter)) {
    const file = path.resolve(cwd, entry || ".", "pi");
    try {
      if (fs.statSync(file).isFile()) {
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      }
    } catch {
      /* not here */
    }
  }
  return "pi on PATH";
}

/**
 * How to run `pi` without a shell. PI_FOREMAN_PI_BIN is a Node script run via this Node
 * (test stubs, or pi's cli.js). On Windows `pi` is a .cmd shim and Node refuses to spawn
 * .cmd directly; we read the shim, find the JS entry it launches and run that with Node.
 * No user-controlled string ever reaches a shell line.
 */
function piCommand(cwd = process.cwd()) {
  const bin = process.env.PI_FOREMAN_PI_BIN;
  if (bin) return { command: process.execPath, prefix: [path.resolve(bin)], source: `${path.resolve(bin)} (from PI_FOREMAN_PI_BIN)` };
  if (!WIN) return { command: "pi", prefix: [], source: posixPiOnPath(cwd) };
  const dirs = (process.env.PATH || process.env.Path || "").split(";").filter(Boolean);
  for (const dir of dirs) {
    const exe = path.join(dir, "pi.exe");
    if (fs.existsSync(exe)) return { command: exe, prefix: [], source: exe };
    const cmd = path.join(dir, "pi.cmd");
    if (fs.existsSync(cmd)) {
      const js = shimScript(cmd, dir);
      if (js && fs.existsSync(js)) return { command: process.execPath, prefix: [js], source: cmd };
      throw new Fatal(`Found ${cmd} but could not read the script it launches. Set PI_FOREMAN_PI_BIN to pi's cli.js (inside the @earendil-works/pi-coding-agent package) and re-run.`);
    }
  }
  throw new Fatal("`pi` was not found on PATH. Install Pi first (npm install -g @earendil-works/pi-coding-agent).");
}

/** Pi's formatTokenCount (cli/list-models.js): the `context` column of `pi --list-models`. */
function formatTokenCount(count) {
  if (count >= 1_000_000) {
    const millions = count / 1_000_000;
    return millions % 1 === 0 ? `${millions}M` : `${millions.toFixed(1)}M`;
  }
  if (count >= 1_000) {
    const thousands = count / 1_000;
    return thousands % 1 === 0 ? `${thousands}K` : `${thousands.toFixed(1)}K`;
  }
  return count.toString();
}

/**
 * The context window a `context` cell stands for: the exact base window when it formats identically; else an integer K/M or a
 * bare integer exactly; else a one-decimal N.NK as its upper bound (t*100+50 by tenths, 1000.0K capped at 999999, at most 100
 * tokens above the true count). "inexact" for a one-decimal N.NM that matches no base window; null when unreadable.
 */
function windowFromListing(cell, baseWindow) {
  if (typeof baseWindow === "number" && Number.isFinite(baseWindow) && formatTokenCount(baseWindow) === cell) return baseWindow;
  let m;
  if ((m = /^(\d+)K$/.exec(cell))) return Number(m[1]) * 1000;
  if ((m = /^(\d+)M$/.exec(cell))) return Number(m[1]) * 1_000_000;
  if ((m = /^(\d+)$/.exec(cell))) return Number(m[1]);
  if ((m = /^(\d+)\.(\d)K$/.exec(cell))) return Math.min(Number(m[1] + m[2]) * 100 + 50, 999999);
  if (/^\d+\.\dM$/.test(cell)) return "inexact";
  return null;
}

/** `pi --list-models` as { rows: Map<provider, Map<id, context cell>> }, or { why } when it failed (non-zero exit, timeout, no header row). */
function readModelListing(pi, { agentDir, cwd }) {
  const r = runPi(pi, ["--list-models"], { agentDir, cwd, timeoutMs: 60_000 });
  if (r.error) return { why: r.error.code === "ETIMEDOUT" ? "timed out" : r.error.message };
  if (r.code !== 0) return { why: `exit ${r.code}` };
  const lines = r.stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/));
  const header = lines.findIndex((c) => c.length === 6 && c[0] === "provider" && c[1] === "model" && c[2] === "context");
  if (header < 0) return { why: "no model list printed" };
  const rows = new Map();
  for (const c of lines.slice(header + 1)) {
    if (c.length !== 6) continue;
    if (!rows.has(c[0])) rows.set(c[0], new Map());
    rows.get(c[0]).set(c[1], c[2]);
  }
  return { rows };
}

function globMatches(glob, text) {
  const body = glob.replace(/[.+^$(){}|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${body}$`).test(text);
}

function setOverride(obj, key, reserve) {
  if (!isObj(obj.compaction)) obj.compaction = {};
  if (!isObj(obj.compaction.modelOverrides)) obj.compaction.modelOverrides = {};
  if (!isObj(obj.compaction.modelOverrides[key])) obj.compaction.modelOverrides[key] = {};
  obj.compaction.modelOverrides[key].reserveTokens = reserve;
}

/** Delete modelOverrides[key].reserveTokens and any container that is empty because of it. */
function dropOverride(obj, key) {
  const c = obj.compaction;
  if (!isObj(c) || !isObj(c.modelOverrides) || !isObj(c.modelOverrides[key])) return;
  delete c.modelOverrides[key].reserveTokens;
  if (Object.keys(c.modelOverrides[key]).length === 0) delete c.modelOverrides[key];
  if (Object.keys(c.modelOverrides).length === 0) delete c.modelOverrides;
  if (Object.keys(c).length === 0) delete obj.compaction;
}

const reserveOf = (obj, key) => (isObj(obj?.compaction?.modelOverrides?.[key]) ? obj.compaction.modelOverrides[key].reserveTokens : undefined);

/** Whether the executable `name` is on PATH (win32: also the `.cmd`, `.exe`, `.ps1` and `.bat` shims npm writes). */
function commandOnPath(name) {
  const exts = WIN ? ["", ".cmd", ".exe", ".ps1", ".bat"] : [""];
  for (const dir of (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) if (fs.existsSync(path.join(dir, name + ext))) return true;
  }
  return false;
}

function runPi(pi, args, { agentDir, cwd, timeoutMs = 10 * 60_000, extraEnv = {} }) {
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, ...extraEnv };
  const r = spawnSync(pi.command, [...pi.prefix, ...args], { encoding: "utf8", timeout: timeoutMs, env, cwd, windowsHide: true });
  return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "", error: r.error };
}

/** The supported line is the major.minor of the lock range; `x` / `*` parts stay open. Compared numerically: 0 = on the line, -1 = older, 1 = newer minor, 2 = other (newer) major. */
function compareToLine(version, range) {
  const v = version.split(".").map(Number);
  const r = range.split(".");
  const num = (i) => (r[i] === undefined || r[i] === "x" || r[i] === "*" ? null : Number(r[i]));
  const major = num(0);
  const minor = num(1);
  if (major !== null && v[0] !== major) return v[0] < major ? -1 : 2;
  if (minor !== null && v[1] !== minor) return v[1] < minor ? -1 : 1;
  return 0;
}

/** `pi --version` may be slow on the first start after an install: 90 s, one retry after a timeout. PI_FOREMAN_PI_VERSION_TIMEOUT_MS (tests) overrides the 90 s. */
function checkPi(pi, lock, agentDir, cwd) {
  const timeoutMs = Number(process.env.PI_FOREMAN_PI_VERSION_TIMEOUT_MS) > 0 ? Number(process.env.PI_FOREMAN_PI_VERSION_TIMEOUT_MS) : 90_000;
  let r = runPi(pi, ["--version"], { agentDir, cwd, timeoutMs });
  if (r.error?.code === "ETIMEDOUT") r = runPi(pi, ["--version"], { agentDir, cwd, timeoutMs });
  const where = `${pi.source} (several Pis installed? check \`${WIN ? "where pi" : "which -a pi"}\`)`;
  if (r.error?.code === "ETIMEDOUT") throw new Fatal(`pi did not answer \`pi --version\` within ${Math.round((timeoutMs / 1000) * 10) / 10} s (tried twice). Pi found: ${where}. A first start after an install can be slow: run \`pi --version\` once, then rerun setup.`);
  if (r.error) throw new Fatal(`Could not run pi: ${r.error.message}. Pi found: ${where}. Install Pi (npm install -g ${lock.pi.name}@${lock.pi.version}) or fix PATH.`);
  const m = /(\d+\.\d+\.\d+)/.exec(`${r.stdout}\n${r.stderr}`);
  if (r.code !== 0 || !m) throw new Fatal(`\`pi --version\` gave no usable answer (exit ${r.code}). Pi found: ${where}.`);
  const cmp = compareToLine(m[1], lock.pi.range);
  if (cmp !== 0) {
    if (cmp === 1) {
      say(`Warning: Pi ${m[1]} is newer than the supported line ${lock.pi.range}; continuing. A Pi change can break a feature at runtime. Please report problems. Pi found: ${where}.`);
    } else {
      throw new Fatal(`Pi ${m[1]} is outside the supported range ${lock.pi.range}${cmp === 2 ? " (a different major version)" : " (too old)"}. Pi found: ${where}. Install ${lock.pi.name}@${lock.pi.version} (pinned) and re-run.`);
    }
  }
  return m[1];
}

// ---------------------------------------------------------------- Python

/** The shared resolver (profiles.mjs, also used by the features CLI), failing the way setup fails. */
function resolvePython(agentDir) {
  try {
    return resolveSetupPython(agentDir);
  } catch (err) {
    throw new Fatal(err.message);
  }
}

function runConfigCli(py, args, cwd, script = "foreman_config.py") {
  const r = spawnSync(py.executable, ["-X", "utf8", "-E", "-s", path.join(ROOT, "scripts", script), ...args], { encoding: "utf8", timeout: 30_000, cwd, windowsHide: true });
  if (r.error) throw new Fatal(`Could not run foreman_config.py: ${r.error.message}`);
  let data = null;
  try {
    data = JSON.parse(r.stdout);
  } catch {
    /* handled by the caller */
  }
  return { code: r.status, data, stderr: (r.stderr || "").trim() };
}

// ---------------------------------------------------------------- packages

/** `./node_modules/...` entries of the package manifest (package.json `pi.*` arrays) that do not resolve under `root`. */
function missingBundledEntries(root) {
  let pi;
  try {
    pi = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).pi;
  } catch {
    return [];
  }
  const entries = isObj(pi) ? Object.values(pi).flatMap((v) => (Array.isArray(v) ? v : isObj(v) ? Object.values(v).flat() : [])) : [];
  return entries.filter((e) => typeof e === "string" && e.startsWith("./node_modules/") && !fs.existsSync(path.join(root, e)));
}

/**
 * Why `npm ci` must run in the checkout `root`: "missing" (no node_modules), "stale" (package-lock.json is newer than the
 * node_modules/.package-lock.json npm writes on every install), or null (fresh, or no package-lock.json).
 */
export function npmCiReason(root) {
  let lockTime;
  try {
    lockTime = fs.statSync(path.join(root, "package-lock.json")).mtimeMs;
  } catch {
    return null;
  }
  try {
    return fs.statSync(path.join(root, "node_modules", ".package-lock.json")).mtimeMs < lockTime ? "stale" : null;
  } catch {
    return "missing";
  }
}

/**
 * The target of `<root>/node_modules` when it is a symlink or junction, or resolves outside `root`; else null (also when absent).
 * `npm ci` through such a link empties the target, which belongs to another checkout.
 */
export function linkedNodeModules(root) {
  const nm = path.join(root, "node_modules");
  let link = false;
  try {
    link = fs.lstatSync(nm).isSymbolicLink();
  } catch {
    return null;
  }
  let real;
  try {
    real = fs.realpathSync(nm);
  } catch {
    return link ? nm : null;
  }
  if (link) return real;
  const rel = path.relative(fs.realpathSync(root), real);
  return rel.startsWith("..") || path.isAbsolute(rel) ? real : null;
}

/** True for npm 11.9.0 up to (not including) 11.13.0: `allow-git=root` there refuses the project's own git dependencies (EALLOWGIT). False for anything else, also unparsable input. */
export function npmAllowGitBroken(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? "").trim());
  if (!m) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major === 11 && minor >= 9 && minor < 13;
}

function entrySource(e) {
  if (typeof e === "string") return e;
  if (isObj(e) && typeof e.source === "string") return e.source;
  return null;
}

/** Is the exact npm pin `spec` recorded in settings.packages? */
function isRecorded(settings, spec) {
  const list = settings && Array.isArray(settings.packages) ? settings.packages : [];
  return list.some((e) => entrySource(e) === spec);
}

const isLocalSource = (src) => !/^(npm|git|https?|ssh):/.test(src) && !src.startsWith("git@");
const isBridgeEntry = (e) => /(^|[/:@])pi-claude-bridge(@|$|\/)/.test(entrySource(e) ?? "");
const isBundledEntry = (e) => BUNDLED_RE.test(entrySource(e) ?? "");
const isRemoteForeman = (e) => REMOTE_FOREMAN_RE.test(entrySource(e) ?? "");
const expandHome = (src) => (src === "~" ? os.homedir() : src.startsWith("~/") ? path.join(os.homedir(), src.slice(2)) : src);
const resolveLocal = (src, baseDir) => {
  const r = path.resolve(baseDir, expandHome(src));
  try {
    return fs.realpathSync(r);
  } catch {
    return r;
  }
};
/** A local-path entry whose package.json says it is pi-foreman. */
function isLocalForeman(e, baseDir) {
  const src = entrySource(e);
  if (!src || !isLocalSource(src)) return false;
  try {
    return JSON.parse(fs.readFileSync(path.join(resolveLocal(src, baseDir), "package.json"), "utf8")).name === "pi-foreman";
  } catch {
    return false;
  }
}
const isForemanEntry = (e, baseDir) => isRemoteForeman(e) || isLocalForeman(e, baseDir);

/** The pi-foreman entry with the pi-intercom exclusion added (object form), or the same entry when already filtered. */
function withoutIntercom(e) {
  const o = isObj(e) ? structuredClone(e) : { source: e };
  for (const k of ["extensions", "skills"]) {
    const cur = Array.isArray(o[k]) ? o[k] : [];
    o[k] = cur.includes(NO_INTERCOM_GLOB) ? cur : [...cur, NO_INTERCOM_GLOB];
  }
  return canonical(o) === canonical(e) ? e : o;
}

/**
 * `packages` with the pi-foreman entry moved right before the first pi-claude-bridge entry, or
 * null when no move is needed. Pi runs session_before_compact / session_before_tree handlers in
 * load order (= this list order) and stops at the first cancel; the bridge's own handler starts
 * Claude Code, so pi-foreman's config-drift check has to come first.
 */
function foremanBeforeBridge(list, baseDir) {
  if (!Array.isArray(list)) return null;
  const bridge = list.findIndex((e) => isBridgeEntry(e));
  const foreman = list.findIndex((e) => isForemanEntry(e, baseDir));
  if (bridge < 0 || foreman < 0 || foreman < bridge) return null;
  const out = list.filter((_, i) => i !== foreman);
  out.splice(bridge, 0, list[foreman]);
  return out;
}

// ---------------------------------------------------------------- main

class Aborted extends Error {}

/** The profile line of a picker menu: title, summary and the features the profile turns off. */
function profileDescription(profiles, name) {
  const off = Object.entries(profiles[name].features ?? {}).filter(([, v]) => !v).map(([k]) => k);
  return `${profiles[name].title}. ${profiles[name].summary}${off.length ? ` Off: ${off.join(", ")}.` : ""}`;
}

const RELAX_WARNING = "WARNING: each of these loosens a safety guard; leave them off unless you know you need them.";

/** The toggle groups of the picker: one per area, then the safety relaxations last. */
function toggleGroups(features) {
  const toggles = toggleable(features);
  const areas = [...new Set(toggles.filter((f) => !f.toggle.relaxes).map((f) => f.area))];
  const groups = areas.map((area) => ({ title: area, list: toggles.filter((f) => f.area === area && !f.toggle.relaxes) }));
  groups.push({ title: "safety relaxations", list: toggles.filter((f) => f.toggle.relaxes), warn: RELAX_WARNING });
  return groups;
}

/** A feature that is on and whose "on" leaves include a null (the setting is removed and pi-foreman decides) is shown as "auto". */
const isAuto = (f, state) => state === "on" && Object.values(f.toggle.on).some((v) => v === null);

/** The add-on step shared by both pickers: what is installed, or what an add-on does and what it clashes with. */
function describeAddon(a, have) {
  if (have) return [`Add-on ${a.id}: already installed (${have.source}, ${have.scope})`];
  return [`Add-on ${a.id}: ${a.purpose}`, `  installs npm:${a.package}@${a.version}`, ...a.clashes.map((c) => `  note: ${c}`)];
}

/** The summary both pickers print before the final confirm: line-level diff, planned installs, relaxations, equivalent flag line. */
function printPickerSummary({ currentText, currentConfig, profile, enable, disable, addons, project, hosts = null }) {
  const plan = planChanges(currentConfig, { profile, enable, disable });
  plan.config = withGithubHosts(plan.config, hosts);
  say("Summary:");
  say(`  profile: ${profile}`);
  say(canonical(plan.config) === canonical(currentConfig) && currentText !== null ? "  foreman.json: no change" : unifiedDiff("foreman.json", currentText, toJson(plan.config)));
  for (const id of addons) {
    const a = loadAddons().addons.find((x) => x.id === id);
    say(`  would run: pi install npm:${a.package}@${a.version}${project ? " -l" : ""}`);
  }
  if (plan.relaxations.length) say(`WARN safety relaxations on: ${plan.relaxations.join(", ")}`);
  say(`  equivalent: ${equivalentCommand({ profile, enable, disable, addons, project })}`);
}

/** enable/disable relative to the profile's own assignment. */
function diffStates(base, states) {
  return {
    enable: Object.keys(states).filter((id) => states[id] === "on" && base[id] === "off"),
    disable: Object.keys(states).filter((id) => states[id] === "off" && base[id] === "on"),
  };
}

/** Which picker a run gets: the arrow-key menu on a real terminal, the readline menu for PI_FOREMAN_PICKER=force without one. */
export function pickerKind({ tty }) {
  return tty ? "inquirer" : "readline";
}

export const INQUIRER_MISSING_NOTE = "picker: @inquirer/prompts missing, run npm ci (checkout) or reinstall the package; using the basic menu";

/**
 * The picker dispatch. `load` is the dynamic import (replaceable in tests). Same result shape either way.
 * `githubHosts` ({ prefill, pending }, only install() passes it) adds the GitHub-hosts step after "Apply?" yes and the field `githubHosts` to the result.
 */
export async function runPicker(ctx, { tty = !!(process.stdin.isTTY && process.stdout.isTTY), load = () => import("@inquirer/prompts") } = {}, { githubHosts = null } = {}) {
  if (pickerKind({ tty }) === "inquirer") {
    let prompts;
    try {
      prompts = await load();
    } catch {
      say(INQUIRER_MISSING_NOTE);
    }
    if (prompts) return runPickerInquirer(ctx, prompts, githubHosts);
  }
  return runPickerReadline(ctx, githubHosts);
}

/** The GitHub-hosts step of the arrow-key picker: a checkbox of the prefill (uncheck removes), then an add-host input loop; never ends with 0 hosts. */
async function askHostsInquirer(prefill, { checkbox, input }) {
  for (;;) {
    const hosts = await checkbox({
      message: "GitHub hosts for PR tracking (uncheck to remove)",
      choices: prefill.map((h) => ({ name: h, value: h, checked: true })),
    });
    for (;;) {
      const entry = String(await input({ message: "add host (empty to finish)" })).trim();
      if (!entry) break;
      const one = validateHosts([entry]);
      if (!one.hosts) say(`  ${one.error}`);
      else if (!hosts.includes(one.hosts[0])) {
        if (hosts.length >= MAX_HOSTS) say(`  at most ${MAX_HOSTS} hosts`);
        else hosts.push(one.hosts[0]);
      }
    }
    if (hosts.length) return hosts;
    say("  at least one GitHub host is required");
  }
}

/**
 * The arrow-key picker on @inquirer/prompts: select (profile), confirm (adjust), checkbox per area, confirm per add-on, summary, confirm.
 * Resolves like runPickerReadline; Ctrl-C (ExitPromptError) and a declined confirm give null.
 */
async function runPickerInquirer({ currentText, currentConfig, recorded, installed, project, defaults = [] }, { select, checkbox, confirm, input }, githubHosts = null) {
  const features = loadFeatures();
  const profiles = loadProfiles().profiles;
  const names = Object.keys(profiles);
  try {
    const preset = names.includes(recorded) ? recorded : "standard";
    const profile = await select({
      message: "Profile",
      default: preset,
      choices: names.map((n) => ({ name: n, value: n, description: profileDescription(profiles, n) })),
    });
    const base = assignment(profile);
    const states = { ...base };
    if (await confirm({ message: "Adjust features?", default: false })) {
      for (const g of toggleGroups(features)) {
        if (g.warn) say(g.warn);
        const on = await checkbox({
          message: g.title,
          choices: g.list.map((f) => ({ name: `${f.id}${isAuto(f, "on") ? " (auto)" : ""} - ${f.title}`, value: f.id, checked: states[f.id] === "on" })),
        });
        for (const f of g.list) states[f.id] = on.includes(f.id) ? "on" : "off";
      }
    }
    const { enable, disable } = diffStates(base, states);
    const addons = [];
    for (const a of loadAddons().addons) {
      const have = installed.find((i) => i.id === a.id);
      for (const l of describeAddon(a, have)) say(l);
      if (!have && (await confirm({ message: `Install ${a.id}?`, default: defaults.includes(a.id) }))) addons.push(a.id);
    }
    printPickerSummary({ currentText, currentConfig, profile, enable, disable, addons, project, hosts: githubHosts?.pending });
    if (!(await confirm({ message: "Apply?", default: false }))) return null;
    if (githubHosts) return { profile, enable, disable, addons, githubHosts: await askHostsInquirer(githubHosts.prefill, { checkbox, input }) };
    return { profile, enable, disable, addons };
  } catch (err) {
    if (err && err.name === "ExitPromptError") {
      say("");
      return null;
    }
    throw err;
  }
}

/**
 * The fallback picker (plain readline, numbered ASCII menus): profile, optional per-area toggles, add-on consent, summary, confirm.
 * Resolves to { profile, enable, disable, addons } (enable/disable relative to the profile), or null on "no", EOF or Ctrl-C.
 */
async function runPickerReadline({ currentText, currentConfig, recorded, installed, project, defaults = [] }, githubHosts = null) {
  const features = loadFeatures();
  const profiles = loadProfiles().profiles;
  const names = Object.keys(profiles);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let interrupted = false;
  rl.on("SIGINT", () => {
    interrupted = true;
    rl.close();
  });
  const lines = rl[Symbol.asyncIterator]();
  const ask = async (question) => {
    rl.setPrompt(question);
    rl.prompt();
    const { value, done } = await lines.next();
    if (done) throw new Aborted();
    return String(value).trim();
  };
  const yes = async (question, dflt = false) => {
    const a = await ask(question);
    return a === "" ? dflt : /^y/i.test(a);
  };
  try {
    say("Profiles:");
    names.forEach((n, i) => {
      say(`  ${i + 1}) ${n} - ${profileDescription(profiles, n)}`);
    });
    const preset = names.includes(recorded) ? recorded : "standard";
    let profile = null;
    while (!profile) {
      const a = await ask(`Profile [${names.indexOf(preset) + 1}]: `);
      profile = a === "" ? preset : /^\d+$/.test(a) ? names[Number(a) - 1] : names.find((n) => n === a);
      if (!profile) say(`  choose 1-${names.length} or a profile name`);
    }
    const base = assignment(profile);
    const states = { ...base };
    if (await yes("Adjust features? [y/N]: ")) {
      for (const g of toggleGroups(features)) {
        say(`${g.title}:`);
        if (g.warn) say(`  ${g.warn}`);
        for (;;) {
          g.list.forEach((f, i) => {
            say(`  ${i + 1}) [${states[f.id] === "on" ? "x" : " "}] ${f.id}${isAuto(f, states[f.id]) ? " (auto)" : ""} - ${f.title}`);
          });
          const picks = (await ask("Flip (numbers, Enter to continue): ")).split(/[\s,]+/).filter(Boolean);
          if (!picks.length) break;
          for (const p of picks) {
            const f = g.list[Number(p) - 1];
            if (f) states[f.id] = states[f.id] === "on" ? "off" : "on";
            else say(`  no entry ${p}`);
          }
        }
      }
    }
    const { enable, disable } = diffStates(base, states);
    const addons = [];
    for (const a of loadAddons().addons) {
      const have = installed.find((i) => i.id === a.id);
      for (const l of describeAddon(a, have)) say(l);
      const dflt = defaults.includes(a.id);
      if (!have && (await yes(`Install ${a.id}? ${dflt ? "[Y/n]" : "[y/N]"}: `, dflt))) addons.push(a.id);
    }
    printPickerSummary({ currentText, currentConfig, profile, enable, disable, addons, project, hosts: githubHosts?.pending });
    if (!(await yes("Apply? [y/N]: "))) return null;
    if (githubHosts) {
      // Own reader: a real EOF keeps the prefill, Ctrl-C (the SIGINT flag) aborts like every other prompt.
      let answer = null;
      while (!answer) {
        rl.setPrompt(`GitHub hosts (comma-separated) [${githubHosts.prefill.join(",")}]: `);
        rl.prompt();
        const { value, done } = await lines.next();
        if (done) {
          if (interrupted) throw new Aborted();
          answer = githubHosts.prefill;
          break;
        }
        const text = String(value).trim();
        if (!text) answer = githubHosts.prefill;
        else {
          const r = validateHosts(csv(text));
          if (r.hosts) answer = r.hosts;
          else say(`  ${r.error}`);
        }
      }
      return { profile, enable, disable, addons, githubHosts: answer };
    }
    return { profile, enable, disable, addons };
  } catch (err) {
    if (err instanceof Aborted) {
      say("");
      return null;
    }
    throw err;
  } finally {
    rl.close();
  }
}

/** Re-run offer for add-ons that became default since the last run: one pre-checked yes/no per add-on; Ctrl-C or EOF declines the rest. */
async function askNewAddons(list) {
  const picked = [];
  let confirm = null;
  if (pickerKind({ tty: !!(process.stdin.isTTY && process.stdout.isTTY) }) === "inquirer") {
    try {
      ({ confirm } = await import("@inquirer/prompts"));
    } catch {
      say(INQUIRER_MISSING_NOTE);
    }
  }
  const rl = confirm ? null : createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const a of list) {
      for (const l of describeAddon(a, null)) say(l);
      let yes;
      if (confirm) yes = await confirm({ message: `Install ${a.id}?`, default: true });
      else {
        // EOF (closed stdin) declines instead of leaving the question pending
        const eof = new Promise((resolve) => rl.once("close", () => resolve(null)));
        const answer = await Promise.race([rl.question(`Install ${a.id}? [Y/n]: `), eof]);
        if (answer === null) break;
        yes = !/^n/i.test(answer);
      }
      if (yes) picked.push(a.id);
    }
  } catch {
    say("");
  } finally {
    rl?.close();
  }
  return picked;
}

/** One yes/no for the mod refresh: arrow-key confirm on a terminal, else readline; EOF or Ctrl-C declines. */
async function askModsRefresh() {
  let confirm = null;
  if (pickerKind({ tty: !!(process.stdin.isTTY && process.stdout.isTTY) }) === "inquirer") {
    try {
      ({ confirm } = await import("@inquirer/prompts"));
    } catch {
      say(INQUIRER_MISSING_NOTE);
    }
  }
  const question = "Refresh the installed herdr-app mods from this package?";
  if (confirm) {
    try {
      return await confirm({ message: question, default: true });
    } catch {
      say("");
      return false;
    }
  }
  if (process.stdin.readableEnded || process.stdin.destroyed) return false; // a readline on a stream that already ended never closes
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    // EOF (closed stdin) declines instead of leaving the question pending
    const eof = new Promise((resolve) => rl.once("close", () => resolve(null)));
    const answer = await Promise.race([rl.question(`${question} [Y/n]: `), eof]);
    return answer !== null && !/^n/i.test(answer);
  } finally {
    rl.close();
  }
}

/** The next step after a mod refresh: save reloads a mod; the owner checks each refreshed folder with herdr-app check. */
function printModsNextStep(home, mods) {
  say("  next: save reloads a mod, so the app picks the change up on its own; if it does not, restart the app.");
  for (const mod of mods) say(`  then run: herdr-app check ${path.join(home, "mods", mod)}`);
}

/** The mod files a refresh leaves alone because a folder is in their place (or a file in place of their folder); the owner moves or removes it. */
function printModsBlocked(blocked) {
  for (const { mod, files } of blocked) {
    say(`  ${mod}: ${files.join(", ")} not written: a folder is in the place of a mod file (or a file in the place of a mod folder); move or remove it, then foreman setup --mods refreshes it.`);
  }
}

/** `foreman setup --mods`: refresh the installed herdr-app mods from this package and stop; no pi probing, no config writes. */
function refreshModsCli(dryRun) {
  const home = appHome();
  const modsDir = path.join(home, "mods");
  const installed = MODS.filter((m) => fs.existsSync(path.join(modsDir, m)));
  if (!installed.length) {
    say(`herdr-app mods: no mod is installed under ${modsDir}; nothing to do.`);
    return;
  }
  const changed = refreshMods({ packageRoot: ROOT, appHome: home, dryRun });
  if (!changed.length) {
    say(`herdr-app mods: nothing to do, the installed mods match the package (${installed.join(", ")}).`);
    return;
  }
  const { writable, blocked } = splitBlockedMods(home, changed);
  if (dryRun) {
    if (writable.length) {
      say("herdr-app mods: dry run, nothing written. Would copy from the package:");
      for (const { mod, files } of writable) say(`  ${mod}: ${files.join(", ")}`);
      say("  run without --dry-run to copy them.");
    }
    printModsBlocked(blocked);
    return;
  }
  if (writable.length) {
    say("herdr-app mods: refreshed from the package:");
    for (const { mod, files } of writable) say(`  ${mod}: ${files.join(", ")}`);
  }
  printModsBlocked(blocked);
  if (writable.length) printModsNextStep(home, writable.map((c) => c.mod));
}

/** The installed herdr-app mods that differ from the package: listed, then one yes/no to refresh them (never silent). `--dry-run` and no terminal only report. Returns true when it refreshed. */
async function offerModsRefresh({ st, dry }) {
  const home = appHome();
  const changed = diffMods({ packageRoot: ROOT, appHome: home });
  if (!changed.length) return false;
  for (const { mod, files } of changed) say(`  herdr-app mod ${mod} differs from the package: ${files.join(", ")}`);
  if (dry || !st.allowed) {
    say(`  refresh with: foreman setup --mods${dry ? " (dry run lists only)" : ""}`);
    return false;
  }
  if (!(await askModsRefresh())) {
    say("  not refreshed; refresh with: foreman setup --mods");
    return false;
  }
  refreshMods({ packageRoot: ROOT, appHome: home });
  const { writable, blocked } = splitBlockedMods(home, changed);
  printModsBlocked(blocked);
  if (!writable.length) return false;
  printModsNextStep(home, writable.map((c) => c.mod));
  return true;
}

/** What the environment allows for the picker: PI_FOREMAN_PICKER=force (test and automation aid) overrides the TTY and CI tests, =off disables it. */
function pickerState() {
  const mode = process.env.PI_FOREMAN_PICKER;
  const force = mode === "force";
  const tty = !!(process.stdin.isTTY && process.stdout.isTTY);
  return { off: mode === "off", force, tty, ci: !!process.env.CI, allowed: mode !== "off" && (force || (tty && !process.env.CI)) };
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.pick) {
    // --pick needs every picker precondition except "no profile recorded"
    const st = pickerState();
    if (st.off) throw new Fatal("--pick cannot run: PI_FOREMAN_PICKER=off disables the picker.", 2);
    if (!st.force && !st.tty) throw new Fatal("--pick needs a terminal: stdin and stdout must both be TTYs (PI_FOREMAN_PICKER=force overrides, for tests).", 2);
    if (!st.force && st.ci) throw new Fatal("--pick cannot run while CI is set (PI_FOREMAN_PICKER=force overrides, for tests).", 2);
  }
  const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
  if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 19)) throw new Fatal(`Node ${process.versions.node} is too old; pi-foreman needs Node >= 22.19.`);
  if (opts.preview !== null) {
    const { runPreview } = await import("./setup/preview.ts");
    process.exitCode = await runPreview(opts.preview || undefined, { stdout: process.stdout, isTTY: !!(process.stdin.isTTY && process.stdout.isTTY), columns: process.stdout.columns, rows: process.stdout.rows });
    return;
  }
  const guardRealHome = (targets) => applyRealHomeGuard(realHomeGuard({ targets, realHome: realHomeDir(), platform: process.platform }), opts.dryRun, { fatal: (m) => new Fatal(m, 2), say });
  if (opts.mods) {
    guardRealHome(writeTargets({ appHome: appHome() }));
    return refreshModsCli(opts.dryRun);
  }
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "packages.lock.json"), "utf8"));
  const agentDir = resolveAgentDir(opts.agentDir);
  guardRealHome(writeTargets({
    home: process.env.PI_FOREMAN_HOME || os.homedir(), agentDir, platform: process.env.PI_FOREMAN_PLATFORM || process.platform, pathPlatform: process.platform,
    appHome: pickerState().allowed ? appHome() : null,
  }));
  const projectDir = process.cwd();
  const settingsFile = opts.project ? path.join(projectDir, ".pi", "settings.json") : path.join(agentDir, "settings.json");
  const baseDir = path.dirname(settingsFile);
  const managedFile = path.join(agentDir, "pi-foreman", "managed.json");
  const foremanFile = path.join(agentDir, "foreman.json");
  const dry = opts.dryRun;

  say(`pi-foreman installer${dry ? " (dry run: nothing will be written)" : ""}${opts.remove ? " [remove]" : ""}`);
  say(`  agent dir: ${agentDir}`);
  say(`  settings:  ${settingsFile}${opts.project ? " (project)" : ""}`);

  // A checkout (not a pi-managed install) whose lockfile changed since the last install: reinstall, so a merge that bumped a dependency takes effect.
  const ciReason = opts.remove || !fs.existsSync(path.join(ROOT, ".git")) ? null : npmCiReason(ROOT);
  if (ciReason) {
    say(`  package-lock.json: node_modules ${ciReason === "missing" ? "missing" : "older than the lock"}, ${dry ? "would run" : "running"} npm ci in ${ROOT}`);
    const linked = linkedNodeModules(ROOT);
    if (linked) {
      const why = `${path.join(ROOT, "node_modules")} is a link to ${linked}; npm ci would empty that target. Remove the link (rm or unlink, not rm -r), then run \`foreman setup\` again.`;
      if (!dry) throw new Fatal(why);
      say(`  would stop: ${why}`);
    }
    const npmVer = spawnSync(WIN ? "npm.cmd" : "npm", ["--version"], { cwd: ROOT, encoding: "utf8", shell: WIN, windowsHide: true });
    const npmVersion = !npmVer.error && npmVer.status === 0 ? String(npmVer.stdout).trim() : "";
    if (npmAllowGitBroken(npmVersion)) {
      const why = `npm ${npmVersion} has a bug: with allow-git=root it refuses git dependencies the project names itself (EALLOWGIT), so npm ci cannot work. Fix: install npm 11.13 or later (\`npm install -g npm@latest\`), or Node 24.16+ / 26.1+. See docs/install.md#npm-stops-with-eallowgit`;
      if (!dry) throw new Fatal(why);
      say(`  would stop: ${why}`);
    }
    if (!dry) {
      const r = spawnSync(WIN ? "npm.cmd" : "npm", ["ci"], { cwd: ROOT, stdio: "inherit", shell: WIN, windowsHide: true });
      if (r.error || r.status !== 0) throw new Fatal(`npm ci failed${r.error ? `: ${r.error.message}` : ` (exit ${r.status})`}. Fix it and run \`foreman setup\` again.`);
    }
  }

  const pi = piCommand(projectDir);
  const piVersion = checkPi(pi, lock, agentDir, projectDir);
  say(`  node ${process.versions.node}, pi ${piVersion} (supported ${lock.pi.range}, newer minor warns), ${pi.source}`);

  const settingsText = readText(settingsFile);
  const settings = parseJsonObject(settingsText, settingsFile) ?? {};
  const managedText = readText(managedFile);
  const managed = parseJsonObject(managedText, managedFile) ?? { version: 1, entries: {} };
  if (!isObj(managed.entries)) managed.entries = {};
  const record = managed.entries[settingsFile] ?? null;
  // D283: an install with no record of an earlier setup (no managed entries, no migration record) is fresh.
  const noEarlierSetup = Object.keys(managed.entries).length === 0 && !fs.existsSync(migrationDir(agentDir));

  let backedUp = false;
  const backup = () => {
    if (backedUp || settingsText === null) return;
    const file = `${settingsFile}.bak-${timestamp()}`;
    fs.copyFileSync(settingsFile, file);
    backedUp = true;
    say(`  backup: ${file}`);
  };
  const writeFile = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const runOrDie = (args, extraEnv) => {
    say(`  run: pi ${args.join(" ")}`);
    const r = runPi(pi, args, { agentDir, cwd: projectDir, extraEnv });
    if (r.code !== 0) {
      const tail = (r.stderr || r.stdout).trim().split(/\r?\n/).slice(0, 8).map((l) => l.slice(0, 200)).join("\n");
      throw new Fatal(`pi ${args.join(" ")} failed (exit ${r.code}):\n${tail}`);
    }
  };

  // Add-ons are found in both settings files: a second copy of a package stops Pi at start.
  const packagesOf = (file) => {
    try {
      const s = parseJsonObject(readText(file), file);
      return Array.isArray(s?.packages) ? s.packages : [];
    } catch {
      return [];
    }
  };
  const addonsInstalled = () => installedAddons(packagesOf(path.join(agentDir, "settings.json")), packagesOf(path.join(projectDir, ".pi", "settings.json")));

  /**
   * Validates the candidate user config the way the current one validates today: it blocks only on error strings the baseline
   * (`baseText`: null validates the current file in place, else the template text when the file is new) lacks, so a file with an old error can still be changed. Fatal 1, nothing written.
   */
  function guardUserConfig(py, baseText, candidateText) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-setup-"));
    try {
      const errorsOf = (text) => {
        let userFile = [];
        if (text !== null) {
          const file = path.join(tmp, "foreman.json");
          fs.writeFileSync(file, text);
          userFile = ["--user-file", file];
        }
        const r = runConfigCli(py, ["validate", "--json", "--agent-dir", agentDir, "--project-dir", projectDir, ...(opts.project ? ["--trusted-project"] : []), ...userFile], projectDir);
        if (!r.data) throw new Fatal(`validate failed (exit ${r.code}): ${r.stderr || "no JSON output"}`);
        return Array.isArray(r.data.errors) ? r.data.errors : [];
      };
      const before = errorsOf(baseText);
      const added = errorsOf(candidateText).filter((e) => !before.includes(e));
      if (added.length) {
        for (const e of added) say(`  foreman.json error: ${e}`);
        throw new Fatal("The change would make foreman.json invalid; nothing was written.");
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  return opts.remove ? removeAll() : install();

  // ------------------------------------------------------------ resume hook
  // The shell block that restarts a Pi session in its pane after a crash (setup/resume-hook.mjs). Written unless --no-env is given (nothing
  // is written in a dry run); --no-resume-hook and --remove take it out. A custom agent dir (not <home>/.pi/agent) is baked into the block as the fallback
  // dir of the note lookup, and handed to pane-resume for that one call. On win32 it writes the PowerShell profile block of each edition and the Git Bash
  // block instead of the block of $SHELL.
  async function resumeHookStep({ remove = false } = {}) {
    const platform = process.env.PI_FOREMAN_PLATFORM || process.platform;
    const home = process.env.PI_FOREMAN_HOME || os.homedir();
    const customDir = agentDir !== path.join(home, ".pi", "agent") ? { agentDir } : {};
    const bin = path.join(ROOT, "bin", "foreman");
    const userShellPath = () => {
      try {
        return readJsonObject(path.join(agentDir, "settings.json")).shellPath;
      } catch {
        return "";
      }
    };
    const lines = async () => {
      const gone = remove || opts.noResumeHook;
      const base = { home, shell: process.env.SHELL ?? "", bin, dry, remove: gone, ...customDir };
      const win = platform === "win32" ? { platform, cli: path.join(ROOT, "extensions", "core-adapter", "paneresume-cli.ts"), ...windowsResumeContext(home, { query: !gone, shellPath: userShellPath() }) } : {};
      return (await import("./setup/resume-hook.mjs")).applyResumeHook({ ...base, ...win });
    };
    if (remove || opts.noResumeHook) {
      for (const l of await lines()) say(`  ${l}`);
      return;
    }
    if (opts.noEnv) say("resume hook: not written (--no-env); to restart a crashed session in its pane, add the block shown in docs/install.md to your shell startup file.");
    else for (const l of await lines()) say(`  ${l}`);
  }

  // ------------------------------------------------------------ remove
  async function removeAll() {
    await resumeHookStep({ remove: true });
    const installed = (Array.isArray(settings.packages) ? settings.packages : []).find((e) => isForemanEntry(e, baseDir));
    const removeLine = `pi remove ${(installed && entrySource(installed)) || FOREMAN_SOURCE}${opts.project ? " -l" : ""}`;
    for (const a of addonsInstalled()) say(`add-ons installed: ${a.id} (${a.source}); kept, remove with: pi remove ${a.source}${a.scope === "project" ? " -l" : ""}`);
    const cur = isObj(settings.subagents) ? pick(settings.subagents) : {};
    const dropManaged = (obj) => {
      if (!isObj(obj.subagents)) return;
      for (const k of MANAGED_KEYS) delete obj.subagents[k];
      if (Object.keys(obj.subagents).length === 0) delete obj.subagents;
    };
    let next = null;
    if (Object.keys(cur).length === 0) say("subagents block: none present");
    else if (record && sha(cur) === record.subagentsHash) {
      next = structuredClone(settings);
      dropManaged(next);
      say("subagents block: unchanged since written, removing");
    } else say("subagents block: not ours or edited by hand, kept");
    // compaction overrides: only the ones still equal to the recorded value are ours to delete
    const derived = isObj(record?.compactionDerived) ? record.compactionDerived : {};
    const ownedKeys = Object.keys(derived).filter((k) => reserveOf(settings, k) === derived[k]);
    for (const k of Object.keys(derived)) say(ownedKeys.includes(k) ? `compaction ${k}: unchanged since written, removing` : `compaction ${k}: edited by you or already gone, kept`);
    if (ownedKeys.length) {
      next ??= structuredClone(settings);
      for (const k of ownedKeys) dropOverride(next, k);
    }
    if (next) say(unifiedDiff(path.basename(settingsFile), settingsText, toJson(next)));
    // pi-subagents config: only control.notifyChannels and a control.activeNoticeAfterMs of 600000 are ours here (the worktree hook stays, as before)
    const subCfgFile = path.join(agentDir, "extensions", "subagent", "config.json");
    const subCfgText = readText(subCfgFile);
    const subCfg = parseJsonObject(subCfgText, subCfgFile) ?? {};
    let subCfgNext = null;
    const ownedNoticeKeys = (c) => (isObj(c) ? [..."notifyChannels" in c ? ["notifyChannels"] : [], ...c.activeNoticeAfterMs === ACTIVE_NOTICE_AFTER_MS ? ["activeNoticeAfterMs"] : []] : []);
    if (ownedNoticeKeys(subCfg.control).length) {
      subCfgNext = structuredClone(subCfg);
      for (const k of ownedNoticeKeys(subCfg.control)) delete subCfgNext.control[k];
      if (Object.keys(subCfgNext.control).length === 0) delete subCfgNext.control;
      say(`subagent notices: removing control.${ownedNoticeKeys(subCfg.control).join(" and control.")} from the subagent config`);
      say(unifiedDiff("extensions/subagent/config.json", subCfgText, toJson(subCfgNext)));
    }
    // the hc relay launcher and its argv file (written by --intercom-hc); only these two files
    const relayFiles = ["relay.mjs", "relay-argv.json"].map((n) => path.join(agentDir, "intercom", n)).filter((f) => fs.existsSync(f));
    for (const f of relayFiles) say(`intercom relay: ${dry ? "would remove" : "removing"} ${f}`);
    if (!next && !Object.keys(derived).length && !subCfgNext && !relayFiles.length) {
      say("pi-foreman: up to date, nothing to remove.");
      say(`The package itself stays installed; to remove it run: ${removeLine}`);
      return;
    }
    say("kept: foreman.json, backups, intercom config, and any overlay (use `pi remove <source>` for the overlay).");
    if (dry) return;
    backup();
    for (const f of relayFiles) fs.rmSync(f, { force: true });
    if (next) {
      const fresh = parseJsonObject(readText(settingsFile), settingsFile) ?? {};
      if (Object.keys(cur).length > 0 && record && sha(cur) === record.subagentsHash) dropManaged(fresh);
      for (const k of ownedKeys) if (reserveOf(fresh, k) === derived[k]) dropOverride(fresh, k);
      writeFile(settingsFile, toJson(fresh));
    }
    if (subCfgNext) {
      const freshCfg = parseJsonObject(readText(subCfgFile), subCfgFile) ?? {};
      if (isObj(freshCfg.control)) {
        for (const k of ownedNoticeKeys(freshCfg.control)) delete freshCfg.control[k];
        if (Object.keys(freshCfg.control).length === 0) delete freshCfg.control;
      }
      writeFile(subCfgFile, toJson(freshCfg));
    }
    delete managed.entries[settingsFile];
    if (managedText !== null) writeFile(managedFile, toJson(managed));
    say("pi-foreman: removed managed entries.");
    say(`The package itself stays installed; to remove it run: ${removeLine}`);
  }

  // ------------------------------------------------------------ develop
  /** <checkout>/.pi/settings.json: load this checkout and switch the installed pi-foreman package off in this directory. */
  function developSettings() {
    const file = path.join(ROOT, ".pi", "settings.json");
    const globalFile = path.join(agentDir, "settings.json");
    const globalPk = (parseJsonObject(readText(globalFile), globalFile) ?? {}).packages;
    const globalList = Array.isArray(globalPk) ? globalPk : [];
    const localInst = globalList.find((e) => {
      if (isRemoteForeman(e) || !isLocalForeman(e, path.dirname(globalFile))) return false;
      return resolveLocal(entrySource(e), path.dirname(globalFile)) !== ROOT;
    });
    const inst = globalList.find(isRemoteForeman) ?? localInst;
    const instSource = inst === localInst && inst ? path.resolve(path.dirname(globalFile), expandHome(entrySource(inst))) : inst ? entrySource(inst) : undefined;
    const text = readText(file);
    const cur = parseJsonObject(text, file) ?? {};
    const others = (Array.isArray(cur.packages) ? cur.packages : []).filter((e) => !isForemanEntry(e, path.dirname(file)));
    const override = inst ? [{ source: instSource, extensions: [], skills: [], prompts: [], themes: [] }] : [];
    const next = { ...cur, packages: ["..", ...override, ...others] };
    let changed = false;
    if (text !== null && canonical(next) === canonical(cur)) say(`develop: ${file} already loads this checkout`);
    else {
      changed = true;
      say(`develop: ${dry ? "would write" : "writing"} ${file}${inst ? ` (overrides the installed ${instSource} here)` : ""}`);
      say(unifiedDiff(".pi/settings.json", text, toJson(next)));
      if (!dry) writeFile(file, toJson(next));
    }
    say("  note: project packages load only after the project is trusted: answer Pi's trust prompt, or run `pi -a` (--approve) headless. Run `npm install` in the checkout once so the bundled packages load.");
    return changed;
  }

  // ------------------------------------------------------------ install
  async function install() {
    if (!(Array.isArray(settings.packages) ? settings.packages : []).some((e) => isForemanEntry(e, baseDir)) && !opts.develop) {
      throw new Fatal(`pi-foreman is not installed as a Pi package. Run (unpinned, follows main; append @<tag> to pin):\n${FOREMAN_INSTALL}${opts.project ? " -l" : ""}`);
    }
    const py = resolvePython(agentDir);
    say(`  python ${py.version.join(".")} via ${py.source}: ${py.executable}`);
    // The permission package's keys, rendered config and backups move to the gate (backup under state/migration first).
    const gateMigration = migrateGateConfig({ agentDir, configPath: foremanFile, log: say, dryRun: dry });
    let anyChange = gateMigration.changed;

    // The recorded profile is the merged user-plus-overlay value (no project layer).
    const knownProfiles = Object.keys(loadProfiles().profiles);
    const mergedConfig = runConfigCli(py, ["merged", "--json", "--agent-dir", agentDir], projectDir).data?.config;
    const mergedProfile = mergedConfig?.profile;
    const recorded = typeof mergedProfile === "string" && mergedProfile ? mergedProfile : null;
    if (recorded && !knownProfiles.includes(recorded)) {
      say(`WARN profile ${recorded} unknown (valid: ${knownProfiles.join(", ")}); fix with: foreman setup --profile <name>`);
    }
    const curText = readText(foremanFile);
    const template = toJson({ version: 1, providers: {} });
    let curCfg = { version: 1, providers: {} };
    let parseErr = null;
    if (curText !== null) {
      try {
        curCfg = parseJsonObject(curText, foremanFile);
      } catch (err) {
        parseErr = err;
      }
    }

    // tools.prGithubHosts: the merged value (user plus overlay), what a fresh install or the picker would write, and the picker's prefill
    const mergedHosts = mergedConfig?.tools?.prGithubHosts;
    const mergedState = mergedHosts === undefined ? null : validateHosts(mergedHosts);
    const freshInstall = curText === null;
    const pendingHosts = hostsToWrite(mergedHosts, null, freshInstall);
    let hostsAnswer = opts.githubHosts;

    // choices: flags, or the picker (terminal only, first run or --pick)
    const st = pickerState();
    const hasFlags = !!(opts.profile || opts.enable.length || opts.disable.length || opts.addon.length || opts.noAddons || opts.skipAddon.length || opts.shippedAddon || opts.githubHosts);
    let request = { profile: opts.profile, enable: opts.enable, disable: opts.disable };
    let addonIds = [...opts.addon];
    let diffShown = false;
    // add-ons: --addon names exactly what to install, --no-addons none; otherwise the registry's defaults, offered once each (managed.addonsOffered)
    const addonRegistry = loadAddons().addons;
    if (opts.shippedAddon) say(SHIPPED_ADDON_NOTE);
    const installedBefore = addonsInstalled();
    const offeredBefore = Array.isArray(managed.addonsOffered) ? managed.addonsOffered.filter((x) => typeof x === "string") : [];
    const defaultIds = addonRegistry.filter((a) => a.default && !opts.skipAddon.includes(a.id)).map((a) => a.id);
    const newlyDefault = defaultIds.filter((id) => !offeredBefore.includes(id) && !installedBefore.some((i) => i.id === id));
    let offeredNow = [];
    if (st.allowed && !hasFlags && (recorded === null || opts.pick)) {
      if (parseErr) throw parseErr;
      const picked = await runPicker({ currentText: curText, currentConfig: curCfg, recorded, installed: installedBefore, project: opts.project, defaults: defaultIds }, undefined, { githubHosts: { prefill: mergedState?.hosts ?? [DEFAULT_HOST], pending: pendingHosts } });
      if (!picked) {
        say("nothing written");
        return;
      }
      request = { profile: picked.profile, enable: picked.enable, disable: picked.disable };
      addonIds = picked.addons;
      offeredNow = addonRegistry.map((a) => a.id).filter((id) => !installedBefore.some((i) => i.id === id));
      hostsAnswer = picked.githubHosts ?? null;
      diffShown = true;
    } else {
      if (!request.profile && recorded === null) say(NO_PROFILE_HINT);
      // a declined default counts as offered, so a later plain run does not install it
      const declined = opts.noAddons ? addonRegistry.filter((a) => a.default && !installedBefore.some((i) => i.id === a.id)).map((a) => a.id) : opts.skipAddon.filter((id) => addonRegistry.some((a) => a.id === id && a.default));
      if (opts.addon.length) offeredNow = [...opts.addon];
      else if (!opts.noAddons && !opts.addonOnlyShipped && newlyDefault.length) {
        if (st.allowed && !hasFlags && !opts.pick) addonIds = await askNewAddons(addonRegistry.filter((a) => newlyDefault.includes(a.id)));
        else {
          addonIds = [...newlyDefault];
          say(`add-ons: ${installedBefore.length || offeredBefore.length || managedText !== null ? "installing newly default add-ons" : "installing the default add-ons"}: ${newlyDefault.join(", ")} (skip with --skip-addon <id> or --no-addons)`);
        }
        offeredNow = [...newlyDefault];
      }
      offeredNow = [...new Set([...offeredNow, ...declined])];
    }

    // foreman.json first, so the generator below sees it (on --dry-run nothing is written, so they
    // reflect the file on disk, one run behind the diff shown here)
    const hostsOut = hostsToWrite(mergedHosts, hostsAnswer, freshInstall);
    if (diffShown && hostsOut && !sameHosts(hostsOut, pendingHosts)) {
      say(`GitHub hosts: ${hostsOut.join(",")} (equivalent: foreman setup ... --github-hosts ${hostsOut.join(",")})`);
    }
    if (!request.profile && !request.enable.length && !request.disable.length && !(curText !== null && hostsOut)) {
      if (curText === null) {
        anyChange = true;
        const templateText = toJson(withGithubHosts({ version: 1, providers: {} }, hostsOut));
        say(`foreman.json: absent, ${dry ? "would create" : "creating"} a template`);
        if (dry) say(unifiedDiff("foreman.json", null, templateText));
        else writeFile(foremanFile, templateText);
      } else {
        say("foreman.json: present, left alone");
        if (mergedState === null) say(`GitHub hosts not set: run foreman setup --github-hosts ${DEFAULT_HOST} (or foreman setup --pick)`);
        else if (mergedState.error) say(`tools.prGithubHosts is invalid: ${mergedState.error}; run foreman setup --github-hosts <hosts> (or foreman setup --pick)`);
      }
    } else {
      if (parseErr) throw parseErr;
      const plan = planChanges(curCfg, request);
      if (plan.errors.length) throw new Fatal(plan.errors.join("\n"), 2);
      for (const c of plan.changes) {
        const leaves = c.leaves.map((l) => `${l.path}=${JSON.stringify(l.value)}`).join(", ");
        say(`  feature ${c.feature} -> ${c.state}${leaves ? ` (${leaves})` : ""}${c.notes.length ? `: ${c.notes.join("; ")}` : ""}`);
      }
      if (plan.relaxations.length) say(`WARN safety relaxations on: ${plan.relaxations.join(", ")}`);
      const nextConfig = withGithubHosts(plan.config, hostsOut);
      const nextText = toJson(nextConfig);
      if (curText !== null && canonical(nextConfig) === canonical(curCfg)) say(`foreman.json: up to date${request.profile ? ` (profile ${request.profile})` : ""}`);
      else {
        say(`foreman.json: ${dry ? "would write" : "writing"} ${curText === null ? "a new file" : "changes"}`);
        if (!diffShown) say(unifiedDiff("foreman.json", curText, nextText));
        guardUserConfig(py, curText === null ? template : null, nextText);
        anyChange = true;
        if (!dry) {
          if (curText !== null) {
            const file = `${foremanFile}.bak-${timestamp()}`;
            fs.copyFileSync(foremanFile, file);
            say(`  backup: ${file}`);
          }
          fs.mkdirSync(path.dirname(foremanFile), { recursive: true });
          const beside = `${foremanFile}.tmp-${process.pid}`;
          fs.writeFileSync(beside, nextText);
          fs.renameSync(beside, foremanFile);
        }
      }
    }

    // packages: pi-foreman installs itself (and bundles its dependencies); here we migrate and filter
    const list0 = Array.isArray(settings.packages) ? settings.packages : [];
    // A --develop override ({source, extensions: []}) silences the installed copy; it does not make ".." stale.
    const isOverride = (e) => !!e && typeof e === "object" && Array.isArray(e.extensions) && e.extensions.length === 0;
    const hasRemote = list0.some((e) => isRemoteForeman(e) && !isOverride(e));
    // Leftover top-level copies of the bundled packages (or an old local-path entry next to the git/npm one)
    // would load a second time, and a duplicate tool name stops Pi at start: remove them.
    // ... unless the bundled copies do not resolve under this package root: then the top-level copies are the only ones that load.
    const missing = missingBundledEntries(ROOT);
    if (missing.length) {
      say(`  missing bundled entries under ${ROOT}: run npm ci in the checkout (${missing.join(", ")}); keeping the top-level package copies`);
    }
    const stale = list0.filter((e) => (isBundledEntry(e) && !missing.length) || (hasRemote && isLocalForeman(e, baseDir)));
    const removeArgs = stale.map((e) => {
      const src = entrySource(e);
      return ["remove", isLocalSource(src) ? resolveLocal(src, baseDir) : src, ...(opts.project ? ["-l"] : [])];
    });
    for (const e of stale) say(`  package ${entrySource(e)}: ${dry ? "would remove" : "removing"} (bundled with pi-foreman now; a second copy stops Pi at start)`);
    if (removeArgs.length) anyChange = true;
    const want = [];
    for (const p of lock.packages) if (p.mode === "bundled") say(`  package ${p.name}@${p.version}: bundled with pi-foreman${p.name === INTERCOM && opts.noIntercom ? " (filtered out, --no-intercom)" : ""}`);
    if (opts.overlay) want.push({ spec: opts.overlay, label: `overlay ${opts.overlay}` });
    const todo = want.filter((w) => !isRecorded(settings, w.spec));
    for (const w of want) say(`  package ${w.label}: ${todo.includes(w) ? "to install" : "already recorded"}`);
    const installArgs = todo.map((w) => ["install", w.spec, ...(opts.project ? ["-l"] : [])]);
    // add-ons: only on consent, queued before the fresh settings re-read so setup never overwrites the packages entry the install adds
    const already = addonsInstalled();
    const addonNew = [];
    const addonInstallArgs = new Set(); // add-on installs run with npm install scripts off; the overlay is the user's own package and keeps them
    for (const id of addonIds) {
      const a = addonRegistry.find((x) => x.id === id);
      const have = already.find((i) => i.id === id);
      if (have) say(`  add-on ${id}: already installed (${have.source}), no command`);
      else {
        const spec = `npm:${a.package}@${a.version}`;
        say(`  add-on ${id}: to install (${spec})`);
        const args = ["install", spec, ...(opts.project ? ["-l"] : [])];
        installArgs.push(args);
        addonInstallArgs.add(args);
        addonNew.push({ id, spec });
      }
    }
    // companions of an installed or newly installed add-on (memory: the pinned qmd command that `memory_search` needs): installed globally with npm scripts off, unless the command is on PATH
    const companionTodo = [];
    if (!opts.remove) {
      for (const a of addonRegistry) {
        if (!already.some((i) => i.id === a.id) && !addonNew.some((n) => n.id === a.id)) continue;
        for (const c of a.companions ?? []) {
          const spec = `${c.package}@${c.version}`;
          if (commandOnPath(c.command)) say(`  add-on ${a.id}: ${c.command} found on PATH, ${spec} not installed`);
          else {
            say(`  add-on ${a.id}: ${c.command} not on PATH, ${dry ? "would install" : "installing"} ${spec} (npm install -g, install scripts off)`);
            companionTodo.push({ id: a.id, spec, command: c.command });
          }
        }
      }
    }
    const offeredNext = [...new Set([...offeredBefore, ...offeredNow])];
    if (offeredNext.length !== offeredBefore.length) anyChange = true;
    if (installArgs.length) anyChange = true;
    const planned = [...list0.filter((e) => !stale.includes(e)), ...todo.map((w) => w.spec)];
    // --no-intercom: filter on the pi-foreman entry
    const applyFilter = (pk) => (Array.isArray(pk) && opts.noIntercom ? pk.map((e) => (isForemanEntry(e, baseDir) ? withoutIntercom(e) : e)) : pk);
    const filtered = canonical(applyFilter(planned)) !== canonical(planned) ? applyFilter(planned) : null;
    if (filtered) {
      anyChange = true;
      say(`packages: ${dry ? "would filter" : "filtering"} pi-intercom out of the pi-foreman entry (--no-intercom)`);
      say(unifiedDiff(path.basename(settingsFile), toJson({ ...settings, packages: planned }), toJson({ ...settings, packages: filtered })));
    }
    // load order: pi-foreman before pi-claude-bridge
    const afterFilter = filtered ?? planned;
    const reordered = foremanBeforeBridge(afterFilter, baseDir);
    if (reordered) {
      anyChange = true;
      say(`packages: ${dry ? "would move" : "moving"} pi-foreman before pi-claude-bridge, so its config-drift check runs before the bridge's compaction and branch summaries`);
      say(unifiedDiff(path.basename(settingsFile), toJson({ ...settings, packages: afterFilter }), toJson({ ...settings, packages: reordered })));
    }
    const finalPackages = reordered ?? afterFilter;
    if (!opts.noIntercom) {
      const icFile = path.join(agentDir, "intercom", "config.json");
      const icText = readText(icFile);
      const relay = hcRelayPlan(agentDir);
      // The remoteArgv to write: given words replace, else own relay command when none is set (peers with the same OS and install paths).
      const argvFor = (cm) => {
        if (opts.remoteArgvWords.length && !opts.peer) return { value: opts.remoteArgvWords, given: true };
        if (cm.remoteArgv === undefined && relay.argv) return { value: relay.argv, given: false };
        return null;
      };
      // --peer: the words go to crossMachine.machines.<peer>.remoteArgv (other keys of the entry and of machines kept).
      const withPeer = (cm) => {
        if (!opts.peer) return cm;
        const machines = isObj(cm.machines) ? cm.machines : {};
        return { ...cm, machines: { ...machines, [opts.peer]: { ...(isObj(machines[opts.peer]) ? machines[opts.peer] : {}), remoteArgv: opts.remoteArgvWords } } };
      };
      const noteArgv = (cm, chosen) => {
        if (opts.peer) say(`intercom config: crossMachine.machines.${opts.peer}.remoteArgv ${JSON.stringify(opts.remoteArgvWords)} (--peer, --remote-argv-word)`);
        if (chosen?.given) say(`intercom config: crossMachine.remoteArgv ${JSON.stringify(chosen.value)} (--remote-argv-word)`);
        else if (chosen) say(`intercom config: crossMachine.remoteArgv ${JSON.stringify(chosen.value)} is this machine's own relay command, right for peers with the same OS and install paths; set it by hand (or with --remote-argv-word) when they differ`);
        else if (relay.argv && cm.remoteArgv !== undefined && canonical(cm.remoteArgv) !== canonical(relay.argv)) say(`intercom config: crossMachine.remoteArgv kept as ${JSON.stringify(cm.remoteArgv)}; this machine's own relay command would be ${JSON.stringify(relay.argv)}`);
      };
      const hcFiles = () => {
        if (relay.reason) {
          say(`  intercom relay: no launcher and no remoteArgv written: ${relay.reason}; set crossMachine.remoteArgv by hand (docs/sessions.md, "Intercom between machines")`);
          return;
        }
        for (const f of relay.files) {
          if (readText(f.file) === f.text) continue;
          anyChange = true;
          say(`intercom relay: ${dry ? "would write" : "writing"} ${f.file}`);
          if (!dry) writeFile(f.file, f.text);
        }
        if (relay.argv) say(`Other machines reach this machine with: "remoteArgv": ${JSON.stringify(relay.argv)}`);
      };
      if (icText === null) {
        anyChange = true;
        say(`intercom config: absent, ${dry ? "would create" : "creating"} ${icFile}`);
        const chosen = opts.intercomHc ? argvFor({}) : null;
        const fresh = opts.intercomHc ? { ...INTERCOM_CONFIG, crossMachine: withPeer({ ...intercomHcKeys(opts), ...(chosen ? { remoteArgv: chosen.value } : {}) }) } : INTERCOM_CONFIG;
        if (dry) say(unifiedDiff("intercom/config.json", null, toJson(fresh)));
        else writeFile(icFile, toJson(fresh));
        if (opts.intercomHc) {
          say(`  warning: ${icFile} sets crossMachine (--intercom-hc: name@machine sends go over hc to a machine added with \`hc machine add\`); fine only if you set it on purpose.`);
          noteArgv({}, chosen);
          hcFiles();
        }
      } else {
        let ic = null;
        try {
          ic = parseJsonObject(icText, icFile);
        } catch (err) {
          say(`  warning: ${err.message}`);
        }
        const hcOn = opts.intercomHc || (ic !== null && isObj(ic.crossMachine) && ic.crossMachine.transport === "hc");
        if (ic && hcOn) {
          const cm = isObj(ic.crossMachine) ? ic.crossMachine : {};
          const chosen = argvFor(cm);
          const next = { ...ic, crossMachine: withPeer({ ...cm, ...(opts.intercomHc ? intercomHcKeys(opts) : {}), ...(chosen ? { remoteArgv: chosen.value } : {}) }) };
          if (canonical(next) !== canonical(ic)) {
            anyChange = true;
            const what = [opts.intercomHc && 'transport "hc"', opts.intercomHc && opts.machineName && "machineName", chosen && "remoteArgv", opts.peer && `machines.${opts.peer}.remoteArgv`].filter(Boolean).join(", ");
            say(`intercom config: ${dry ? "would set" : "setting"} crossMachine ${what} in ${icFile}${opts.intercomHc ? " (--intercom-hc)" : ""}`);
            say(unifiedDiff("intercom/config.json", toJson(ic), toJson(next)));
            if (!dry) writeFile(icFile, toJson(next));
            ic = next;
          }
          noteArgv(cm, chosen);
          hcFiles();
        }
        const risky = ic ? INTERCOM_RISKY_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(ic, k)) : [];
        say(`intercom config: present, ${opts.intercomHc ? "other keys left alone" : "left alone"}`);
        if (risky.length) say(`  warning: ${icFile} sets ${risky.join(", ")} (brokerCommand/brokerArgs choose the program pi-intercom starts as its broker, crossMachine enables sends over SSH or hc); fine only if you set them on purpose.`);
      }
    }
    if (opts.project) say("  note: project packages load only after the project is trusted; headless runs need `pi --approve` (or `-a`).");

    /**
     * Pi `compaction.modelOverrides["<provider>/<id>"].reserveTokens` for the covered models (role map incl. strong and idle,
     * review and security rungs, Pi's default model, `ranks` matches in Pi's registry or live model list, overlay
     * `providers.<p>.models`), derived with compactionPoint(). Ownership is recorded in managed.json (`compactionDerived`): a
     * value equal to the record is ours, any other is the user's and stays. Model data: declared, else the registry file, else
     * (providers without a registry file) tiers from the `modelDataFrom` base and the window from `pi --list-models`.
     * Phases: registry probes, at most one listing spawn, then the key loop; every covered or recorded key gets one line.
     */
    function planCompaction() {
      const out = { changed: false, recordChanged: false, record: {}, lines: [], apply: () => {} };
      const derived0 = isObj(record?.compactionDerived) ? record.compactionDerived : {};
      out.record = { ...derived0 };
      if (!pointModule || !dataModule || !modelRefModule) {
        out.lines.push("  warning: compaction: extensions/core-adapter/compaction-point.mjs, pi-model-data.mjs or model-ref.mjs could not be loaded; compaction overrides skipped");
        return out;
      }
      const { compactionPoint } = pointModule;
      const { modelRef } = modelRefModule;
      const cfg = runConfigCli(py, ["validate", "--json", "--agent-dir", agentDir, "--project-dir", projectDir, ...(opts.project ? ["--trusted-project"] : [])], projectDir).data?.config;
      if (!isObj(cfg)) {
        out.lines.push("  warning: compaction: config unreadable, overrides left as they are");
        return out;
      }
      const providers = isObj(cfg.providers) ? cfg.providers : {};
      const maxTokens = typeof cfg.compaction?.maxTokens === "number" ? cfg.compaction.maxTokens : null;
      let globalSettings = {};
      let globalDerived = {};
      if (opts.project) {
        const globalFile = path.join(agentDir, "settings.json");
        try {
          globalSettings = parseJsonObject(readText(globalFile), globalFile) ?? {};
        } catch {
          globalSettings = {};
        }
        const gr = managed.entries[globalFile];
        if (isObj(gr) && isObj(gr.compactionDerived)) globalDerived = gr.compactionDerived;
      }
      // what Pi resolves for the model today, leaving out values this tool wrote earlier
      const own = (obj, owned, key) => {
        const v = reserveOf(obj, key);
        return v !== undefined && v === owned[key] ? undefined : v;
      };
      const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
      const effectiveReserve = (key) =>
        num(own(settings, derived0, key)) ?? num(own(globalSettings, globalDerived, key)) ??
        num(settings.compaction?.reserveTokens) ?? num(globalSettings.compaction?.reserveTokens) ?? PI_DEFAULT_RESERVE;
      const keepOf = (obj, key) => num(obj.compaction?.modelOverrides?.[key]?.keepRecentTokens);
      const effectiveKeep = (key) =>
        keepOf(settings, key) ?? keepOf(globalSettings, key) ??
        num(settings.compaction?.keepRecentTokens) ?? num(globalSettings.compaction?.keepRecentTokens) ?? PI_DEFAULT_KEEP_RECENT;

      // registry: looked up lazily, one warning on any failure
      let dataDir;
      let registryFailed = false;
      const registryWarn = (why) => {
        if (registryFailed) return;
        registryFailed = true;
        out.lines.push(`  warning: compaction: Pi model registry unavailable (${why}); registry models skipped, overrides for them left as they are`);
      };
      const registry = new Map();
      const registryFile = new Map();
      const registryModels = (provider) => {
        if (registry.has(provider)) return registry.get(provider);
        let models = new Map();
        if (dataDir === undefined) {
          const r = dataModule.piModelDataDir();
          dataDir = r.dir ?? null;
          if (r.error) registryWarn(r.error);
        }
        if (dataDir) {
          try {
            registryFile.set(provider, fs.existsSync(path.join(dataDir, `${provider}.json`)));
            models = dataModule.readProviderModels(dataDir, provider);
          } catch (err) {
            registryWarn(`${provider}.json: ${err.message}`);
          }
        }
        registry.set(provider, models);
        return models;
      };
      const hasRegistry = (p) => {
        registryModels(p);
        return registryFile.get(p) === true;
      };
      const providerOf = (key) => {
        const i = key.indexOf("/");
        return i > 0 ? key.slice(0, i) : null;
      };
      const baseOf = (p) => {
        const b = providers[p]?.modelDataFrom;
        if (typeof b === "string" && b) return b;
        return Object.hasOwn(BUILTIN_MODEL_DATA_FROM, p) ? BUILTIN_MODEL_DATA_FROM[p] : null;
      };

      // coverage that needs no model list
      const covered = new Set();
      const declared = new Map();
      const rankProviders = [];
      const addRef = (ref, bareOf = "") => {
        if (typeof ref !== "string" || !ref.trim()) return;
        const { base, provider } = modelRef(ref, bareOf);
        if (provider) covered.add(base);
      };
      for (const [p, block] of Object.entries(providers)) {
        if (!isObj(block)) continue;
        for (const [id, m] of Object.entries(isObj(block.models) ? block.models : {})) {
          declared.set(`${p}/${id}`, m);
          covered.add(`${p}/${id}`);
        }
        for (const [name, role] of Object.entries(isObj(block.roles) ? block.roles : {})) {
          if (!isObj(role)) continue;
          const models = name === "reviewer" && Array.isArray(role.model) ? role.model : [role.model];
          for (const ref of models) addRef(ref, name === "reviewer" ? p : undefined);
          addRef(role.strong?.model);
          addRef(role.idle?.model);
        }
        addRef(block.review?.model, p);
        const ranks = Array.isArray(block.ranks) ? block.ranks.filter((r) => isObj(r) && typeof r.match === "string") : [];
        if (ranks.length) rankProviders.push([p, ranks]);
      }
      // Pi's default model, each field resolved like Pi's merged settings (the target file, then the global one)
      const settingField = (k) => [settings[k], globalSettings[k]].find((v) => typeof v === "string" && v);
      if (settingField("defaultProvider") && settingField("defaultModel")) covered.add(`${settingField("defaultProvider")}/${settingField("defaultModel")}`);
      const recordedKeys = Object.keys(derived0);

      // phase 1: registry probes (covered, recorded and rank providers, and their bases), so registryFailed is final
      const probe = new Set(rankProviders.map(([p]) => p));
      for (const key of [...covered, ...recordedKeys]) {
        const p = providerOf(key);
        if (p) probe.add(p);
      }
      for (const p of [...probe]) {
        const b = baseOf(p);
        if (b) probe.add(b);
      }
      for (const p of probe) registryModels(p);

      // phase 2: at most one live listing
      const needsListing = (key) => {
        const p = providerOf(key);
        return p !== null && !declared.has(key) && !hasRegistry(p);
      };
      let listing = null;
      if (!registryFailed && ([...covered, ...recordedKeys].some(needsListing) || rankProviders.some(([p]) => !hasRegistry(p)))) {
        listing = readModelListing(pi, { agentDir, cwd: projectDir });
        if (listing.why) out.lines.push(`  warning: compaction: Pi's model list unavailable (${listing.why}); keys that need it skipped`);
      }

      // phase 3: rank coverage, then the key loop
      for (const [p, ranks] of rankProviders) {
        const ids = hasRegistry(p) ? registryModels(p).keys() : (listing?.rows?.get(p)?.keys() ?? []);
        for (const id of ids) {
          if (ranks.some((r) => globMatches(r.match, r.match.includes("/") ? `${p}/${id}` : id))) covered.add(`${p}/${id}`);
        }
      }

      const actions = [];
      let modelsJsonWarned = false;
      const keys = new Set([...covered, ...recordedKeys]);
      for (const key of [...keys].sort()) {
        const cur = num(reserveOf(settings, key));
        const rec = derived0[key];
        const p = providerOf(key);
        const id = key.slice(key.indexOf("/") + 1);
        const line = (text) => out.lines.push(`compaction ${key}: ${text}`);
        let r = null;
        let noTiers = false;
        let fromModelsJson = false;
        let listed = null;
        if (covered.has(key)) {
          let model;
          let alsoBase = "";
          if (declared.has(key)) model = declared.get(key);
          else if (registryFailed) continue;
          else if (hasRegistry(p)) {
            model = registryModels(p).get(id);
            if (!model) {
              line(`skipped, no model data; declare providers.${p}.models.${id}`);
              continue;
            }
            // Pi applies the user's models.json window on top of the catalog one: the window it lists is the one the reserve is derived from
            const user = dataModule.modelsJsonWindow(agentDir, p, id);
            if (user.error && !modelsJsonWarned) {
              modelsJsonWarned = true;
              out.lines.push(`  warning: compaction: ${user.error}; its window overrides are not read, catalog windows used`);
            }
            if (user.window !== null) {
              model = { ...model, contextWindow: user.window };
              fromModelsJson = true;
            }
          } else {
            alsoBase = ` or providers.${p}.modelDataFrom`;
            if (listing.why) {
              line("skipped, Pi's model list unavailable");
              continue;
            }
            const cell = listing.rows.get(p)?.get(id);
            if (cell === undefined) {
              line("skipped, not in Pi's model list (provider not logged in, its extension not loaded, or the project untrusted); log in and re-run setup");
              continue;
            }
            const base = baseOf(p);
            const baseModel = base ? registryModels(base).get(id) : undefined;
            const window = base && !baseModel ? null : windowFromListing(cell, baseModel?.contextWindow);
            if (window === "inexact") {
              line(`skipped, window ${cell} is not exact; declare providers.${p}.models.${id}`);
              continue;
            }
            model = { contextWindow: window, tiers: baseModel?.tiers ?? [] };
            noTiers = !base;
          }
          listed = model.contextWindow;
          r = compactionPoint(
            { contextWindow: model.contextWindow, tiers: model.tiers },
            { maxTokens, effectiveReserve: effectiveReserve(key), effectiveKeepRecent: effectiveKeep(key) },
          );
          if (r.reason === "unknown-window") {
            line(`skipped, no model data; declare providers.${p}.models.${id}${alsoBase}`);
            continue;
          }
        } else {
          if (registryFailed) continue;
          if (needsListing(key) && (listing.why || !listing.rows.has(p))) {
            line(`recorded reserveTokens ${rec} kept (${listing.why ? "Pi's model list unavailable" : `${p} is not in Pi's model list`})`);
            continue;
          }
        }
        const tail = (noTiers ? " (no price tiers known)" : "") + (fromModelsJson ? " (window from models.json)" : "");
        if (r?.reason === "reserve-at-window") {
          out.lines.push(`  warning: compaction: ${key}: reserveTokens ${effectiveReserve(key)} is at or above the window ${listed}; no override written, kept as it is`);
          delete out.record[key];
          continue;
        }
        if (r?.write) {
          if (cur === undefined || cur === rec) {
            if (cur !== r.reserve) {
              actions.push({ key, set: r.reserve });
              line(`reserveTokens ${cur ?? "unset"} -> ${r.reserve} (compacts at ${r.point})${tail}`);
            } else line(`reserveTokens ${cur}, unchanged (compacts at ${r.point})${tail}`);
            out.record[key] = r.reserve;
          } else {
            line(`reserveTokens ${cur}, kept: user value`);
            delete out.record[key];
          }
          continue;
        }
        // no override wanted
        const own = rec !== undefined && cur === rec;
        if (r?.reason === "below-minimum") {
          out.lines.push(`  warning: compaction: ${key}: the point ${r.point} is below keepRecentTokens + 20000; no override written${own ? "; removing the earlier override" : ""}`);
        } else if (rec === undefined) line(`no override needed (Pi already compacts at ${r.point})${tail}`);
        else if (own) line(`reserveTokens ${cur} no longer needed, removing`);
        else if (cur === undefined) line("recorded override already gone");
        else line(`reserveTokens ${cur}, kept: user value`);
        if (own) actions.push({ key, drop: true });
        delete out.record[key];
      }
      out.changed = actions.length > 0;
      out.recordChanged = canonical(out.record) !== canonical(derived0);
      out.apply = (obj) => {
        for (const a of actions) {
          if (a.drop) {
            if (reserveOf(obj, a.key) === derived0[a.key]) dropOverride(obj, a.key);
          } else setOverride(obj, a.key, a.set);
        }
      };
      return out;
    }

    // settings merge
    const gen = runConfigCli(py, ["generate-subagents", "--json", "--agent-dir", agentDir, "--project-dir", projectDir], projectDir);
    if (!gen.data || !isObj(gen.data.subagents)) throw new Fatal(`generate-subagents failed (exit ${gen.code}): ${gen.stderr || "no JSON output"}`);
    const wanted = pick(gen.data.subagents);
    const errors = Array.isArray(gen.data.errors) ? gen.data.errors : [];
    const warnings = Array.isArray(gen.data.warnings) ? gen.data.warnings : [];
    const cur = isObj(settings.subagents) ? pick(settings.subagents) : {};
    const same = MANAGED_KEYS.every((k) => canonical(cur[k] ?? null) === canonical(wanted[k] ?? null));
    const hasCur = Object.keys(cur).length > 0;
    const applyWanted = (obj) => {
      if (!isObj(obj.subagents)) obj.subagents = {};
      for (const k of MANAGED_KEYS) if (wanted[k] !== undefined) obj.subagents[k] = wanted[k];
    };
    const comp = planCompaction();
    let next = settings;
    if (!same || comp.changed) {
      anyChange = true;
      next = structuredClone(settings);
      if (!same) applyWanted(next);
      comp.apply(next);
    }
    if (comp.recordChanged) anyChange = true;
    const searchOff = withBuiltinToolSearchOff(next);
    if (searchOff) {
      anyChange = true;
      next = searchOff;
      say(`extensions: ${dry ? "would add" : "adding"} ${BUILTIN_TOOL_SEARCH_OFF} (pi-foreman's tool_search replaces Pi's built-in tool-search)`);
    }
    if (!same) {
      if (hasCur && record && sha(cur) !== record.subagentsHash) say("subagents block: edited by hand since the last install; backing it up and overwriting");
      else if (hasCur && !record) say("subagents block: present but not recorded as ours; backing it up and overwriting");
      else say("subagents block: writing the generated block");
    } else say("subagents block: in sync");
    for (const l of comp.lines) say(l);
    if (next !== settings) {
      say(unifiedDiff(path.basename(settingsFile), settingsText, toJson(next)));
      if (installArgs.length) say("  (the diff leaves out `packages`, which `pi install` edits itself)");
    }
    const needRecord = !record || record.subagentsHash !== sha(pick(next.subagents));
    if (needRecord) anyChange = true;

    for (const e of errors) say(`  generate-subagents: ${e}`);
    for (const w of warnings) say(`  warning: ${w}`);
    // pi-subagents worktree setup hook: a plain node_modules copy instead of the symlink (scripts/foreman_worktree_setup.py)
    const hookFile = path.join(agentDir, "extensions", "subagent", "config.json");
    const hookLauncher = path.join(ROOT, "bin", "foreman-worktree-setup");
    const hookText = readText(hookFile);
    const hookCur = parseJsonObject(hookText, hookFile) ?? {};
    let hookNext = null;
    const hookEdit = () => (hookNext ??= { ...hookCur });
    if (WIN) say("worktree setup hook: not registered on Windows (pi-subagents cannot spawn a script hook without a shell); the builder prompt and /foreman doctor guard node_modules links instead");
    else {
      const ours = (v) => typeof v === "string" && /[\\/]bin[\\/]foreman-worktree-setup$/.test(v);
      const hookSet = typeof hookCur.worktreeSetupHook === "string" && hookCur.worktreeSetupHook.trim() !== "";
      const hookStale = hookSet && ours(hookCur.worktreeSetupHook) && hookCur.worktreeSetupHook !== hookLauncher && !fs.existsSync(hookCur.worktreeSetupHook);
      if (hookSet && !hookStale) say(`worktree setup hook: already set to ${hookCur.worktreeSetupHook}, left alone`);
      else {
        const e = hookEdit();
        e.worktreeSetupHook = hookLauncher;
        if (hookCur.worktreeSetupHookTimeoutMs === undefined) e.worktreeSetupHookTimeoutMs = WORKTREE_HOOK_TIMEOUT_MS;
        anyChange = true;
        say(`worktree setup hook: ${dry ? "would write" : "writing"} worktreeSetupHook=${hookLauncher} and worktreeSetupHookTimeoutMs=${e.worktreeSetupHookTimeoutMs} to ${hookFile}`);
      }
    }
    // one attention notice per child and a 10-minute watchdog limit: every platform, other control keys kept, both keys in one control edit
    const control = { ...(isObj(hookCur.control) ? hookCur.control : {}) };
    if (noticeChannelsSet(hookCur)) say("subagent notices: control.notifyChannels already [\"event\"]");
    else {
      control.notifyChannels = [...NOTICE_CHANNELS];
      say(`subagent notices: ${dry ? "would write" : "writing"} control.notifyChannels=["event"] to ${hookFile} (the intercom copy of a child's attention notice is off, so the parent gets one)`);
    }
    if (control.activeNoticeAfterMs !== undefined) say(`subagent notices: control.activeNoticeAfterMs already ${JSON.stringify(control.activeNoticeAfterMs)}, left alone`);
    else {
      control.activeNoticeAfterMs = ACTIVE_NOTICE_AFTER_MS;
      say(`subagent notices: ${dry ? "would write" : "writing"} control.activeNoticeAfterMs=${ACTIVE_NOTICE_AFTER_MS} to ${hookFile} (a child's open tool call is reported after 10 minutes, not 4)`);
    }
    if (JSON.stringify(control) !== JSON.stringify(isObj(hookCur.control) ? hookCur.control : {})) {
      hookEdit().control = control;
      anyChange = true;
    }
    if (hookNext) say(unifiedDiff("extensions/subagent/config.json", hookText, toJson(hookNext)));

    if (dry) {
      const edits = [!same && "subagents block", filtered && "pi-intercom filter", reordered && "package order", comp.changed && "compaction overrides", searchOff && "extensions"].filter(Boolean);
      if (edits.length) say(`would change ${settingsFile}: ${edits.join(", ")}`);
      for (const a of [...removeArgs, ...installArgs]) say(`would run: pi ${a.join(" ")}`);
      if (needRecord) say(`would record the managed hash in ${managedFile}`);
      if (comp.recordChanged) say(`would update the compactionDerived record in ${managedFile}`);
    } else if (anyChange) {
      if (removeArgs.length || installArgs.length || !same || filtered || reordered || comp.changed || searchOff) backup();
      for (const a of [...removeArgs, ...installArgs]) runOrDie(a, addonInstallArgs.has(a) ? { npm_config_ignore_scripts: "true" } : undefined);
      for (const a of addonNew) {
        if (!isObj(managed.addons)) managed.addons = {};
        managed.addons[a.id] = { spec: a.spec, installedAt: new Date().toISOString() };
      }
      if (offeredNext.length !== offeredBefore.length) managed.addonsOffered = offeredNext;
      let finalBlock = pick(next.subagents);
      if (!same || filtered || reordered || comp.changed || searchOff) {
        // pi edits `packages` in the same file, so merge into what is on disk now
        const fresh = parseJsonObject(readText(settingsFile), settingsFile) ?? {};
        if (!same) applyWanted(fresh);
        comp.apply(fresh);
        const freshOff = withBuiltinToolSearchOff(fresh);
        if (freshOff) fresh.extensions = freshOff.extensions;
        const filteredNow = applyFilter(fresh.packages);
        fresh.packages = foremanBeforeBridge(filteredNow, baseDir) ?? filteredNow;
        writeFile(settingsFile, toJson(fresh));
        if (!same) finalBlock = pick(fresh.subagents);
      }
      managed.entries[settingsFile] = { ...(isObj(managed.entries[settingsFile]) ? managed.entries[settingsFile] : {}), subagentsHash: sha(finalBlock) };
      if (Object.keys(comp.record).length) managed.entries[settingsFile].compactionDerived = comp.record;
      else delete managed.entries[settingsFile].compactionDerived;
      if (hookNext) writeFile(hookFile, toJson(hookNext));
      writeFile(managedFile, toJson(managed));
    }

    // add-on companions: a failure is reported and setup goes on (the add-on works without it, only `memory_search` stays unavailable)
    for (const c of companionTodo) {
      const args = ["install", "-g", c.spec, "--ignore-scripts"];
      if (dry) {
        say(`would run: npm ${args.join(" ")}`);
        continue;
      }
      say(`  run: npm ${args.join(" ")}`);
      const r = spawnSync(WIN ? "npm.cmd" : "npm", args, { encoding: "utf8", shell: WIN, windowsHide: true, timeout: 10 * 60_000, env: { ...process.env, npm_config_ignore_scripts: "true" } });
      if (r.error || r.status !== 0) {
        const tail = String(r.error?.message ?? (r.stderr || r.stdout) ?? "").trim().split(/\r?\n/).slice(0, 4).map((l) => l.slice(0, 200)).join(" | ");
        say(`  warning: ${c.spec} (the ${c.command} command of the ${c.id} add-on) was not installed${r.status === null ? "" : ` (exit ${r.status})`}: ${tail}. Setup goes on; the other ${c.id} tools work, \`memory_search\` stays unavailable. Install it with \`npm install -g ${c.spec} --ignore-scripts\`, or fix npm and run setup again.`);
      }
    }

    // validation and hints
    const v = runConfigCli(py, ["validate", "--json", "--agent-dir", agentDir, "--project-dir", projectDir], projectDir).data;
    if (v) {
      for (const w of v.warnings || []) say(`  foreman.json warning: ${w}`);
      for (const e of v.errors || []) say(`  foreman.json error: ${e}`);
      const providers = v.config && v.config.providers;
      if (isObj(providers) && Object.keys(providers).length === 0) {
        say(`  no provider mapped yet: add one under "providers" in ${foremanFile} (README, section Quickstart), then re-run.`);
      }
    }
    if (errors.length) say(`  some roles are unresolved; only the resolvable part was written. Edit ${foremanFile}.`);

    if (finalPackages.some(isBridgeEntry) && !bridgeLoginPresent(agentDir)) say(BRIDGE_HINT.replace("<agent dir>", agentDir));
    const present = addonsInstalled();
    // add-on environment variables (PI_BG_FEATURES=process): Pi reads them at start, so they must outlive this shell
    const envVars = {};
    for (const a of addonRegistry) if (present.some((i) => i.id === a.id) || addonNew.some((n) => n.id === a.id)) Object.assign(envVars, a.env ?? {});
    if (Object.keys(envVars).length) {
      const home = process.env.PI_FOREMAN_HOME || os.homedir();
      const sandboxed = !process.env.PI_FOREMAN_HOME && agentDir !== path.join(os.homedir(), ".pi", "agent");
      const manual = Object.entries(envVars).map(([k, v]) => `${k}=${v}`).join(", ");
      if (opts.noEnv) say(`env: not written (--no-env); set ${manual} permanently in your shell profile, Pi reads it when it starts.`);
      else if (sandboxed) say(`env: custom agent dir, your shell profile is left alone; set ${manual} permanently yourself, Pi reads it when it starts.`);
      else for (const l of (await import("./setup/persist-env.mjs")).persistEnv(envVars, { home, shell: process.env.SHELL ?? "", platform: process.env.PI_FOREMAN_PLATFORM || process.platform, setx: process.env.PI_FOREMAN_SETX_BIN ? (k, v) => { const r = spawnSync(process.execPath, [process.env.PI_FOREMAN_SETX_BIN, k, v], { encoding: "utf8", windowsHide: true }); return { status: r.status, error: (r.stderr || "").trim() }; } : undefined, dry })) say(`  ${l}`);
    }
    await resumeHookStep();
    for (const a of addonRegistry) {
      if (present.some((i) => i.id === a.id) || addonNew.some((n) => n.id === a.id)) continue;
      say(`optional add-on ${a.id}: ${a.purpose} Spec npm:${a.package}@${a.version}. ${a.clashes.join(" ")} Install with: foreman setup --addon ${a.id}`);
    }
    if (await offerModsRefresh({ st, dry })) anyChange = true;
    if (opts.develop && developSettings()) anyChange = true;
    // Windows: Pi's bash tool needs Git Bash; point `shellPath` at it when unset. A missing Git Bash fails the run after every other step is done.
    // PI_FOREMAN_GITBASH_PLATFORM is the test seam (PI_FOREMAN_PLATFORM fakes Windows for the env step alone).
    // PI_FOREMAN_GITBASH_PROGRAMFILES is the test seam for the Program Files root: when set, it is the only root searched
    // (every case variant of ProgramFiles and ProgramFiles(x86) is dropped: on a Windows CI runner the setup child found the real Program Files root
    // although the test passed a temp one, so the seam names the only root searched and the other spellings must not add to it).
    const shellPlatform = process.env.PI_FOREMAN_GITBASH_PLATFORM || process.platform;
    const programFilesSeam = process.env.PI_FOREMAN_GITBASH_PROGRAMFILES;
    let gitBashMissing = false;
    if (shellPlatform === "win32") {
      const userFile = path.join(agentDir, "settings.json");
      let bashEnv = process.env;
      if (programFilesSeam) {
        bashEnv = { ...process.env };
        for (const key of Object.keys(bashEnv)) if (/^programfiles(\(x86\))?$/i.test(key)) delete bashEnv[key];
        bashEnv.ProgramFiles = programFilesSeam;
      }
      const bash = findGitBash({ env: bashEnv, platform: shellPlatform, pathApi: process.platform === "win32" ? path.win32 : path });
      const result = ensureShellPath({ userFile, projectFiles: [path.join(projectDir, ".pi", "settings.json")], bash, dry, log: say });
      if (result === "written") anyChange = true;
      gitBashMissing = result === "missing";
      if (gitBashMissing) say(`  missing step: Git Bash not found. Install Git for Windows (https://git-scm.com/download/win), or set "shellPath" in ${userFile} to your bash.exe, then run foreman setup again.`);
    }
    if (!anyChange) say("pi-foreman: up to date, nothing to change.");
    else if (dry) say("pi-foreman: dry run complete, nothing written.");
    else say("pi-foreman: done. Run /foreman doctor inside pi to check the setup.");
    // D105: an update does not reach a session that already runs; list them with their restart command.
    if (!dry) for (const line of olderSessionsLines(olderSessions(agentDir, harnessId(ROOT)))) say(line);
    // D283: the after-update steps this install has not seen; a fresh install records them silently, a dry run records nothing.
    {
      const steps = loadSteps();
      const seen = readSeen(agentDir);
      if (seen === null && noEarlierSetup) { if (!dry) writeSeen(agentDir, steps.map((s) => s.id)); }
      else {
        const unseen = unseenSteps(steps, seen ?? []);
        for (const l of stepLines(unseen)) say(l);
        if (!dry && (seen === null || unseen.length)) writeSeen(agentDir, [...(seen ?? []), ...unseen.map((s) => s.id)]);
      }
    }
    if (gitBashMissing) throw new Fatal("pi-foreman: setup is incomplete, Git Bash is missing (see the missing step above).");
  }
}

// Run only as the entry point, so the tests can import npmCiReason.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === path.join(ROOT, "setup.mjs")) {
  try {
    await main(process.argv.slice(2));
  } catch (err) {
    if (err instanceof Fatal) {
      (err.code === 0 ? console.log : console.error)(err.message);
      process.exitCode = err.code;
    } else {
      console.error(err && err.stack ? err.stack : String(err));
      process.exitCode = 1;
    }
  }
}
