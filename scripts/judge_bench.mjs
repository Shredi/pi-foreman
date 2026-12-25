#!/usr/bin/env node
// Judge bench: the real judge path (Classifier.judge -> registry.complete) over bench/judge-corpus/corpus.jsonl, per model, through Pi's model registry.
// Usage: node scripts/judge_bench.mjs --model provider/id [--model provider/id ...] [--limit N] [--ids id,id] [--ids-file file] [--corpus file] [--thinking low] [--timeout-ms N]
//        [--concurrency N] [--json file] [--pi-root dir] [--headless [--extension file]] [--validate]
// The first model is the baseline of the pass bar (Sonnet); later models are compared against it. It calls real models (cost): run it on purpose.
// --ids / --ids-file (one id per line, # comments) run only those rows (private rows included, corpus order kept; an unknown id is an error); --limit applies after.
// The JSON keeps the judge's reason per row (judgeReason); a row without provider usage keeps the chars/4 estimate (estimated: true, summed as estInput/estOutput, shown with ~).
// --validate checks the corpus format only and calls no model. Output: a short table on stdout, the JSON report in --json (default $FOREMAN_OUT or the temp dir).
// Standalone, the registry is built from Pi's ModelRuntime with the agent dir's auth.json and models.json; a provider that an extension registers (claude-bridge)
// is not in it and a --model that does not resolve fails before any call. --headless runs the bench inside a headless pi (hidden /judge-bench command of the
// core-adapter extension) so extension providers resolve: node scripts/judge_bench.mjs --headless --model claude-bridge/claude-haiku-5-5
import { execFileSync, spawn } from "node:child_process";
import { addAbortListener, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkModels, parseBenchArgs, runBench } from "../extensions/core-adapter/judgebench.ts";
import { benchIdentity } from "../extensions/core-adapter/judgebenchreport.ts";
import { withoutSessionEnv } from "./session_env.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Launcher flags are separate from the arguments to the bench itself. */
function splitArgs(argv) {
  const rest = [];
  const own = { headless: false, piRoot: process.env.PI_CODING_AGENT_ROOT ?? "", extensions: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--headless") own.headless = true;
    else if (argv[i] === "--pi-root") {
      if (i + 1 >= argv.length) throw new Error("--pi-root needs a value");
      own.piRoot = path.resolve(argv[++i]);
    } else if (argv[i] === "--extension") {
      if (i + 1 >= argv.length) throw new Error("--extension needs a value");
      own.extensions.push(path.resolve(argv[++i]));
    } else rest.push(argv[i]);
  }
  return { own, rest };
}

const agentDir = () => {
  const raw = process.env.PI_CODING_AGENT_DIR;
  if (!raw) return path.join(os.homedir(), ".pi", "agent");
  return raw === "~" ? os.homedir() : raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
};

/** The model registry the extension would hand the classifier: Pi's `ModelRegistry` over a `ModelRuntime` with the agent dir's credentials and models. */
async function buildRegistry(piRoot) {
  const candidates = [piRoot, path.join(root, "node_modules", "@earendil-works", "pi-coding-agent")];
  try {
    candidates.push(path.join(execFileSync("npm", ["root", "-g"], { encoding: "utf8", windowsHide: true }).trim(), "@earendil-works", "pi-coding-agent"));
  } catch {
    // no npm: the other candidates stay
  }
  const dir = candidates.find((c) => c && fs.existsSync(path.join(c, "dist", "index.js")));
  if (!dir) throw new Error("Pi is not installed here: pass --pi-root <dir of @earendil-works/pi-coding-agent> or set PI_CODING_AGENT_ROOT");
  const pi = await import(pathToFileURL(path.join(dir, "dist", "index.js")).href);
  const ad = agentDir();
  const runtime = await pi.ModelRuntime.create({ authPath: path.join(ad, "auth.json"), modelsPath: path.join(ad, "models.json") });
  return new pi.ModelRegistry(runtime);
}

