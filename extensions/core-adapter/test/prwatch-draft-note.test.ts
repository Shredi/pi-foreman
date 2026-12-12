// pr_watch on a draft PR (gitpack.ts watch()): a hand-started watch never takes a PR out of draft (docs/tools.md, "Which PRs are managed");
// the answer says so for a draft snapshot and for a pending one, and says nothing for a non-draft snapshot.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerPrPack } from "../gitpack.ts";
import type { PrPackSession } from "../gitpack.ts";
import { PrWatches } from "../prwatch.ts";
import type { StoreRead, WatchSnapshot } from "../prwatch.ts";
import type { Spawner } from "../spawn.ts";

type Tool = { name: string; execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; details: Record<string, unknown>; isError?: boolean }> };
const created = { ok: true, action: "pr_create", number: 12, url: "https://ghe.example.com/acme/app/pull/12", head: "feat", base: "main" };
const out = (o: Record<string, unknown>) => ({ code: 0, stdout: JSON.stringify(o) + "\n", stderr: "", timedOut: false });
const snap = (o: Partial<WatchSnapshot> = {}): WatchSnapshot => ({ state: "open", mergeable: "mergeable", head: "a".repeat(40), base: "main", updatedAt: "t1", runs: [], comments: [], draft: true, mergeState: "clean", ...o });

function setup(store: () => StoreRead) {
  const tools = new Map<string, Tool>();
  const ops: { op: string; args: Record<string, unknown> }[] = [];
  const spawner: Spawner = async (_c, _a, opt) => {
    const req = JSON.parse(opt.input ?? "{}") as { op: string; args: Record<string, unknown> };
    ops.push({ op: req.op, args: req.args });
    if (req.op === "pr_create") return out(created);
    if (req.op === "pr_draft") return out({ ok: true, action: "pr_draft", number: 12, draft: req.args.draft });
    return out({ ok: false, error: "x", message: "unexpected op " + req.op });
  };
  const watches = new PrWatches({ storeEntry: store, githubHosts: () => ({ hosts: ["ghe.example.com"] }), send: () => {}, idle: () => true, trace: () => {}, intervalMs: () => 60_000, now: () => 0, timers: { set: () => 1, clear: () => {} } });
  const session: PrPackSession = {
    python: "/py", isChild: false, packOn: true, config: { prHost: "auto" }, gateOn: false, reviewed: async () => [], watches, trace: () => {},
    tracker: { hostAllowed: async () => true, repoFor: async () => ({ host: "ghe.example.com", repo: "acme/app" }) },
    track: async () => "added", githubHosts: () => ({ hosts: ["ghe.example.com"] }), draftFlow: () => true,
  };
  registerPrPack({ registerTool: (t: unknown) => void tools.set((t as Tool).name, t as Tool) } as never, { isChild: false, session: async () => session, script: "/s.py", spawner, env: () => ({}), pushRefusal: async () => null });
  const call = (name: string, params: Record<string, unknown>) => tools.get(name)!.execute("id", params, undefined, undefined, { cwd: process.cwd() });
  return { call, watches, ops };
}

const NOTE = /a draft stays a draft: only a watch that pr_create armed takes a PR out of draft/;
const DRAFT = /the PR is a draft and stays one: only a watch that pr_create armed takes a PR out of draft/;

test("re-arm path: pr_create (draft) -> pr_unwatch -> pr_watch is not owned, makes no draft call and the answer says the draft stays", async () => {
  const x = setup(() => ({ kind: "entry", snap: snap(), okAt: 1000 }));
  await x.call("pr_create", { title: "T", body: "B" });
  assert.equal(x.watches.records()[0].owned, true);
  await x.call("pr_unwatch", { number: 12 });
  assert.equal(x.watches.records().length, 0);
  const r = await x.call("pr_watch", { number: 12 });
  assert.equal(x.watches.records()[0].owned, undefined);
  assert.match(r.content[0].text, DRAFT);
  assert.deepEqual(x.ops.filter((o) => o.op === "pr_draft"), []);
});

test("a pending snapshot (no store entry yet) gets the pending note", async () => {
  const x = setup(() => ({ kind: "waiting" }));
  const r = await x.call("pr_watch", { number: 12 });
  assert.match(r.content[0].text, /waiting for the PR tracker's first poll; a draft stays a draft/);
  assert.match(r.content[0].text, NOTE);
});

test("a non-draft snapshot gets no draft note", async () => {
  const x = setup(() => ({ kind: "entry", snap: snap({ draft: false }), okAt: 1000 }));
  const r = await x.call("pr_watch", { number: 12 });
  assert.match(r.content[0].text, /^pr_watch: \{"watching":true/);
  assert.doesNotMatch(r.content[0].text, /draft/);
});
