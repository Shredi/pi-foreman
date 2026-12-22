// Local coverage-based selector; not a replacement for the pre-PR or CI suites.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { GIT_MAX_BUFFER, repoKeyPath, splitZ, testStateDir } from "./foreman_test_groups.mjs";

const recordCommand = "node scripts/foreman_test_map.mjs record";

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER, windowsHide: true });
}

function nodeSuite(top) {
  const command = JSON.parse(fs.readFileSync(path.join(top, "package.json"), "utf8")).scripts?.["test:node"];
  const prefix = "node scripts/foreman_test_run.mjs ";
  // Read the simple argv in package.json without invoking npm or a shell. The preload and glob list come from that script.
  const words = command?.startsWith(prefix) ? command.slice(prefix.length) : "";
  if (!/^(?:"[^"\\]+"|[\w./-]+)(?: +(?:"[^"\\]+"|[\w./-]+))*$/.test(words)) {
    throw new Error("unsupported test:node script in package.json");
  }
  const args = [...words.matchAll(/"([^"]+)"|([^ ]+)/g)].map((m) => m[1] ?? m[2]);
  const globs = args.filter((arg) => /[*?]/.test(arg));
  const tests = [...new Set(globs.flatMap((glob) => fs.globSync(glob, { cwd: top }))
    .filter((file) => fs.statSync(path.join(top, file)).isFile())
    .map((file) => file.split(path.sep).join("/")))].sort();
  return { args, tests };
}

async function runSuite(top, args, coverage, interruption) {
  const env = { ...process.env, NODE_V8_COVERAGE: coverage, FOREMAN_TEST_REUSE: "0" };
  delete env.FOREMAN_TEST_DETACH;
  // The recorder waits here; the suite wrapper handles signals and terminates its test processes.
  const child = spawn(process.execPath, ["scripts/foreman_test_run.mjs", ...args], {
    cwd: top, env, stdio: ["inherit", "pipe", "pipe"], windowsHide: true,
  });
  let writeError = false;
  for (const [stream, output] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    const decoder = new StringDecoder("utf8");
    let tail = "";
    const check = (line) => {
      if (/Failed to write file .*[/\\]coverage-[^/\\\s]+\.json/.test(line)) writeError = true;
    };
    stream.on("data", (chunk) => {
      output.write(chunk);
      // Node's test runner may print a child's stderr as a diagnostic on stdout.
      const lines = (tail + decoder.write(chunk)).split("\n");
      tail = lines.pop();
      for (const line of lines) check(line);
    });
    stream.on("end", () => check(tail + decoder.end()));
  }
  const forward = () => child.kill(interruption.reason);
  interruption.addEventListener("abort", forward);
  try {
    const [code, signal] = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve([code, signal]));
    });
    if (signal) throw new Error(`test:node interrupted by ${signal}`);
    if (code !== 0) throw new Error(`test:node exited ${code}`);
    if (writeError) throw new Error("test:node reported a coverage write error");
  } finally {
    interruption.removeEventListener("abort", forward);
  }
}

function lineStarts(text) {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

function lineAt(starts, offset) {
  let lo = 0;
  let hi = starts.length;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid;
  }
  return lo + 1;
}

// Inclusive, disjoint line intervals. The initial result is already in offset order;
// union them again only when multiple coverage entries contribute to the same owner.
function appendInterval(out, start, end) {
  const prev = out.at(-1);
  if (prev && prev[1] + 1 >= start) prev[1] = Math.max(prev[1], end);
  else out.push([start, end]);
}

function union(a, b) {
  if (!a?.length) return b;
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const [start, end] = j === b.length || (i < a.length && a[i][0] <= b[j][0]) ? a[i++] : b[j++];
    appendInterval(out, start, end);
  }
  return out;
}

function executedLines(functions, { starts, length }) {
  const ranges = functions.flatMap((fn) => fn.ranges).filter((r) => r.endOffset > r.startOffset)
    .sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
  const stack = [];
  const out = [];
  let i = 0;
  let offset = 0;
  // Between successive start/end events the last-applied active range owns every character,
  // including when it has zero hits. Use JS string indices, not UTF-8 byte offsets.
  while (offset < length && (i < ranges.length || stack.length)) {
    while (stack.at(-1)?.endOffset <= offset) stack.pop();
    while (ranges[i]?.startOffset <= offset) stack.push(ranges[i++]);
    const active = stack.at(-1);
    const end = Math.min(active?.endOffset ?? length, ranges[i]?.startOffset ?? length, length);
    if (active?.count > 0) appendInterval(out, lineAt(starts, offset), lineAt(starts, end - 1));
    offset = end;
  }
  return out;
}

