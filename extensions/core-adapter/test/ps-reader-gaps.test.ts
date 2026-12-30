import assert from "node:assert/strict";
import { test } from "node:test";
import { psUnitTexts } from "../psunits.ts";
import { psWords } from "../pswords.ts";

test("psWords: backtick-LF misses path expansions", () => {
  const read = (line: string) => psWords(line, "/work", "/home/test", "linux", () => null);
  for (const continuation of ["", "`\r", "`\r\n"]) {
    assert.ok(read(`aa ${continuation}-Path:bb/cc`).includes("/work/bb/cc"), JSON.stringify(continuation));
    assert.ok(read(`aa ${continuation}~/bb`).includes("/home/test/bb"), JSON.stringify(continuation));
  }

  // Known gap (551e29246f), same reading on main: flip the negative assertions when fixed.
  const param = read("aa `\n-Path:bb/cc");
  assert.ok(param.includes("/work/-Path:bb/cc"));
  assert.equal(param.includes("/work/bb/cc"), false);
  assert.equal(read("aa `\n~/bb").includes("/home/test/bb"), false);
});

test("psUnitTexts: a quote in a comment hides a quoted substitution", () => {
  assert.ok(psUnitTexts('aa # its\n"$(bb cc)"').includes("bb cc"));
  assert.ok(psUnitTexts("aa # it's\n$(bb cc)").includes("bb cc"));

  // Known gap (b940e5bc5c), same reading on main: flip the negative assertion when fixed.
  assert.equal(psUnitTexts("aa # it's\n\"$(bb cc)\"").includes("bb cc"), false);
});
