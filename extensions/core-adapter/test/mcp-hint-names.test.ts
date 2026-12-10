// The missing-`mcp` hint matcher: a server name counts only as `mcp__server__tool`, or next to the word `mcp` (within two words).
import { test } from "node:test";
import assert from "node:assert/strict";
import { namedCeilingServers } from "../mcplaunch.ts";

const roles = { builder: { mcp: ["ha"] } };
const named = (task: string) => namedCeilingServers(roles, "builder", task);

test("namedCeilingServers: a short server name inside another word gives no hint", () => {
  assert.deepEqual(named("check that light"), []);
  assert.deepEqual(named("the hazard list"), []);
});

test("namedCeilingServers: the server next to the word mcp gives the hint", () => {
  assert.deepEqual(named("turn on the light through the ha MCP"), ["ha"]);
  assert.deepEqual(named("ha MCP."), ["ha"]);
  assert.deepEqual(named("MCP server ha"), ["ha"]);
  assert.deepEqual(named("use mcp: [\"ha\"]"), ["ha"]);
});

test("namedCeilingServers: the bare server name in prose gives no hint", () => {
  assert.deepEqual(named("turn on the light through ha"), []);
  assert.deepEqual(named("ha."), []);
  assert.deepEqual(named("Chrome"), []);
});

test("namedCeilingServers: the server inside mcp__server__tool gives the hint; server/tool alone does not", () => {
  assert.deepEqual(named("call mcp__ha__light now"), ["ha"]);
  assert.deepEqual(named("call `mcp__ha__light`"), ["ha"]);
  assert.deepEqual(named("call ha/light"), [], "server/tool in prose is not an explicit form");
  assert.deepEqual(named("call ha/light via MCP"), ["ha"]);
});

test("namedCeilingServers: another server's tool name that starts with the name gives no hint", () => {
  assert.deepEqual(named("call mcp__hazard__x"), []);
});

test("namedCeilingServers: a longer name next to the word mcp gives no hint (whole-name boundary)", () => {
  assert.deepEqual(named("hazard MCP"), []);
  assert.deepEqual(named("MCP hazard"), []);
  assert.deepEqual(named("light MCP"), []);
  assert.deepEqual(named("mcp: [\"hazard\"]"), []);
});
