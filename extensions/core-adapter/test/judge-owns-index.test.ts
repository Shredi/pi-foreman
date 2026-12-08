// index.ts judgeDanger: a judge call in a session that watches an own PR carries the SESSION OWNS block (and the system rule); a bare watch, no watch and a failing
// source give the request as it was.
import { test } from "node:test";
import assert from "node:assert/strict";
import { JUDGE_OWNS_LINE } from "../classifier.ts";
import { PRWATCH_ENTRY } from "../prwatch.ts";
import { r11Rig } from "./_r11rig.ts";

const config = { providers: { fake: { review: { model: "m" }, roles: { explorer: { model: "fake/e" }, builder: { model: "fake/b" }, reviewer: { model: "fake/r" } } } }, presence: { enabled: false } };
const REMOTE = "ssh host.example.net 'systemctl restart example'";
const CLEAR = JSON.stringify({ verdict: "clear", reason: "ok" });

function judge() {
  const calls: { system: string; user: string }[] = [];
  const registry = { find: () => ({ id: "m" }), getProviderAuthStatus: () => ({ configured: false }), complete: async (_m: unknown, req: { systemPrompt: string; messages: { content: string }[] }) => { calls.push({ system: req.systemPrompt, user: req.messages[0].content }); return { content: [{ type: "text", text: CLEAR }], stopReason: "stop", usage: { input: 1, output: 1 } }; } };
  return { calls, registry };
}

const watchEntry = (sessionId: string, flags: Record<string, boolean>) => ({
  type: "custom",
  customType: PRWATCH_ENTRY,
  data: {
    v: 2,
    piSessionId: sessionId,
    watches: [{ key: { host: "github.com", repo: "acme/app", n: 7 }, cwd: "/work", startedAt: 1, ...flags, state: { head: "a".repeat(40), failedIds: [], ci: "pending", mergeable: "", commentIds: [], updatedAt: "t0", noCi: 0, noCiHead: "", readyHead: "", last: "" } }],
  },
});

/** The fact lines (`- ...`) of the SESSION OWNS block of a request. */
const ownsBodyLines = (user: string): number => (user.match(/BEGIN DATA OWNS [0-9a-f]+\n([\s\S]*?)END DATA OWNS/)?.[1] ?? "").split("\n").filter((l) => l.startsWith("- ")).length;

for (const [name, flags, shown] of [["own watch", { own: true }, true], ["bare watch", {}, false]] as const) {
  test(`${name}: the judge request ${shown ? "carries" : "does not carry"} the SESSION OWNS block`, async (t) => {
    const j = judge();
    const sid = `owns-idx-${name.replace(" ", "-")}-${process.pid}`;
    const r = await r11Rig(t, {}, { ctx: { hasUI: false, modelRegistry: j.registry, sessionManager: { getSessionId: () => sid, getSessionFile: () => undefined, getEntries: () => [], getBranch: () => [watchEntry(sid, flags)] } }, config });
    await r.call("bash", { command: REMOTE });
    assert.equal(j.calls.length, 1);
    if (shown) {
      assert.match(j.calls[0]!.user, /BEGIN DATA OWNS [0-9a-f]+\n[\s\S]*github\.com acme\/app#7 head aaaaaaaaaaaa/);
      assert.ok(j.calls[0]!.system.endsWith(JUDGE_OWNS_LINE));
    } else {
      // D348: the main session's block always carries the harness command line tool line, and nothing else for a bare watch
      assert.doesNotMatch(j.calls[0]!.user, /acme\/app#7/);
      assert.equal(ownsBodyLines(j.calls[0]!.user), 1);
    }
  });
}

test("no watch and nothing recorded: the block holds only the harness command line tool line (D348)", async (t) => {
  const j = judge();
  const r = await r11Rig(t, {}, { ctx: { hasUI: false, modelRegistry: j.registry }, config });
  await r.call("bash", { command: REMOTE });
  assert.equal(j.calls.length, 1);
  assert.equal(ownsBodyLines(j.calls[0]!.user), 1);
  assert.ok(j.calls[0]!.system.endsWith(JUDGE_OWNS_LINE));
});