function buildMap(top, coverage, tests) {
  const expected = new Set(tests);
  const seen = new Set();
  // The clean tree lets us ignore vendor modules and transient files a test created.
  const tracked = new Set(splitZ(git(top, "ls-files", "-z")));
  const sources = new Map();
  const files = Object.create(null);
  const relative = (url) => url.startsWith("file:") ? path.relative(top, fileURLToPath(url)).split(path.sep).join("/") : "";
  for (const entry of fs.readdirSync(coverage)) {
    if (!entry.endsWith(".json")) continue;
    const { result } = JSON.parse(fs.readFileSync(path.join(coverage, entry), "utf8"));
    const scripts = result.map(({ url, functions }) => [relative(url), functions]);
    const owners = new Set(scripts.map(([file]) => file).filter((file) => expected.has(file)));
    if (owners.size > 1) throw new Error(`ambiguous test coverage in ${entry}: ${[...owners].join(", ")}`);
    const [owner] = owners;
    if (owner !== undefined) {
      if (seen.has(owner)) throw new Error(`duplicate coverage for ${owner}`);
      seen.add(owner);
    }
    for (const [file, functions] of scripts) {
      if (!tracked.has(file) || expected.has(file) || file.split("/").includes("node_modules")) continue;
      if (!sources.has(file)) {
        const text = fs.readFileSync(path.join(top, file), "utf8");
        sources.set(file, { starts: lineStarts(text), length: text.length });
      }
      const lines = executedLines(functions, sources.get(file));
      const row = files[file] ??= { child: [], tests: Object.create(null) };
      if (owner === undefined) row.child = union(row.child, lines);
      else if (lines.length) row.tests[owner] = union(row.tests[owner], lines);
    }
  }
  const missing = tests.filter((file) => !seen.has(file));
  if (missing.length) throw new Error(`missing coverage for ${missing.length} test file(s): ${missing.slice(0, 5).join(", ")}`);
  return files;
}

function claimCoverage(coverage) {
  // Publish a nonempty directory atomically so a crash cannot leave it without an owner.
  const owner = `owner-${process.pid}-${Date.now()}`;
  const staged = fs.mkdtempSync(`${coverage}-`);
  let entries;
  try {
    fs.writeFileSync(path.join(staged, owner), "");
    try {
      fs.renameSync(staged, coverage);
      return owner;
    } catch (e) {
      // Rename errors for an occupied directory differ by platform.
      try { entries = fs.readdirSync(coverage); } catch { throw e; }
    }
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
  const busy = () => new Error(`another recording owns ${coverage}`);
  const owners = entries.filter((entry) => /^owner-[1-9]\d*-\d+$/.test(entry));
  if (owners.length !== 1) throw busy();
  const [previous] = owners;
  let dead = false;
  try {
    process.kill(Number(previous.split("-")[1]), 0);
  } catch (e) {
    dead = e.code === "ESRCH";
  }
  if (!dead) throw busy();
  // Claim the exact stale marker before touching any data: only one reclaimer can rename it.
  try {
    fs.renameSync(path.join(coverage, previous), path.join(coverage, owner));
  } catch (e) {
    if (e.code === "ENOENT") throw busy();
    throw e;
  }
  return owner;
}

async function record(top, destination, coverage) {
  const head = () => git(top, "rev-parse", "HEAD").trim();
  const dirty = () => git(top, "status", "--porcelain", "--untracked-files=all", "-z") !== "";
  if (dirty()) throw new Error("refusing to record a dirty tree");
  const commit = head();
  const { args, tests } = nodeSuite(top);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const interruption = new AbortController();
  const forward = (sig) => interruption.abort(sig);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, forward);
  const checkInterrupted = () => {
    if (interruption.signal.aborted) throw new Error(`record interrupted by ${interruption.signal.reason}`);
  };
  let owner;
  try {
    // The queue key includes NODE_V8_COVERAGE. Keep the path stable across a parked run and its retry.
    owner = claimCoverage(coverage);
    for (const entry of fs.readdirSync(coverage)) {
      if (entry !== owner) fs.rmSync(path.join(coverage, entry), { recursive: true, force: true });
    }
    checkInterrupted();
    await runSuite(top, args, coverage, interruption.signal);
    checkInterrupted();
    if (head() !== commit || dirty()) throw new Error("HEAD or the tree changed during recording");
    const files = buildMap(top, coverage, tests);
    const map = { commit, recorded: new Date().toISOString(), tests, files };
    const data = JSON.stringify(map);
    if (head() !== commit || dirty()) throw new Error("HEAD or the tree changed during recording");
    const staged = `${destination}.${randomUUID()}.tmp`;
    try {
      await fs.promises.writeFile(staged, data);
      // Let signals queued during synchronous map building or staging run before publishing.
      await setImmediate();
      checkInterrupted();
      fs.renameSync(staged, destination);
    } finally {
      fs.rmSync(staged, { force: true });
    }
  } finally {
    try {
      if (owner) await fs.promises.rm(coverage, { recursive: true, force: true });
      checkInterrupted();
    } finally {
      for (const signal of signals) process.off(signal, forward);
    }
  }
  console.log(`recorded ${tests.length} test files at ${commit}: ${destination}`);
}

