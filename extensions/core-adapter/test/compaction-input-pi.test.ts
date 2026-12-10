// T7 (Fix 2 of compact-size): pin against the INSTALLED Pi. pi-foreman edits `preparation.previousSummary` in place in
// `session_before_compact`; this only works while Pi summarizes the same preparation object it handed to the hook.
// A real AgentSession (pi-ai faux provider, the adapter loaded as extension) runs a manual compaction over a stored
// summary with two copies of the file lists: the summarizer request must hold the shrunk text, the stored summary exactly one list block.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import coreAdapter from "../index.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

process.env.PI_OFFLINE = "1";

const LISTS = "<read-files>\nold-read.ts\n</read-files>\n\n<modified-files>\nold-mod.ts\n</modified-files>";
const PREVIOUS = `## Goal\nsynthetic goal marker\n\n## Critical Context\n- copied by the model:\n\n${LISTS}\n\n## Next Steps\n- n\n\n${LISTS}`;

test("T7: Pi summarizes the preparation object the hook edited (previous summary shrunk, one file-list block stored)", async (t) => {
  const root = fs.realpathSync.native(mkTestTmp("pf-cipi-"));
  const cwd = path.join(root, "proj");
  // `void onForemanCompact` runs foreman_retro.py after the compaction and writes proj/.workflow/retro/<id>.md later:
  // wait (bounded) for that file before the folder is removed, so no late write recreates it.
  t.after(async () => {
    const dir = path.join(cwd, ".workflow", "retro");
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !(fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith(".md")))) await new Promise((res) => setTimeout(res, 100));
    await new Promise((res) => setTimeout(res, 200));
    rmTestTmp(root);
  });
  const agentDir = path.join(root, "agent");
  const fakeHome = path.join(root, "home");
  for (const d of [cwd, agentDir, fakeHome]) fs.mkdirSync(d, { recursive: true });
  const envKeys = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "PI_SUBAGENT_CHILD"] as const;
  const saved = envKeys.map((k) => process.env[k]);
  process.env.HOME = process.env.USERPROFILE = fakeHome;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_SUBAGENT_CHILD;
  t.after(() => envKeys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }));

  const core = createFauxCore({ provider: "fake", models: [{ id: "m1", reasoning: false }] });
  core.setResponses?.([1, 2, 3, 4, 5, 6].map((i) => fauxAssistantMessage(fauxText(i >= 5 ? "## Goal\nnew summary text" : `reply ${i}`))));
  const requests: string[] = [];
  const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerProvider("fake", {
    api: core.api as never,
    baseUrl: "http://127.0.0.1:1",
    apiKey: "k",
    models: core.models.map((m) => ({ id: m.id, name: m.id, api: m.api as never, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: false, contextWindow: 100000, maxTokens: 4000 })),
    streamSimple: ((model: unknown, context: { messages: { content: unknown }[] }, options: unknown) => {
      requests.push(JSON.stringify(context.messages));
      return (core.streamSimple as (...a: unknown[]) => unknown)(model, context, options);
    }) as never,
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 1 } } as never);
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [((pi: never) => coreAdapter(pi)) as never] });
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, model: modelRuntime.getModel("fake", "m1"), resourceLoader, sessionManager, settingsManager });
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" } as never);
    session.dispose?.();
  });
  await session.bindExtensions?.({});

  await session.prompt("first");
  await session.prompt("second");
  const keep = sessionManager.getBranch().find((e) => e.type === "message" && (e.message as { role: string }).role === "user" && JSON.stringify(e.message).includes("second"));
  assert.ok(keep);
  // a Pi-written compaction entry (details carry both lists) holding the model's copies of the lists besides Pi's own
  sessionManager.appendCompaction(PREVIOUS, keep.id, 10, { readFiles: ["old-read.ts"], modifiedFiles: ["old-mod.ts"] });
  await session.prompt("third");
  await session.prompt("fourth");
  const before = requests.length;
  await session.compact();

  const summarizer = requests.slice(before).join("\n");
  assert.ok(summarizer.includes("synthetic goal marker"), "the previous summary reached the summarizer");
  assert.equal((summarizer.match(/<read-files>/g) ?? []).length, 0, "the summarizer prompt holds no file-list block of the previous summary");
  assert.ok(summarizer.includes("## Next Steps"), "the rest of the previous summary is intact");
  const stored = sessionManager.getBranch().filter((e) => e.type === "compaction").pop() as unknown as { summary: string };
  assert.equal((stored.summary.match(/<read-files>/g) ?? []).length, 1, stored.summary);
  assert.equal((stored.summary.match(/<modified-files>/g) ?? []).length, 1, stored.summary);
  assert.ok(stored.summary.includes("old-read.ts") && stored.summary.includes("old-mod.ts"), "Pi carried the cumulative lists from the entry's details");
});
