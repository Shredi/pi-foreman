// The pinned Windows normcase table (measured on the CI host) holds on every host: winLowercase is the win32 lowering the nt path model uses on Windows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { winLowercase } from "../pypath.ts";

test("winLowercase keeps the characters Windows keeps (Cherokee, Mtavruli, newer capitals)", () => {
  for (const cp of [0x13a0, 0x13f5, 0x1c90, 0x1cbf, 0xa7c0, 0xa7dc, 0x037f, 0x2c2f, 0x10c7]) {
    const c = String.fromCodePoint(cp);
    assert.equal(winLowercase(c), c, `U+${cp.toString(16)}`);
  }
});

test("winLowercase lowers the Greek titlecase letters to their single-character lowercase", () => {
  assert.equal(winLowercase("ᾈᾼῼ"), "ᾀᾳῳ");
});

test("winLowercase still lowers ordinary capitals and keeps İ, Kelvin and Ohm", () => {
  assert.equal(winLowercase("ABCÜ"), "abcü");
  assert.equal(winLowercase("İKΩ"), "İKΩ");
});
