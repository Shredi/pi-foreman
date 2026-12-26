// pr_create and the `## Reviews` block (gitpack.ts, prbody.ts): the body the host op receives has the block of the newest PASS on the head; no PASS, no change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import * as os from "node:os";
import * as path from "node:path";
import { registerPrPack } from "../gitpack.ts";
import type { PrPackSession } from "../gitpack.ts";
import { PrWatches } from "../prwatch.ts";
import { BODY_MAX_BYTES, REVIEWS_CLOSE, REVIEWS_OPEN, bodyWithReviews, mergeReviewsBlock, reviewFactsFor, reviewsBlock, reviewsLine } from "../prbody.ts";
import type { ReviewRecord } from "../reviews.ts";
import type { Spawner } from "../spawn.ts";
import { baseFloorEnv } from "../gate.ts";

type Tool = { name: string; execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; isError?: boolean }> };
const URL = "https://ghe.example.com/acme/app/pull/12";
const out = (o: Record<string, unknown>) => ({ code: 0, stdout: JSON.stringify(o) + "\n", stderr: "", timedOut: false });
const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-prbody-")));
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=n", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: repo });
const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
test.after(() => fs.rmSync(repo, { recursive: true, force: true }));

const prePass = (extra: Partial<ReviewRecord> = {}): ReviewRecord => ({ role: "reviewer", verdict: "pass", head: HEAD, kind: "code", occasion: "pre-pr", run: "run-9", suites: [{ command: "npm test", result: "pass" }], ...extra });

function setup(records: ReviewRecord[], scratchDir?: string) {
  const tools = new Map<string, Tool>();
  const bodies: unknown[] = [];
  const calls: { op: string; args: Record<string, unknown> }[] = [];
  const spawner: Spawner = async (_c, _a, opt) => {
    const req = JSON.parse(opt.input ?? "{}") as { op: string; args: Record<string, unknown> };
    calls.push(req);
    bodies.push(req.args.body);
    return out({ ok: true, action: "pr_create", number: 12, url: URL, head: "feat", base: "main" });
  };
  const watches = new PrWatches({ storeEntry: () => ({ kind: "waiting" }), githubHosts: () => ({ hosts: ["ghe.example.com"] }), send: () => {}, idle: () => true, trace: () => {}, intervalMs: () => 60_000, now: () => 0, timers: { set: () => 1, clear: () => {} } });
  const session: PrPackSession = {
    python: "/py", isChild: false, packOn: true, config: { prHost: "auto" }, gateOn: false, reviewed: async () => [], records: async () => records, watches, trace: () => {},
    tracker: { hostAllowed: async () => true, repoFor: async () => ({ host: "ghe.example.com", repo: "acme/app" }) },
    track: async () => "added", githubHosts: () => ({ hosts: ["ghe.example.com"] }),
    bodyFileContext: () => scratchDir ? { scratchDir, env: baseFloorEnv(repo) } : null,
  };
  registerPrPack({ registerTool: (t: unknown) => void tools.set((t as Tool).name, t as Tool) } as never, { isChild: false, session: async () => session, script: "/s.py", spawner, env: () => ({}), pushRefusal: async () => null });
  const call = (params: Record<string, unknown>) => {
    const tool = tools.get("pr_create")!;
    const input = validateToolArguments(tool as never, { type: "toolCall", id: "id", name: tool.name, arguments: { title: "T", ...params } });
    return tool.execute("id", input, undefined, undefined, { cwd: repo });
  };
  const create = (body: string) => call({ body });
  return { create, call, calls, bodies, watches };
}

test("a PASS on the head: the body gets the block appended, the lines before it untouched, and the watch is seeded", async () => {
  const x = setup([prePass()]);
  const r = await x.create("## Summary\n\nDid it.");
  assert.equal(x.bodies[0], `## Summary\n\nDid it.\n\n## Reviews\n\n${reviewsBlock(reviewFactsFor([prePass()], HEAD)!)}\n`);
  assert.match(String(x.bodies[0]), /Pre-pr review: PASS on [0-9a-f]{7} \(run run-9; suites: `npm test` \(pass\)\)/);
  assert.deepEqual(x.watches.records()[0].bodyMark, { head: HEAD, run: "run-9" });
  assert.equal(x.watches.records()[0].opened, true);
  assert.match(r.content[0].text, /`## Reviews` line/);
});

