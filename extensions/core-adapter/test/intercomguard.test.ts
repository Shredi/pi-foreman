import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { intercomBlock, intercomDoctor, intercomSender, lastIntercomSender } from "../intercomguard.ts";
import { trackedTmp } from "./_tmpbase.ts";
import { r11Rig } from "./_r11rig.ts";

const MAIN = { isChild: false, allowRemote: false, allowOpenPane: false };

test("openProjectPaneIfMissing is refused unless intercom.allowOpenPane", () => {
  const input = { action: "send", cwd: "/w/other", openProjectPaneIfMissing: true, message: "hi" };
  assert.match(intercomBlock("intercom", input, MAIN) ?? "", /launch outside the role allowlist/);
  assert.equal(intercomBlock("intercom", input, { ...MAIN, allowOpenPane: true }), undefined);
  assert.equal(intercomBlock("intercom", { ...input, openProjectPaneIfMissing: false }, MAIN), undefined);
});

test("a name@machine target is refused unless intercom.allowRemote", () => {
  const input = { action: "send", to: "worker@laptop", message: "hi" };
  assert.match(intercomBlock("intercom", input, MAIN) ?? "", /name@machine/);
  assert.equal(intercomBlock("intercom", input, { ...MAIN, allowRemote: true }), undefined);
  assert.equal(intercomBlock("intercom", { action: "send", to: "worker", message: "hi" }, MAIN), undefined);
  assert.equal(intercomBlock("intercom", { action: "list" }, MAIN), undefined);
});

test("children are refused the intercom tool outright", () => {
  const child = { isChild: true, allowRemote: true, allowOpenPane: true };
  assert.match(intercomBlock("intercom", { action: "list" }, child) ?? "", /contact_supervisor/);
  assert.equal(intercomBlock("contact_supervisor", { reason: "need_decision" }, child), undefined);
});

test("remote close requests get close-remote advice before the remote intercom policy", () => {
  const reason = "pi-foreman: foreman:close does not close a session on another machine. Run: foreman session close-remote <label>@<machine> (find the address with foreman session list).";
  for (const allowRemote of [false, true]) {
    for (const action of ["send", "ask", "handover"]) {
      for (const message of ["foreman:close", "  foreman:close .workflow/result.md\n"]) {
        assert.equal(intercomBlock("intercom", { action, message, to: "unknown@vm1" }, { ...MAIN, allowRemote }), reason);
      }
    }
  }
  const policy = { ...MAIN, allowRemote: true };
  assert.equal(intercomBlock("intercom", { action: "send", to: "worker@vm1", message: "Please send foreman:close" }, policy), undefined);
  assert.equal(intercomBlock("intercom", { action: "send", to: "local-child", message: "foreman:close" }, MAIN), undefined);
  assert.equal(intercomBlock("intercom", { action: "reply", to: "worker@vm1", message: "foreman:close" }, policy), undefined);
});

test("remote close advice from the tool hook uses the registry label and machine, not the origin", async (t) => {
  const r = await r11Rig(t);
  const state = path.join(r.agentDir, "pi-foreman", "state");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "sessions.json"), JSON.stringify({ sessions: [
    { label: "worker", child: "remote-child", machine: "vm1", originMachine: "vm2", status: "open", parent: r.sessionId },
    { label: "worker", child: "local-child", status: "open", parent: r.sessionId },
  ] }));
  for (const to of ["remote-child", "remote-child@vm1", "remote-child@vm2", "worker@vm1", "worker@vm2"]) {
    const result = await r.call("intercom", { action: "send", to, message: "foreman:close" });
    assert.deepEqual(result, { block: true, reason: "pi-foreman: foreman:close does not close a session on another machine. Run: foreman session close-remote worker@vm1" }, to);
  }
  for (const to of ["local-child", "worker"]) assert.equal(await r.call("intercom", { action: "send", to, message: "foreman:close" }), undefined, to);
});

