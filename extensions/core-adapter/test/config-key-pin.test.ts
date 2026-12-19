import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

const root = path.join(import.meta.dirname, "..", "..", "..");
const pinRel = "extensions/core-adapter/test/fixtures/config-keys.pin.json";
const defaultsRel = "config/foreman.defaults.json";
const schemaRel = "config/foreman.schema.json";
const readJson = (rel: string) => JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));

type Obj = Record<string, any>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Dotted leaf paths; a scalar, an array or an empty object is a leaf. */
export function walkDefaults(value: unknown, prefix = ""): string[] {
  if (!isObj(value) || Object.keys(value).length === 0) return prefix ? [prefix] : [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(value)) out.push(...walkDefaults(v, prefix ? `${prefix}.${k}` : k));
  return out;
}

/** Unique schema paths: properties -> segment, object additionalProperties -> `*`, oneOf/anyOf/allOf at the same path, object items -> `[]`. */
export function walkSchema(node: unknown, prefix = "", out = new Set<string>()): Set<string> {
  if (!isObj(node)) return out;
  let descended = false;
  const into = (child: unknown, seg: string) => {
    descended = true;
    walkSchema(child, prefix ? `${prefix}.${seg}` : seg, out);
  };
  if (isObj(node.properties)) for (const [k, v] of Object.entries(node.properties)) into(v, k);
  if (isObj(node.additionalProperties)) into(node.additionalProperties, "*");
  for (const key of ["oneOf", "anyOf", "allOf"]) {
    if (Array.isArray(node[key])) for (const b of node[key]) { descended = true; walkSchema(b, prefix, out); }
  }
  const items = node.items;
  if (isObj(items) && (isObj(items.properties) || isObj(items.additionalProperties))) into(items, "[]");
  if (!descended && prefix) out.add(prefix);
  return out;
}

export function diffKeys(actual: string[], pinned: string[], file: string, pinPath: string): string[] {
  const a = new Set(actual);
  const p = new Set(pinned);
  const msgs: string[] = [];
  for (const k of [...a].filter((x) => !p.has(x)).sort())
    msgs.push(`new config key "${k}" in ${file} is not in the pin. Settings are frozen (AGENTS.md). To add it, add it to ${pinPath} in the same PR and name the owner's approval in the PR body.`);
  for (const k of [...p].filter((x) => !a.has(x)).sort())
    msgs.push(`pinned key "${k}" is gone from ${file}; remove it from ${pinPath}.`);
  return msgs;
}

const sorted = (xs: Iterable<string>) => [...xs].sort();

test("walkDefaults: dotted leaves; scalar, array and empty object are leaves", () => {
  assert.deepEqual(sorted(walkDefaults({ a: { b: 1, c: [1, { x: 1 }], d: {} }, e: "s" })), ["a.b", "a.c", "a.d", "e"]);
});

test("walkSchema: properties give segments, object additionalProperties gives `*`", () => {
  const s = { properties: { a: { type: "string" }, b: { additionalProperties: { properties: { c: {} } } } } };
  assert.deepEqual(sorted(walkSchema(s)), ["a", "b.*.c"]);
});

test("walkSchema: additionalProperties true/false adds nothing; the node is a leaf", () => {
  const s = { properties: { a: { additionalProperties: false }, b: { additionalProperties: true } } };
  assert.deepEqual(sorted(walkSchema(s)), ["a", "b"]);
});

test("walkSchema: oneOf/anyOf/allOf branches walk at the same path, unique set", () => {
  const s = { properties: { a: { oneOf: [{ properties: { x: {} } }, { properties: { x: {}, y: {} } }] }, b: { anyOf: [{ type: "string" }, { properties: { z: {} } }] }, c: { allOf: [{ properties: { w: {} } }] } } };
  assert.deepEqual(sorted(walkSchema(s)), ["a.x", "a.y", "b", "b.z", "c.w"]);
});

test("walkSchema: object items with properties or additionalProperties descend as `[]`; scalar item arrays are leaves", () => {
  const s = { properties: { a: { type: "array", items: { properties: { x: {} } } }, b: { type: "array", items: { additionalProperties: { properties: { y: {} } } } }, c: { type: "array", items: { type: "string" } } } };
  assert.deepEqual(sorted(walkSchema(s)), ["a.[].x", "b.[].*.y", "c"]);
});

test("walkSchema: empty object schema is a leaf", () => {
  assert.deepEqual(sorted(walkSchema({ properties: { a: {} } })), ["a"]);
});

test("diffKeys names the added key, its file and how to approve; names the removed key and asks to drop it", () => {
  const msgs = diffKeys(["a", "b"], ["a", "c"], "f.json", "pin.json");
  assert.equal(msgs.length, 2);
  assert.match(msgs[0], /new config key "b" in f\.json is not in the pin\. Settings are frozen \(AGENTS\.md\)\. To add it, add it to pin\.json in the same PR and name the owner's approval in the PR body\./);
  assert.match(msgs[1], /pinned key "c" is gone from f\.json; remove it from pin\.json\./);
  assert.deepEqual(diffKeys(["a"], ["a"], "f", "p"), []);
});

test("pin file is sorted and duplicate free", () => {
  const pin = readJson(pinRel);
  for (const k of ["defaults", "schema"]) {
    assert.deepEqual(pin[k], sorted(new Set<string>(pin[k])), `${k} in ${pinRel} must be sorted and unique`);
  }
});

test("config/foreman.defaults.json keys match the pin", () => {
  const pin = readJson(pinRel);
  const msgs = diffKeys(sorted(walkDefaults(readJson(defaultsRel))), pin.defaults, defaultsRel, pinRel);
  assert.deepEqual(msgs, [], msgs.join("\n"));
});

test("config/foreman.schema.json keys match the pin", () => {
  const pin = readJson(pinRel);
  const msgs = diffKeys(sorted(walkSchema(readJson(schemaRel))), pin.schema, schemaRel, pinRel);
  assert.deepEqual(msgs, [], msgs.join("\n"));
});