test("the markers already in the body: only the text between them is replaced", async () => {
  const x = setup([prePass()]);
  await x.create(`before\n${REVIEWS_OPEN}\nold\n${REVIEWS_CLOSE}\nafter`);
  const body = String(x.bodies[0]);
  assert.ok(body.startsWith("before\n" + REVIEWS_OPEN + "\nPre-pr review: PASS"));
  assert.ok(body.endsWith(REVIEWS_CLOSE + "\nafter"));
  assert.equal(body.includes("old"), false);
});

test("no PASS on the head: the body is sent unchanged and no pair is seeded", async () => {
  for (const records of [[], [prePass({ verdict: "fail" })], [prePass({ head: "f".repeat(40) })], [prePass(), prePass({ verdict: "fail", run: "run-10" })], [prePass({ kind: "plan" })]]) {
    const x = setup(records);
    await x.create("plain body");
    assert.equal(x.bodies[0], "plain body");
    assert.equal(x.watches.records()[0].bodyMark, undefined);
  }
});

test("a body that would pass the cap with the block is sent unchanged and the result says so", async () => {
  const x = setup([prePass()]);
  const big = "x".repeat(BODY_MAX_BYTES - 10);
  const r = await x.create(big);
  assert.equal(x.bodies[0], big);
  assert.match(r.content[0].text, /not written: the body with it would be over 65536 bytes/);
});

test("bodyFile: reads UTF-8 before merging Reviews and sends only the body to the host", async () => {
  const scratch = fs.mkdtempSync(path.join(repo, "drafts-"));
  const file = path.join(scratch, "pr.md");
  const body = "## Summary\n\nGrüße";
  fs.writeFileSync(file, body);
  const x = setup([prePass()], scratch);
  await x.call({ bodyFile: path.relative(repo, file) });
  assert.equal(x.calls[0]?.args.body, `${body}\n\n## Reviews\n\n${reviewsBlock(reviewFactsFor([prePass()], HEAD)!)}\n`);
  assert.equal(Object.hasOwn(x.calls[0].args, "bodyFile"), false);
});

test("bodyFile: a link to a harmless file inside scratch is read", async (t) => {
  const scratch = fs.mkdtempSync(path.join(repo, "drafts-"));
  fs.writeFileSync(path.join(scratch, "real.md"), "text");
  const file = path.join(scratch, "pr.md");
  try {
    fs.symlinkSync(path.join(scratch, "real.md"), file, "file");
  } catch {
    return t.skip("this system refuses file links");
  }
  const x = setup([], scratch);
  await x.call({ bodyFile: file });
  assert.equal(x.calls[0]?.args.body, "text");
});

test("bodyFile: exactly 65536 UTF-8 bytes are accepted", async () => {
  const scratch = fs.mkdtempSync(path.join(repo, "drafts-"));
  const file = path.join(scratch, "pr.md");
  const body = "é".repeat(BODY_MAX_BYTES / 2);
  fs.writeFileSync(file, body);
  const x = setup([], scratch);
  await x.call({ bodyFile: file });
  assert.equal(x.calls[0]?.args.body, body);
});