test("other tools are untouched", () => {
  for (const t of ["bash", "read", "subagent", "contact_supervisor"]) {
    assert.equal(intercomBlock(t, { to: "a@b", openProjectPaneIfMissing: true }, MAIN), undefined, t);
  }
});

test("sender label: name, else id prefix; cross-machine marked; newest since the last user message", () => {
  assert.equal(intercomSender({ from: { id: "abcdef123456", name: "builder" }, message: {} }), "builder");
  assert.equal(intercomSender({ from: { id: "abcdef123456" }, message: {} }), "abcdef12");
  assert.match(intercomSender({ from: { name: "x" }, message: { crossMachine: { origin: {} } } }), /unverified cross-machine/);
  const im = (name: string) => ({ type: "custom_message", customType: "intercom_message", details: { from: { id: "id", name } } });
  const user = { type: "message", message: { role: "user" } };
  assert.equal(lastIntercomSender([im("old"), user, im("a"), im("b")]), "b");
  assert.equal(lastIntercomSender([im("old"), user]), null);
});

test("doctor: install state, trusted overrides in the intercom config, Herdr hint", () => {
  const agent = trackedTmp("pf-intercom-");
  let lines = intercomDoctor(agent, [["npm:pi-intercom@0.17.0"]], {});
  assert.ok(lines.some((l) => l.startsWith("OK") && l.includes("pi-intercom")), lines.join("\n"));
  assert.ok(!lines.some((l) => l.startsWith("WARN") || l.includes("Herdr")));
  fs.mkdirSync(path.join(agent, "intercom"));
  fs.writeFileSync(path.join(agent, "intercom", "config.json"), JSON.stringify({ inboundTrigger: "always", brokerCommand: "x", crossMachine: {} }));
  lines = intercomDoctor(agent, [["npm:other@1.0.0"], undefined], { HERDR_ENV: "1" });
  assert.ok(lines.some((l) => l.startsWith("INFO pi-intercom not installed")));
  assert.ok(lines.some((l) => l.startsWith("WARN") && l.includes("brokerCommand, crossMachine")), lines.join("\n"));
  assert.ok(lines.includes("INFO Herdr detected; run `herdr integration install pi` for pane state"));
  fs.mkdirSync(path.join(agent, "extensions"));
  fs.writeFileSync(path.join(agent, "extensions", "herdr-agent-state.ts"), "");
  assert.ok(!intercomDoctor(agent, [], { HERDR_ENV: "1" }).some((l) => l.includes("Herdr")));
});

test("doctor: bundled pi-intercom under the package root, and its --no-intercom filter", () => {
  const root = trackedTmp("pf-intercom-root-");
  const agent = trackedTmp("pf-intercom-");
  assert.ok(intercomDoctor(agent, [[]], {}, root)[0].startsWith("INFO pi-intercom not installed (bundled"));
  fs.mkdirSync(path.join(root, "node_modules", "pi-intercom"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules", "pi-intercom", "package.json"), "{}");
  assert.ok(intercomDoctor(agent, [["git:github.com/x/pi-foreman"]], {}, root)[0].startsWith("OK   pi-intercom bundled"));
  const filtered = [{ source: "git:github.com/x/pi-foreman", extensions: ["!node_modules/pi-intercom/**"] }];
  assert.ok(intercomDoctor(agent, [filtered], {}, root)[0].includes("disabled by a package filter"));
});

test("doctor warns on a shared stableId in the intercom config (review S6)", () => {
  const agent = trackedTmp("pf-intercom-");
  fs.mkdirSync(path.join(agent, "intercom"));
  fs.writeFileSync(path.join(agent, "intercom", "config.json"), JSON.stringify({ stableId: "me" }));
  const warns = intercomDoctor(agent, [], {}).filter((l) => l.startsWith("WARN"));
  assert.equal(warns.length, 1, warns.join("\n"));
  assert.match(warns[0], /sets stableId: .*child sessions/);
});
