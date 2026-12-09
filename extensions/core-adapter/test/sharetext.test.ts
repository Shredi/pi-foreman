// The one cleaning of outside text (plan sharing carry-over 4): one test per character class, the line-break modes, the caps, and the server and delivery use it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanOutsideText } from "../sharetext.ts";
import { cleanOutside } from "../sharedelivery.ts";
import { cleanName } from "../shareserver.ts";
import { mkRig } from "./_shareharness.ts";

const classes: [string, string][] = [
  ["C0 control", "\u0001"],
  ["DEL", "\u007f"],
  ["C1 control", "\u0085"],
  ["soft hyphen", "\u00ad"],
  ["Arabic letter mark", "\u061c"],
  ["zero-width space and joiners", "\u200b\u200c\u200d"],
  ["left-to-right and right-to-left marks", "\u200e\u200f"],
  ["line and paragraph separator", "\u2028\u2029"],
  ["bidi embeddings and overrides", "\u202a\u202b\u202c\u202d\u202e"],
  ["word joiner and invisible operators", "\u2060\u2061\u2062\u2063\u2064"],
  ["bidi isolates", "\u2066\u2067\u2068\u2069"],
  ["deprecated format characters", "\u206a\u206f"],
  ["byte order mark", "\ufeff"],
  ["tag characters", "\u{e0000}\u{e0001}\u{e0041}\u{e007f}"],
  ["variation selectors", "\ufe00\ufe0f\u{e0100}\u{e01ef}"],
  ["Mongolian free variation selectors", "\u180b\u180c\u180d\u180f"],
  ["combining grapheme joiner", "\u034f"],
  ["Hangul fillers", "\u115f\u1160\u3164\uffa0"],
];

for (const [name, chars] of classes) {
  test(`removed: ${name}`, () => {
    assert.equal(cleanOutsideText(`a${chars}b`, 100), "ab");
    assert.equal(cleanOutsideText(`a${chars}b`, 100, { newlines: "keep" }), "ab");
    assert.equal(cleanName(`A${chars}B`), "AB");
    assert.equal(cleanOutside(`a${chars}b`, 100, true), "ab");
  });
}

test("visible text stays: letters, emoji, accents, a visible Hangul syllable", () => {
  assert.equal(cleanOutsideText("Zoë \u{1f600} 한글 ok", 100), "Zoë \u{1f600} 한글 ok");
});

test("line breaks: remove, space and keep", () => {
  assert.equal(cleanOutsideText("a\r\n b\tc", 100, { newlines: "remove" }), "a bc");
  assert.equal(cleanOutsideText("a\r\n b\tc", 100), "a  b c");
  assert.equal(cleanOutsideText("a\r\n b\rc\td", 100, { newlines: "keep" }), "a\n b\nc\td");
});

test("caps count code points and never cut an emoji in half", () => {
  const s = "\u{1f600}".repeat(10);
  assert.equal(cleanOutsideText(s, 4), "\u{1f600}".repeat(4));
  assert.equal(cleanOutsideText("x".repeat(50), 10), "x".repeat(10));
  assert.equal(cleanOutsideText(42, 10), "");
  assert.equal(cleanOutsideText(" \u200b ", 10), "");
});

test("the server strips variation selectors and Hangul fillers from a login name and a comment (before: only the old set)", async () => {
  const rig = await mkRig();
  try {
    const o = await rig.open();
    const t = await rig.login(o.shareId, o.pin, { name: "An\ufe0fa\u3164" });
    const r = await rig.pub("POST", `/s/${o.shareId}/api/comments`, { token: t.token, body: { text: "hi\ufe0f\u034f there", planVersion: 1 } });
    assert.equal(r.status, 200);
    const pend = await rig.ctl("pending", { shareId: o.shareId });
    const c = (pend.json.comments as { name: string; text: string }[])[0];
    assert.equal(c.name, "Ana");
    assert.equal(c.text, "hi there");
  } finally {
    rig.close();
  }
});
