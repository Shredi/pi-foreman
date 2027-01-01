// Real-Pi integration tests (D3 of context-slim): context_with_system caps compactionSummary messages before send
// while keeping the stored compaction entry full and every system message in place.
// Synthetic text only; no private data.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import coreAdapter from "../index.ts";
import { capSentSummary } from "../summaryshrink.ts";
import { SelfWarm } from "../selfwarm.ts";
import { subagentNoticeWrap, withoutHidden } from "../warmreplay.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

process.env.PI_OFFLINE = "1";
const DEFERRED_TOOL = "foreman_reports";

const [SUMMARY_WRAPPER_PREFIX, SUMMARY_WRAPPER_SUFFIX] = (() => {
  const token = "__PI_SUMMARY_SPLIT__";
  const llm = convertToLlm([{ role: "compactionSummary", summary: token, tokensBefore: 0, timestamp: 0 }]);
  const text = (llm[0] as { content: { text: string }[] }).content[0].text;
  const i = text.indexOf(token);
  return [text.slice(0, i), text.slice(i + token.length)] as const;
})();

function hugeSummary(tag: string): string {
  const mk = (prefix: string, n: number, pad = 90) =>
    Array.from({ length: n }, (_, i) => `- ${tag}-${prefix} ${String(i).padStart(4, "0")} ${"s".repeat(pad)}`).join("\n");
  const lists = `<read-files>\n${tag}-read.ts\n</read-files>\n\n<modified-files>\n${tag}-mod.ts\n</modified-files>`;
  return [
    `## Goal\n${mk("goal", 50)}`,
    `## Constraints & Preferences\n${mk("rule", 70)}`,
    `### Done\n${mk("done", 150)}`,
    `### In Progress\n${mk("wip", 100)}`,
    `### Blocked\n${mk("blk", 40)}`,
    `## Key Decisions\n${mk("dec", 80)}`,
    `## Next Steps\n${mk("nxt", 50)}`,
    `## Critical Context\n${mk("crit", 100)}`,
    lists,
    lists,
    "---",
    "",
    "**Turn Context (split turn):**",
    "",
    `## Original Request\n${mk("req", 30)}`,
    "",
    `## Progress So Far\n${mk("tprog", 30)}`,
    "",
    `## Context Needed to Continue\n${mk("tctx", 30)}`,
  ].join("\n\n");
}

type RecordedRequest = {
  systemPrompt?: string;
  messages: { role: string; content: unknown }[];
};

function messageText(m: { content: unknown }): string {
  if (typeof m.content === "string") return m.content;
  if (!Array.isArray(m.content)) return "";
  return m.content
    .filter((b): b is { type: string; text?: string } => !!b && typeof b === "object" && (b as { type?: unknown }).type === "text")
    .map((b) => b.text ?? "")
    .join("");
}

function findSummaryMsg(messages: { role: string; content: unknown }[]): { index: number; text: string; msg: { role: string; content: unknown } } {
  const index = messages.findIndex((m) => m.role === "user" && messageText(m).startsWith(SUMMARY_WRAPPER_PREFIX));
  assert.ok(index >= 0, "expected converted compactionSummary message in request");
  const msg = messages[index];
  const full = messageText(msg);
  assert.ok(full.endsWith(SUMMARY_WRAPPER_SUFFIX), "expected summary wrapper suffix");
  const text = full.slice(SUMMARY_WRAPPER_PREFIX.length, full.length - SUMMARY_WRAPPER_SUFFIX.length);
  return { index, text, msg };
}

interface RigOpts {
  child?: boolean;
  dedupeNotify?: boolean;
  midConvo?: boolean;
  sessionDir?: string;
  sessionFile?: string;
  root?: string;
  responses: string[];
  extraExtension?: (pi: ExtensionAPI) => void;
  adapter?: (pi: ExtensionAPI) => void;
  trace?: boolean;
  afterAdapter?: (pi: ExtensionAPI) => void;
  noticeWrap?: boolean;
}

