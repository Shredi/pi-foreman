import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { PROSE_MAX, userFilePath } from "../permconfig.ts";
import { r11Rig, RIG_PERMISSIONS } from "./_r11rig.ts";

for (const child of [false, true]) {
  const role = child ? "child" : "foreman";
  test(`${role}: startup warns once per skipped permission entry, and the next gate decision warns about a later edit`, async (t) => {
    const notes: { text: string; level: string }[] = [];
    const long = "a".repeat(PROSE_MAX + 1);
    const initial = { deny: ["", long, long], allow: [long] };
    const a = await r11Rig(t, {}, { child, ctx: {
      [RIG_PERMISSIONS]: { classifier: initial },
      ui: { notify: (text: string, level: string) => { notes.push({ text, level }); }, setStatus: () => undefined, setWidget: () => undefined },
    } });
    const file = userFilePath(a.agentDir);
    const prefix = `pi-foreman: ${file}: `;
    const fileNotes = () => notes.filter(({ text }) => text.startsWith(prefix));
    const start = fileNotes();
    const overLimit = start.filter(({ text }) => text.includes(`longer than ${PROSE_MAX} characters`));
    assert.deepEqual(overLimit.map(({ text, level }) => [text.slice(prefix.length).split(" ").slice(0, 3).join(" "), level]), [
      ["classifier.deny entry 2", "warning"], ["classifier.deny entry 3", "warning"], ["classifier.allow entry 1", "warning"],
    ]);
    assert.ok(start.some(({ text, level }) => text.includes("classifier.deny[0]") && level === "warning"), "parse notices also appear at startup");

    await a.call("bash", { command: "git status" });
    assert.deepEqual(fileNotes(), start, "the first gate decision repeats no startup warning");
    writeFileSync(file, JSON.stringify({ classifier: { ...initial, allow: [long, long] } }));
    await a.call("bash", { command: "git status" });
    assert.deepEqual(fileNotes().slice(start.length), [{ text: `${prefix}classifier.allow entry 2 is skipped: it is longer than ${PROSE_MAX} characters`, level: "warning" }]);
    await a.call("bash", { command: "git status" });
    assert.equal(fileNotes().length, start.length + 1, "the later warning is also delivered only once");
  });
}