/** Use explicit extensions from this checkout and the provider install. Keep the caller's login for model runs. */
async function runHeadless(own, args, rest, signal) {
  const extensions = [path.join(root, "extensions/core-adapter/index.ts"), ...own.extensions];
  const data = path.resolve(agentDir());
  if (!args.validate && args.models.some((m) => m.startsWith("claude-bridge/")) && own.extensions.length === 0) {
    const bridge = path.join(data, "npm", "node_modules", "pi-claude-bridge", "src", "index.ts");
    if (!fs.existsSync(bridge)) throw new Error("pi-claude-bridge not found in the agent dir's npm packages: pass --extension <path to its src/index.ts>");
    extensions.push(bridge);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-judge-bench-"));
  try {
    const receipt = path.join(tmp, "receipt.json");
    // These arguments are parsed again in Pi from this cwd, so hand it absolute paths for user files.
    const paths = new Set(["--corpus", "--with-sentences", "--ids-file", "--json"]);
    const argv = rest.map((v, i) => i > 0 && paths.has(rest[i - 1]) ? path.resolve(v) : v);
    if (!args.json && !args.validate) argv.push("--json", path.join(path.resolve(process.env.FOREMAN_OUT || os.tmpdir()), `judge-bench-${Date.now()}.json`));
    const env = { ...withoutSessionEnv(process.env), PI_CODING_AGENT_DIR: args.validate ? path.join(tmp, "agent") : data,
      // Validation checks the private corpus without loading the caller's Pi state.
      ...(args.validate ? { CLAUDE_CONFIG_DIR: path.join(tmp, "claude"), PI_FOREMAN_JUDGE_BENCH_DATA: data } : {}),
      TMPDIR: tmp, TMP: tmp, TEMP: tmp, PI_FOREMAN_JUDGE_BENCH_ARGV: JSON.stringify(argv),
      PI_FOREMAN_JUDGE_BENCH_ROOT: root, PI_FOREMAN_JUDGE_BENCH_RECEIPT: receipt };
    const pi = own.piRoot ? process.execPath : process.env.PI_FOREMAN_PI_BIN || "pi";
    signal.throwIfAborted();
    const child = spawn(pi, [
      ...(own.piRoot ? [path.resolve(own.piRoot, "dist/cli.js")] : []),
      "-p", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", ...(args.validate ? ["--offline"] : []),
      ...extensions.flatMap((e) => ["-e", e]), "/judge-bench",
    ], { cwd: tmp, env, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
    const stop = addAbortListener(signal, () => child.kill());
    try {
      const [status] = await once(child, "close");
      signal.throwIfAborted();
      if (status !== 0) throw new Error(`headless Pi exited ${status ?? "without a status"}`);
      if (!fs.existsSync(receipt)) throw new Error("headless Pi did not attest that this checkout ran the bench");
      const actual = JSON.parse(fs.readFileSync(receipt, "utf8"));
      const expected = await benchIdentity(root);
      if (actual.packageRoot !== expected.packageRoot || actual.judgePromptSha256 !== expected.judgePromptSha256) throw new Error(`headless bench ran a different package root or judge prompt: ${actual.packageRoot}`);
    } finally {
      stop[Symbol.dispose]();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function main(signal) {
  const { own, rest } = splitArgs(process.argv.slice(2));
  const args = parseBenchArgs(rest, path.join(root, "bench", "judge-corpus", "corpus.jsonl"));
  if (!args.validate) checkModels({ find: () => true }, args.models); // provider/id syntax first: nothing is started for a typo
  if (own.headless) return runHeadless(own, args, rest, signal);
  if (own.extensions.length) throw new Error("--extension requires --headless");
  const registry = args.validate ? null : await buildRegistry(own.piRoot);
  await runBench({ args, registry, agentDir: agentDir(), log: (l) => console.log(l), outDir: process.env.FOREMAN_OUT || os.tmpdir(), expectedRoot: root, signal });
}

const abort = new AbortController();
const interrupt = () => abort.abort();
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
try {
  await main(abort.signal);
} catch (e) {
  console.error(`judge_bench: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = abort.signal.aborted ? 130 : 1;
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