async function openRig(t: { after(fn: () => unknown): void }, opts: RigOpts) {
  const ownRoot = !opts.root;
  const root = opts.root ?? fs.realpathSync.native(mkTestTmp("pf-scpi-"));
  const cwd = path.join(root, "proj");
  const fakeHome = path.join(root, "home");
  const agentDir = path.join(fakeHome, ".pi", "agent");
  for (const d of [cwd, fakeHome, agentDir]) fs.mkdirSync(d, { recursive: true });

  if (ownRoot) {
    t.after(async () => {
      if (!opts.child) {
        const dir = path.join(cwd, ".workflow", "retro");
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline && !(fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith(".md")))) {
          await new Promise((res) => setTimeout(res, 100));
        }
        await new Promise((res) => setTimeout(res, 200));
      }
      rmTestTmp(root);
    });
  }

  const traceDir = path.join(root, "trace");
  if (opts.dedupeNotify !== undefined || opts.trace) {
    fs.writeFileSync(path.join(agentDir, "foreman.json"), JSON.stringify({
      ...(opts.dedupeNotify === undefined ? {} : {
        ceremony: { dedupeNotify: opts.dedupeNotify },
        tools: { deferred: [DEFERRED_TOOL] },
      }),
      ...(opts.trace ? { trace: { enabled: true, dir: traceDir } } : {}),
    }));
  }

  const envKeys = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "PI_SUBAGENT_CHILD"] as const;
  const savedEnv = envKeys.map((k) => process.env[k]);
  process.env.HOME = process.env.USERPROFILE = fakeHome;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  if (opts.child) process.env.PI_SUBAGENT_CHILD = "1";
  else delete process.env.PI_SUBAGENT_CHILD;
  const captures: unknown[][] = [];
  const origCapture = Object.getOwnPropertyDescriptor(SelfWarm.prototype, "capture")!.value as typeof SelfWarm.prototype.capture;
  SelfWarm.prototype.capture = function (this: SelfWarm, messages: unknown[]) {
    captures.push(structuredClone(messages));
    return origCapture.call(this, messages);
  };
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    SelfWarm.prototype.capture = origCapture;
    envKeys.forEach((k, i) => {
      if (savedEnv[i] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[i];
    });
  };
  let disposeSession = async () => { restore(); };
  t.after(() => disposeSession());

  const core = createFauxCore({ provider: "fake", models: [{ id: "m1", reasoning: false }] });
  const setResponses = (...responses: string[]) => core.setResponses?.(responses.map((r) => fauxAssistantMessage(fauxText(r))));
  setResponses(...opts.responses);
  const requests: RecordedRequest[] = [];
  const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerProvider("fake", {
    api: core.api as never,
    baseUrl: "http://127.0.0.1:1",
    apiKey: "k",
    models: core.models.map((m) => ({
      id: m.id,
      name: m.id,
      api: m.api as never,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 100000,
      maxTokens: 4000,
      ...(opts.midConvo ? { compat: { supportsMidConvoSystemMessages: true } } : {}),
    })),
    streamSimple: ((model: unknown, context: { systemPrompt?: string; messages: { role: string; content: unknown }[] }, options: unknown) => {
      requests.push(structuredClone({ systemPrompt: context.systemPrompt, messages: context.messages }));
      return (core.streamSimple as (...a: unknown[]) => unknown)(model, context, options);
    }) as never,
  });

  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 1 } } as never);
  const extensionFactories = [opts.extraExtension, opts.adapter ?? coreAdapter, opts.afterAdapter].filter((factory) => factory !== undefined);
  if (opts.noticeWrap) extensionFactories.push((pi) => {
    // Reproduce pi-subagents' downstream hook, without starting its session/process machinery.
    pi.on("context_with_system", (event) => ({ messages: subagentNoticeWrap(event.messages) as typeof event.messages }));
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories,
  });
  await resourceLoader.reload();

  const sessionManager = opts.sessionFile
    ? SessionManager.open(opts.sessionFile, opts.sessionDir)
    : opts.sessionDir
      ? SessionManager.create(cwd, opts.sessionDir)
      : SessionManager.inMemory(cwd);

  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: modelRuntime.getModel("fake", "m1"),
    resourceLoader,
    sessionManager,
    settingsManager,
  });
  let disposed = false;
  disposeSession = async () => {
    if (disposed) return;
    disposed = true;
    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" } as never);
      session.dispose?.();
    } finally {
      restore();
    }
  };
  await session.bindExtensions?.({});

  return { root, cwd, fakeHome, agentDir, session, sessionManager, requests, captures, disposeSession, setResponses, traceDir };
}

