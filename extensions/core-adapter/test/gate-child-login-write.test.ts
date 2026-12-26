// A child's write to a target the gate cannot read keeps its fixed refusal when a secret name or a cut list on the line adds the label `danger-login-file`: the parent is not asked.
// Real tool_call handler, a fake judge and a parent that allows every ask; no command is executed.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { gateLogFile } from "../gatelog.ts";
import { BINDINGS_ENV, BINDING_NS } from "../usage.ts";
import { r11Rig, RIG_PERMISSIONS, type Block } from "./_r11rig.ts";
import { trackedTmp } from "./_tmpbase.ts";

type Role = "builder" | "reviewer";
const ROLES: Role[] = ["builder", "reviewer"];
const LIST = `{a,${Array.from({ length: 62 }, (_, i) => `n${i}`).join(",")},b}`;
/** Each carries a write label and `danger-login-file`; the last three also the `danger-unknown-program` the same words give when they are read as a command behind the program. */
const WRITES = [
  'touch "$X/my dir/.env"', 'rm "$X/fix a/.env"', `touch ${LIST}`,
  'dd if=notes.md of="$X/fix a/.env"', `dd if=notes.md of=${LIST}`, 'chmod -R 700 "$X/my dir/.env"',
];
const UNREADABLE = /denied \(danger-write-outside\): this write goes to a target the gate cannot read.*fixture judge reason.*Nobody is asked/s;
const owner = (cls: string) => ({ verdict: "owner", class: cls, reason: "fixture judge reason" });

/** A judge clear that cites the owner's allow sentence A1. */
const CITED = { verdict: "clear", reason: "ok", sentence: "A1", lifts: "outside-write" };

async function rig(t: TestContext, role: Role, reply: object, allow?: string[]) {
  const askDir = trackedTmp("pf-login-write-ask-");
  const saved = { binding: process.env[BINDINGS_ENV], exitCode: process.exitCode };
  process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "parent-s", role, launchId: "L1", kind: "first", workspace: "", askDir } });
  t.after(() => {
    if (saved.binding === undefined) delete process.env[BINDINGS_ENV];
    else process.env[BINDINGS_ENV] = saved.binding;
    process.exitCode = saved.exitCode ?? 0;
  });
  const state = { reply, judged: 0 };
  const modelRegistry = {
    find: () => ({ id: "m" }),
    getProviderAuthStatus: () => ({ configured: false }),
    complete: async () => (state.judged++, { content: [{ type: "text", text: JSON.stringify(state.reply) }], stopReason: "stop", usage: { input: 1, output: 1 } }),
  };
  const signal = new AbortController();
  const r = await r11Rig(t, {}, {
    child: true,
    ctx: { modelRegistry, signal: signal.signal, ...(allow ? { [RIG_PERMISSIONS]: { mode: "auto", classifier: { allow } } } : {}) },
    config: { gate: { unclassified: "judge", childAsk: "parent" }, providers: { fake: { review: { model: "m" }, roles: { builder: { model: "fake/builder" }, reviewer: { model: "fake/reviewer" } } } } },
  });
  /** The call with a parent that answers ALLOW to an ask; `asked` is the ask's text, "" when there was none. */
  const call = async (command: string): Promise<{ result: Block; asked: string }> => {
    const ask = path.join(askDir, "ask.md");
    let asked = "";
    const parent = setInterval(() => {
      if (asked || !fs.existsSync(ask)) return;
      asked = fs.readFileSync(ask, "utf8");
      fs.writeFileSync(path.join(askDir, "ruling-1.md"), "ALLOW\n");
    }, 10);
    const limit = setTimeout(() => signal.abort(), 5000);
    try {
      return { result: await r.call("bash", { command }), asked };
    } finally {
      clearInterval(parent);
      clearTimeout(limit);
    }
  };
  return { ...r, state, call };
}

for (const role of ROLES) {
  for (const line of WRITES) {
    test(`${role}: an outside-write owner answer refuses the unreadable write and asks nobody: ${line.slice(0, 40)}`, async (t) => {
      const r = await rig(t, role, owner("outside-write"));
      const { result, asked } = await r.call(line);
      assert.equal(r.state.judged, 1);
      assert.equal(asked, "");
      assert.equal(result?.block, true);
      assert.match(String(result?.reason), UNREADABLE);
      assert.equal(r.events("dialog").length, 0);
    });
  }

  test(`${role}: a refusal of the judge gives the same text and asks nobody, also at the refusal limit`, async (t) => {
    const r = await rig(t, role, { verdict: "refuse", reason: "fixture judge reason" });
    // the third counted refusal in a row would open the limit question
    for (const line of WRITES.slice(0, 5)) {
      const { result, asked } = await r.call(line);
      assert.equal(asked, "", line);
      assert.match(String(result?.reason), UNREADABLE, line);
    }
    assert.equal(r.state.judged, 5);
    assert.equal(r.events("dialog").length, 0);
  });

  test(`${role}: the unreadable write without a secret name is refused as before`, async (t) => {
    const r = await rig(t, role, owner("outside-write"));
    const { result, asked } = await r.call('touch "$X/my dir/f"');
    assert.equal(asked, "");
    assert.match(String(result?.reason), UNREADABLE);
  });

  test(`${role}: the class secrets on the same lines goes to the parent`, async (t) => {
    for (const line of WRITES.slice(0, 3)) {
      const r = await rig(t, role, owner("secrets"));
      const { result, asked } = await r.call(line);
      assert.match(asked, /reason: fixture judge reason/, line);
      assert.equal(result, undefined, line);
    }
  });

  test(`${role}: a line without a write label, or with another danger beside it, still goes to the parent`, async (t) => {
    // the login file alone; the login label and a git danger; an unknown program without the login label
    for (const line of ["mytool ~/.netrc", 'touch "$X/my dir/.env"; git rebase HEAD', '$T; touch "$X/f"']) {
      const r = await rig(t, role, owner("outside-write"));
      const { asked } = await r.call(line);
      assert.match(asked, /reason: fixture judge reason/, line);
    }
  });

  for (const line of WRITES) {
    test(`${role}: a clear that cites a sentence refuses the unreadable write and asks nobody: ${line.slice(0, 40)}`, async (t) => {
      const r = await rig(t, role, CITED, ["Writing files with touch is fine."]);
      const { result, asked } = await r.call(line);
      assert.equal(r.state.judged, 1);
      assert.equal(asked, "");
      assert.equal(result?.block, true);
      assert.match(String(result?.reason), /denied \(danger-write-outside\): this write goes to a target the gate cannot read.*sentence_void:danger-(?:write-outside|unknown-write-target):.*Nobody is asked/s);
      assert.equal(r.events("dialog").length, 0);
    });
  }

  test(`${role}: a clear that cites a sentence on a login file alone goes to the parent with the class secrets`, async (t) => {
    const r = await rig(t, role, CITED, ["Writing files with touch is fine."]);
    const { result, asked } = await r.call("mytool ~/.netrc");
    assert.equal(r.state.judged, 1);
    assert.match(asked, /sentence_void:danger-login-file/);
    assert.match(fs.readFileSync(gateLogFile(r.agentDir), "utf8"), /"rule":"judge:owner:secrets"/);
    assert.equal(result, undefined);
  });

  test(`${role}: a clear runs the line`, async (t) => {
    const r = await rig(t, role, { verdict: "clear", reason: "ok" });
    for (const line of WRITES.slice(0, 3)) {
      const { result, asked } = await r.call(line);
      assert.equal(result, undefined, line);
      assert.equal(asked, "", line);
    }
    assert.equal(r.state.judged, 3);
  });
}
