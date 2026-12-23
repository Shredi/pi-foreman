import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createEditToolDefinition, createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import { boundLedger } from "../marker.ts";
import { r11Rig, type Block } from "./_r11rig.ts";

const body = "# Ledger\nTier: standard\n\n- [ ] 1. Keep this item\n";

for (const form of ["absolute", "file URL"] as const) {
  test(`write refuses to replace an unbound ledger by ${form}`, async (t) => {
    const a = await r11Rig(t);
    const file = path.join(a.project, ".workflow", "LEDGER-round.md");
    fs.writeFileSync(file, body);
    const result = await a.call("write", { path: form === "absolute" ? file : pathToFileURL(file).href, content: "# New ledger\nTier: standard\n" });
    assert.equal(result?.block, true);
    assert.match(result.reason ?? "", /EXISTING live ledger/);
  });
}

for (const [label, space] of [["literal", " "], ["NBSP fallback", "\u00a0"]] as const) {
  test(`a successful ${label} edit binds its ledger and remembers its stamp`, async (t) => {
    const a = await r11Rig(t);
    const file = path.join(a.project, ".workflow", "LEDGER-round notes.md");
    fs.writeFileSync(file, body);
    const input = { path: file.replace("round notes", `round${space}notes`), edits: [{ oldText: "Keep this item", newText: "Edited item" }] };
    const call = { toolName: "edit", toolCallId: "edit-ledger", input };
    assert.equal((await a.fire("tool_call", call) as Block)?.block, undefined);
    const result = await createEditToolDefinition(a.project).execute(call.toolCallId, input, undefined, undefined, a.ctx as never);
    assert.equal(fs.readFileSync(file, "utf8"), body.replace("Keep this item", "Edited item"));
    await a.fire("tool_result", { ...call, ...result, isError: false });
    assert.equal(boundLedger(path.join(a.agentDir, "pi-foreman", "state"), a.sessionId), fs.realpathSync.native(file));
    assert.equal((await a.call("write", { path: file, content: fs.readFileSync(file, "utf8") }))?.block, undefined);
  });

  test(`a full ${label} read renews the bound ledger stamp`, async (t) => {
    const a = await r11Rig(t);
    const file = path.join(a.project, ".workflow", "LEDGER-round notes.md");
    assert.equal(await a.toolDoing("write", { path: file, content: body }, () => fs.writeFileSync(file, body)), undefined);
    fs.appendFileSync(file, "- [ ] 2. Outside addition\n");
    const rewrite = { path: file, content: fs.readFileSync(file, "utf8") };
    assert.match((await a.call("write", rewrite))?.reason ?? "", /changed on disk/);
    const input = { path: file.replace("round notes", `round${space}notes`) };
    const call = { toolName: "read", toolCallId: "read-ledger", input };
    assert.equal((await a.fire("tool_call", call) as Block)?.block, undefined);
    const result = await createReadToolDefinition(a.project).execute(call.toolCallId, input, undefined, undefined, a.ctx as never);
    assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /Outside addition/);
    await a.fire("tool_result", { ...call, ...result, isError: false });
    assert.equal((await a.call("write", rewrite))?.block, undefined);
  });
}