test("(a, c, e): request holds capped summary while stored compaction entry stays full; two requests in one epoch send identical bytes; second compaction capped too", async (t) => {
  const s1 = hugeSummary("E1");
  const s2 = hugeSummary("E2");
  const rig = await openRig(t, { responses: ["r1", "r2"] });

  await rig.session.prompt("turn 1");
  await rig.session.prompt("turn 2");
  rig.setResponses(s1, "## Original Request\nFirst turn prefix");
  await rig.session.compact();
  rig.setResponses("r3", "r4", "r5");

  const stored1 = rig.sessionManager.getBranch().filter((e) => e.type === "compaction").pop() as unknown as { summary: string };
  assert.ok(stored1.summary.startsWith(s1), "stored summary 1 keeps full uncapped text");
  assert.ok(stored1.summary.length > 45_000, `stored summary 1 length ${stored1.summary.length}`);

  const storedSummary1 = stored1.summary;
  const beforeReq1 = rig.requests.length;
  await rig.session.prompt("turn 3");
  const req1 = rig.requests[beforeReq1];
  const sum1 = findSummaryMsg(req1.messages);
  assert.equal(sum1.text, capSentSummary(stored1.summary));
  assert.ok(sum1.text.length <= 36_000);
  assert.doesNotMatch(sum1.text, /<(read|modified)-files>/);
  assert.equal(stored1.summary, storedSummary1);

  // (c) second request in same epoch sends byte-identical prefix
  const beforeReq2 = rig.requests.length;
  await rig.session.prompt("turn 4");
  const req2 = rig.requests[beforeReq2];
  assert.equal(JSON.stringify(req2.messages.slice(0, req1.messages.length)), JSON.stringify(req1.messages));

  // (e) second compaction produces another huge summary; stored entry stays full, next request is capped
  await rig.session.prompt("turn 5");
  rig.setResponses(s2, "## Original Request\nSecond turn prefix");
  await rig.session.compact();
  rig.setResponses("r6");
  const stored2 = rig.sessionManager.getBranch().filter((e) => e.type === "compaction").pop() as unknown as { summary: string };
  assert.ok(stored2.summary.startsWith(s2), `stored summary 2 starts with ${stored2.summary.slice(0, 100)}`);
  assert.ok(stored2.summary.length > 45_000);

  const beforeReq3 = rig.requests.length;
  await rig.session.prompt("turn 6");
  const req3 = rig.requests[beforeReq3];
  const sum2 = findSummaryMsg(req3.messages);
  assert.equal(sum2.text, capSentSummary(stored2.summary));
  assert.ok(sum2.text.length <= 36_000);
});

test("(b): system messages stay in place with mid-session section (keepSection/alignSections path and midConvo path)", async (t) => {
  const s = hugeSummary("B1");
  await t.test("keepSection and alignSections", async (t) => {
    let turn = 0;
    const rig = await openRig(t, {
      midConvo: false,
      responses: ["r1", "r2", s, "r3", "r4"],
      extraExtension: (pi) => {
        pi.on("before_agent_start", (ev) => {
          turn++;
          if (turn >= 3) ev.systemPromptOptions.sections["test-mid"] = "mid section payload";
        });
      },
    });
    await rig.session.prompt("p1");
    await rig.session.prompt("p2");
    await rig.session.compact();
    const before = rig.requests.length;
    await rig.session.prompt("p3");
    const req = rig.requests[before];
    assert.equal(req.messages[0].role, "system");
    assert.ok(getSystemMessageText(req.messages[0] as never).includes("mid section payload"), "mid-session section aligned into system head");
    const sum = findSummaryMsg(req.messages);
    assert.ok(sum.text.length <= 36_000, `midConvo=false summary length ${sum.text.length}`);
    assert.doesNotMatch(sum.text, /<(read|modified)-files>/);
    assert.equal(sum.text, capSentSummary((rig.sessionManager.getBranch().filter((e) => e.type === "compaction").pop() as unknown as { summary: string }).summary));
  });

  await t.test("mid-conversation provider keeps the system patch in place", async (t) => {
    let turn = 0;
    let beforeAdapter: readonly unknown[] = [];
    let afterAdapter: readonly unknown[] = [];
    const rig = await openRig(t, {
      midConvo: true,
      responses: ["r1", "r2", s, "r3", "r4"],
      extraExtension: (pi) => {
        pi.on("before_agent_start", (ev) => {
          turn++;
          if (turn >= 3) ev.systemPromptOptions.sections["test-mid"] = "mid convo section";
        });
        pi.on("context_with_system", (ev) => { beforeAdapter = ev.messages.slice(); });
      },
      afterAdapter: (pi) => {
        pi.on("context_with_system", (ev) => { afterAdapter = ev.messages.slice(); });
      },
    });
    await rig.session.prompt("p1");
    await rig.session.prompt("p2");
    await rig.session.compact();
    const before = rig.requests.length;
    await rig.session.prompt("p3");
    const req = rig.requests[before];
    const sysIndices = req.messages.map((m, i) => (m.role === "system" ? i : -1)).filter((i) => i >= 0);
    const sum = findSummaryMsg(req.messages);
    assert.equal(sysIndices[0], 0);
    const patchIndex = sysIndices.find((i) => getSystemMessageText(req.messages[i] as never).includes("mid convo section"));
    assert.ok(patchIndex !== undefined && patchIndex > sum.index, "system patch must remain after the summary");
    assert.equal(afterAdapter.length, beforeAdapter.length);
    for (let i = 0; i < beforeAdapter.length; i++) {
      if (i === sum.index) assert.notEqual(afterAdapter[i], beforeAdapter[i], "summary replaced in the outgoing copy");
      else assert.equal(afterAdapter[i], beforeAdapter[i], `message ${i} stays the same object`);
    }
    assert.ok(sum.text.length <= 36_000, `midConvo=true summary length ${sum.text.length}`);
    assert.doesNotMatch(sum.text, /<(read|modified)-files>/);
    assert.equal(sum.text, capSentSummary((rig.sessionManager.getBranch().filter((e) => e.type === "compaction").pop() as unknown as { summary: string }).summary));
    const next = rig.requests.length;
    await rig.session.prompt("p4");
    assert.equal(JSON.stringify(rig.requests[next].messages.slice(0, req.messages.length)), JSON.stringify(req.messages));
  });
});