function changes(top, commit) {
  const fields = splitZ(git(top, "diff", "--name-status", "-z", "--no-relative", "--find-renames", commit, "--"));
  const list = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++][0];
    const file = fields[i++];
    list.push({ status, file });
    if (status === "R" || status === "C") i++; // both statuses include a destination path
  }
  for (const file of splitZ(git(top, "ls-files", "--others", "--exclude-standard", "-z"))) list.push({ status: "?", file });
  return list;
}

function oldLines(top, commit, file) {
  const diff = git(top, "--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "-U0", commit, "--", file);
  return [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)].map(([, offset, count]) => {
    const start = Number(offset);
    const length = count === undefined ? 1 : Number(count);
    return [start, length === 0 ? start + 1 : start + length - 1];
  });
}

const intersects = (a, b) => a.some(([start, end]) => b.some(([lo, hi]) => start <= hi && lo <= end));

function pick(top, destination) {
  let map;
  try {
    map = JSON.parse(fs.readFileSync(destination, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    console.error(`no coverage map; run ${recordCommand}`);
    return 2;
  }
  const { tests } = nodeSuite(top);
  const current = new Set(tests);
  const picked = new Set();
  let all = false;
  const pickAll = (file, why) => {
    console.error(`picking all node tests: ${file} (${why})`);
    all = true;
  };
  for (const { status, file } of changes(top, map.commit)) {
    if (status === "D" || status === "R") pickAll(file, status === "D" ? "deleted" : "renamed");
    else if (current.has(file)) picked.add(file);
    else if (file.startsWith("extensions/core-adapter/test/")) pickAll(file, "test helper or fixture");
    else if (Object.hasOwn(map.files, file)) {
      const row = map.files[file];
      const lines = oldLines(top, map.commit, file);
      if (intersects(lines, row.child)) pickAll(file, "line executed in a child process");
      else for (const [test, covered] of Object.entries(row.tests)) {
        if (current.has(test) && intersects(lines, covered)) picked.add(test);
      }
    } else pickAll(file, "not in the coverage map");
  }
  const selected = all ? tests : tests.filter((file) => picked.has(file));
  for (const file of selected) console.log(file);
  console.log(`picked ${selected.length} of ${tests.length}; map ${map.commit} recorded ${map.recorded}`);
  return 0;
}

const [mode, ...rest] = process.argv.slice(2);
if (rest.length || (mode !== "record" && mode !== "pick")) {
  console.error("usage: node scripts/foreman_test_map.mjs record|pick");
  process.exitCode = 2;
} else {
  try {
    const top = fs.realpathSync.native(git(process.cwd(), "rev-parse", "--show-toplevel").trim());
    const common = git(top, "rev-parse", "--path-format=absolute", "--git-common-dir").trim();
    const key = createHash("sha256").update(repoKeyPath(common)).digest("hex");
    const dir = path.resolve(testStateDir(), "test-map");
    const destination = path.join(dir, `${key}.json`);
    if (mode === "record") {
      // A caller can close either output pipe. Keep draining the wrapper and running cleanup.
      for (const output of [process.stdout, process.stderr]) output.on("error", () => {});
      await record(top, destination, path.join(dir, `cov-${key}`));
    } else process.exitCode = pick(top, destination);
  } catch (e) {
    console.error(`foreman_test_map: ${e.message}`);
    process.exitCode = 1;
  }
}