for (const { name, pattern, forceEperm } of ([
  ["outside scratch", /inside.*scratch/],
  ["symlink to outside scratch", /inside.*scratch/],
  ["symlink to a protected file in scratch", /secret-path/],
  ["protected name in scratch", /secret-path/],
  ["protected symlink name with a safe target", /secret-path/],
  ["directory", /regular file/],
  ["oversized", /65536 bytes/],
  ["invalid UTF-8", /valid UTF-8/],
  ["missing file", /bodyFile.*(?:read|exist)/],
  ["both arguments", /exactly one.*body.*bodyFile/],
  ["neither argument", /exactly one.*body.*bodyFile/],
  ["disabled scratch", /scratch.*disabled/],
] as const).flatMap(([name, pattern]) => (name.includes("symlink") ? [false, true] : [false]).map((forceEperm) => ({ name, pattern, forceEperm })))) {
  test(`bodyFile: refuses ${name} without a host call${forceEperm ? " (forced symlink EPERM)" : ""}`, async (t) => {
    const scratch = fs.mkdtempSync(path.join(repo, "drafts-"));
    const outside = path.join(repo, "outside.md");
    const protectedFile = path.join(scratch, ".env");
    const draft = path.join(scratch, "pr.md");
    fs.writeFileSync(outside, "fixture");
    if (name !== "protected symlink name with a safe target") fs.writeFileSync(protectedFile, "fixture");
    if (name === "oversized") fs.writeFileSync(draft, "é".repeat(BODY_MAX_BYTES / 2) + "x");
    else if (name === "invalid UTF-8") fs.writeFileSync(draft, Buffer.from([0xc3, 0x28]));
    else if (name !== "missing file" && !name.startsWith("symlink to ")) fs.writeFileSync(draft, "fixture");
    const link = name === "protected symlink name with a safe target" ? [protectedFile, draft] as const
      : name === "symlink to outside scratch" ? [draft, outside] as const
      : name === "symlink to a protected file in scratch" ? [draft, protectedFile] as const : null;
    let simulated = false;
    const symlink = forceEperm ? t.mock.method(fs, "symlinkSync", () => {
      throw Object.assign(new Error("injected symlink EPERM"), { code: "EPERM" });
    }) : undefined;
    try {
      if (link) fs.symlinkSync(link[1], link[0], "file");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e;
      simulated = true;
    } finally {
      symlink?.mock.restore();
    }
    if (forceEperm) {
      assert.equal(symlink?.mock.callCount(), 1);
      assert.ok(simulated);
    }
    const native = fs.realpathSync.native;
    const resolved = simulated && link ? native(link[1]) : undefined;
    // Only simulate resolving the link: the tool still checks the real fixture target itself.
    const resolveLink = resolved && link ? t.mock.method(fs.realpathSync, "native", (p: fs.PathLike, ...args: unknown[]) =>
      p === link[0] ? resolved : Reflect.apply(native, fs.realpathSync, [p, ...args])) : undefined;
    // On Windows a fixture path can use a short temp-directory name while the tool opens its native realpath.
    const realPathOrGiven = (p: string) => {
      try { return fs.realpathSync.native(p); } catch { return p; }
    };
    const paths = new Set([outside, protectedFile, draft, scratch].map(realPathOrGiven));
    const open = fs.openSync;
    const readFile = fs.readFileSync;
    const reads = new Set<string>();
    const noteRead = (p: unknown) => {
      const real = realPathOrGiven(String(p));
      if (paths.has(real)) reads.add(real);
    };
    const openSpy = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
      noteRead(args[0]);
      return open(...args);
    });
    const readSpy = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFile>) => {
      noteRead(args[0]);
      return readFile(...args);
    });
    syncBuiltinESMExports();
    try {
      const x = setup([], name === "disabled scratch" ? undefined : scratch);
      const bodyFile = name === "outside scratch" ? outside : name.startsWith("protected") ? protectedFile : name === "directory" ? scratch : draft;
      const params = name === "neither argument" ? {} : { bodyFile, ...(name === "both arguments" ? { body: "inline" } : {}) };
      const result = await x.call(params);
      assert.deepEqual(x.calls, [], "no host call");
      assert.deepEqual([...reads], name === "invalid UTF-8" ? [realPathOrGiven(draft)] : []);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, pattern);
    } finally {
      readSpy.mock.restore();
      openSpy.mock.restore();
      resolveLink?.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test("the unit pieces: line forms, merge and cap", () => {
  assert.equal(reviewsLine({ head: HEAD, occasion: "pre-pr", run: "r" }), `Pre-pr review: PASS on ${HEAD.slice(0, 7)} (run r; suites: none named)`);
  assert.equal(reviewsLine({ head: HEAD, occasion: "item" }), `Review: PASS (item) on ${HEAD.slice(0, 7)}`);
  assert.equal(reviewsLine({ head: HEAD, run: "bad run<!--" }), `Review: PASS on ${HEAD.slice(0, 7)}`);
  assert.equal(mergeReviewsBlock("", "B"), "## Reviews\n\nB\n");
  assert.deepEqual(bodyWithReviews("b", null), { body: "b", written: false, capped: false });
  assert.equal(bodyWithReviews("b", { head: HEAD }).written, true);
});