test("(d): resume and reload send identical capped summary bytes while file entry stays full", async (t) => {
  const s = hugeSummary("D");
  const root = fs.realpathSync.native(mkTestTmp("pf-scpi-d-"));
  const sessionDir = path.join(root, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  t.after(async () => {
    const dir = path.join(root, "proj", ".workflow", "retro");
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !(fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith(".md")))) {
      await new Promise((res) => setTimeout(res, 100));
    }
    await new Promise((res) => setTimeout(res, 200));
    rmTestTmp(root);
  });

  const rig1 = await openRig(t, { root, sessionDir, responses: ["r1", "r2", s, "r3", "r4"] });
  await rig1.session.prompt("p1");
  await rig1.session.prompt("p2");
  await rig1.session.compact();
  const sessionFile = rig1.sessionManager.getSessionFile();
  assert.ok(sessionFile);

  const readCompactionLine = () => {
    const line = fs.readFileSync(sessionFile, "utf8").split("\n").findLast((l) =>
      l.trim() !== "" && (JSON.parse(l) as { type?: string }).type === "compaction");
    assert.ok(line, "compaction persisted in the fixture session file");
    return line;
  };
  const storedLine = readCompactionLine();
  const storedRaw = (JSON.parse(storedLine) as { summary: string }).summary;
  assert.ok(storedRaw.startsWith(s));

  const idx1 = rig1.requests.length;
  await rig1.session.prompt("p3");
  const sumBefore = findSummaryMsg(rig1.requests[idx1].messages);
  const capped = capSentSummary(storedRaw);
  assert.ok(capped.length <= 36_000, `capped summary length ${capped.length}`);
  assert.doesNotMatch(sumBefore.text, /<(read|modified)-files>/);
  assert.equal(sumBefore.text, `${capped}\n${expectedSessionFileLine(sessionFile)}`);
  assert.equal(readCompactionLine(), storedLine, "the first outgoing request leaves the full persisted entry untouched");

  // Reload in place
  await rig1.session.reload();
  const idxReload = rig1.requests.length;
  await rig1.session.prompt("p4");
  const sumReload = findSummaryMsg(rig1.requests[idxReload].messages);
  assert.equal(JSON.stringify(sumReload.msg), JSON.stringify(sumBefore.msg));
  assert.equal(readCompactionLine(), storedLine);

  await rig1.disposeSession();

  // Resume from file in a brand-new session
  const rig2 = await openRig(t, { root, sessionDir, sessionFile, responses: ["r5"] });
  const idxResume = rig2.requests.length;
  await rig2.session.prompt("p5");
  const sumResume = findSummaryMsg(rig2.requests[idxResume].messages);
  assert.equal(JSON.stringify(sumResume.msg), JSON.stringify(sumBefore.msg));
  assert.equal(readCompactionLine(), storedLine);
});

function expectedSessionFileLine(file: string): string {
  return `- (pi-foreman) Session file: ${file}. It holds the full summary (its last entry of type "compaction") and the earlier messages word for word, with the task or brief this session read.`;
}

test("persistent main and child requests name their session file without changing the stored summary", async (t) => {
  for (const child of [false, true]) {
    const sessionDir = mkTestTmp("pf-scpi-sessions-");
    try {
      await t.test(child ? "child" : "main", async (t) => {
        const source = hugeSummary("FILE");
        const rig = await openRig(t, { child, sessionDir, ...(child ? {} : { dedupeNotify: true }), responses: ["r1", "r2", source, "r3", "r4"] });
        await rig.session.prompt("p1");
        await rig.session.prompt("p2");
        await rig.session.compact();
        const stored = rig.sessionManager.getBranch().findLast((e) => e.type === "compaction");
        assert.ok(stored && stored.summary.startsWith(source));
        const raw = stored.summary;
        const file = rig.sessionManager.getSessionFile();
        assert.ok(file && fs.existsSync(file));
        const line = expectedSessionFileLine(file);
        const reqIndex = rig.requests.length;
        const capIndex = rig.captures.length;
        await rig.session.prompt("p3");
        await rig.session.prompt("p4");
        for (const i of [0, 1]) {
          const req = rig.requests[reqIndex + i];
          assert.equal(findSummaryMsg(req.messages).text, `${capSentSummary(raw)}\n${line}`);
          const capture = rig.captures[capIndex + i];
          assert.ok(capture);
          const replay = convertToLlm(withoutHidden(capture, child ? [] : [DEFERRED_TOOL]) as never);
          assert.ok(JSON.stringify(replay) === JSON.stringify(req.messages), "warm replay messages match the full recorded request");
        }
        const first = rig.requests[reqIndex].messages;
        assert.equal(JSON.stringify(rig.requests[reqIndex + 1].messages.slice(0, first.length)), JSON.stringify(first));
        assert.equal(stored.summary, raw);
        assert.ok(!stored.summary.includes(line));
      });
    } finally {
      rmTestTmp(sessionDir);
    }
  }
});

test("(f): child session caps recorded request and warm capture equals it", async (t) => {
  const s = hugeSummary("CHILD");
  const rig = await openRig(t, { child: true, responses: ["r1", "r2", s, "r3"] });
  await rig.session.prompt("p1");
  await rig.session.prompt("p2");
  await rig.session.compact();

  const stored = rig.sessionManager.getBranch().filter((e) => e.type === "compaction").pop() as unknown as { summary: string };
  assert.ok(stored.summary.startsWith(s));

  const beforeReq = rig.requests.length;
  const beforeCap = rig.captures.length;
  await rig.session.prompt("p3");

  const req = rig.requests[beforeReq];
  const cap = rig.captures[beforeCap];
  assert.ok(cap, "child selfWarm.capture was called");
  const sum = findSummaryMsg(req.messages);
  assert.ok(sum.text.length <= 36_000, `child summary length ${sum.text.length}`);
  assert.doesNotMatch(sum.text, /<(read|modified)-files>/);
  assert.equal(sum.text, capSentSummary(stored.summary));
  assert.equal(JSON.stringify(convertToLlm(cap as never)), JSON.stringify(req.messages));
});

const source = [
  "### In Progress", "- work", "### Blocked", "- waiting", "## Next Steps", "- continue",
  "---", "", "**Turn Context (split turn):**", "", "## Original Request", "- do work",
  "## Progress So Far", "- started", "## Context Needed to Continue", "- context",
].join("\r\n");
const normalized = source.replaceAll("\r\n", "\n");
const tailHeading = "## Context Needed to Continue";
const crowdedTail = source.replace(tailHeading, `${Array.from({ length: 5 }, (_, i) => `### Extra ${i}\n${"x".repeat(1700)}`).join("\n")}\n${tailHeading}`);
// The unclosed fence in the list item ends with its container, before the dedented heading.
// The cap's line scanner doesn't track that container, so it swallows Next Steps in an oversized unit.
const fenceInList = `## Goal\n- item\n  ~~~\n  ${"x".repeat(3100)}\n## Next Steps\n- continue\n~~~`;
for (const [name, reason, original, broken] of [
  ["protected_headings", "protected_headings", source, normalized.replace("## Next Steps\n- continue", "  ```\n## Next Steps\n- continue\n  ```")],
  ["fences_balanced", "fences_balanced", `${source}\r\n## Notes`, `${normalized}\n## Notes\n  ~~~md\ncode`],
  ["table_delimiter", "table_delimiter", `${source}\r\n## Notes`, `${normalized}\n## Notes\n- results\n  | Name | Value |\n  | A | B |`],
  ["size_limit", "size_limit", source, `${normalized}\n${"x".repeat(36_000)}`],
  ["lost tail heading", "protected_headings", crowdedTail, null],
  ["fence matcher fooled by a list container", "protected_headings", fenceInList, null],
] as const) {
  test(`fallback sends the original summary and writes one trace event: ${name}`, async (t) => {
    // Inject only the cap result; Pi runs the real hook, converter, trace writer and request path.
    const deps = { capSentSummary: () => broken ?? "" };
    const rig = await openRig(t, {
      child: true,
      trace: true,
      responses: ["r1", "r2", original, "r3"],
      ...(broken === null ? {} : { adapter: (pi: ExtensionAPI) => coreAdapter(pi, deps) }),
    });
    await rig.session.prompt("p1");
    await rig.session.prompt("p2");
    await rig.session.compact();
    const stored = rig.sessionManager.getBranch().filter((e) => e.type === "compaction").pop() as unknown as { summary: string };
    assert.ok(stored.summary.startsWith(original));
    const before = rig.requests.length;
    const beforeCapture = rig.captures.length;
    await rig.session.prompt("p3");
    const sent = findSummaryMsg(rig.requests[before].messages).text;
    assert.ok(sent === stored.summary, "request must send the uncapped summary byte-for-byte");
    const replay = convertToLlm(rig.captures[beforeCapture] as never);
    assert.ok(findSummaryMsg(replay).text === sent, "warm capture must use the same uncapped summary");
    const traces = fs.readdirSync(rig.traceDir).flatMap((file) =>
      fs.readFileSync(path.join(rig.traceDir, file), "utf8").trimEnd().split("\n")
        .map((line) => JSON.parse(line) as { event: string; reason?: string }));
    assert.deepEqual(traces.filter((r) => r.event === "summary_cap_fallback").map((r) => r.reason),
      [reason]);
  });
}

test("(g): ceremony.dedupeNotify on and off (user config under fake home) both cap request and warm capture equals request", async (t) => {
  for (const dedupeNotify of [true, false]) {
    const s = hugeSummary(`DEDUPE-${dedupeNotify}`);
    await t.test(`dedupeNotify=${dedupeNotify}`, async (t) => {
      let turn = 0;
      const rig = await openRig(t, {
        dedupeNotify,
        noticeWrap: true,
        responses: ["r1", "r2", s, "r3"],
        extraExtension(pi) {
          const notice = { message: {
            customType: "subagent_control_notice", content: "synthetic duplicate notice", display: false,
            details: { event: { runId: "synthetic-run", toolCallId: "synthetic-call" } },
          } };
          pi.on("before_agent_start", () => ++turn === 3 ? notice : undefined);
          pi.on("before_agent_start", () => turn === 3 ? notice : undefined);
        },
      });

      await rig.session.prompt("p1");
      await rig.session.prompt("p2");
      await rig.session.compact();
      const stored = rig.sessionManager.getBranch().filter((e) => e.type === "compaction").pop() as unknown as { summary: string };

      const beforeReq = rig.requests.length;
      const beforeCap = rig.captures.length;
      await rig.session.prompt("p3");

      const req = rig.requests[beforeReq];
      const cap = rig.captures[beforeCap];
      assert.ok(cap, `selfWarm.capture called (dedupeNotify=${dedupeNotify})`);
      const sum = findSummaryMsg(req.messages);
      assert.ok(sum.text.length <= 36_000, `dedupeNotify=${dedupeNotify} summary length ${sum.text.length}`);
      assert.doesNotMatch(sum.text, /<(read|modified)-files>/);
      assert.equal(sum.text, capSentSummary(stored.summary));
      assert.equal(req.messages.filter((m) => messageText(m).includes("synthetic duplicate notice")).length, dedupeNotify ? 1 : 2);
      // Self-warm makes the same hidden-declarations projection that Pi applies after the hook.
      const replay = convertToLlm(withoutHidden(cap, [DEFERRED_TOOL]) as never);
      assert.ok(JSON.stringify(replay) === JSON.stringify(req.messages), "warm replay messages match the full recorded request");
    });
  }
});
