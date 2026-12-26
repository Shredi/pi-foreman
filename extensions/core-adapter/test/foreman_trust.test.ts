// The TypeScript twins of the Python trust tests, by name, plus what only the port has (the refusal outside its file root, the wait that does not block).
// The Python cases open or sweep a session. What such a call does to the trust store is grant / decision / release here; which folder it asks for (a managed
// worktree, no dry run, a project resource in it) is decided in foreman_session.py and goes with that module's port:
//   test_foreman_trust.py                    test_non_managed_cwd_and_main_worktree_are_not_trusted
//   test_foreman_session_remote.py           test_a_folder_without_resources_needs_no_trust, test_cwd_is_required_and_trust_needs_a_machine and the open_args cases
//   test_foreman_session_trust_resource.py   the refusal texts
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { decision, grant, release, revoke } from "../foreman-trust.ts";
import { createFileRoot, type FileRoot } from "../paritykit.ts";
import { dict, type PyDict } from "../pyjson.ts";
import { readRegistry, writeRegistry } from "../sessionregistry.ts";
import { checkPortFile } from "./_parity.ts";
import { inTempAsync } from "./_oskinds.ts";

interface Place {
  dir: string;
  agent: string;
  trust: string;
  /** The round's worktree, with what makes Pi ask. */
  wt: string;
  other: string;
  io: { fs: FileRoot; env: Record<string, string>; now: () => number };
  store(): unknown;
  write(entries: Record<string, unknown>): void;
  /** What `open` keeps in the registry after a grant that added the entry. */
  record(trusted: string | null): void;
  recorded(): unknown;
}
function place(name: string, f: (p: Place) => Promise<void>): void {
  test(name, () => inTempAsync(async (raw) => {
    const dir = fs.realpathSync.native(raw);
    const at = (...n: string[]): string => path.join(dir, ...n);
    const [agent, wt, other] = [at("agent"), at("repo.worktrees", "round"), at("elsewhere")];
    fs.mkdirSync(path.join(wt, ".agents", "skills"), { recursive: true });
    fs.mkdirSync(other);
    const io = { fs: createFileRoot(dir, { cwd: dir }), env: {}, now: Date.now };
    const trust = path.join(agent, "trust.json");
    await f({
      dir, agent, wt, other, io, trust,
      store: () => JSON.parse(fs.readFileSync(trust, "utf8")),
      write: (entries) => { fs.mkdirSync(agent, { recursive: true }); fs.writeFileSync(trust, JSON.stringify(entries)); },
      record: (trusted) => writeRegistry(io, agent, dict([["version", 1n], ["sessions", [dict([["id", "s"], ...(trusted === null ? [] : [["trusted", trusted] as [string, string]])])]]])),
      recorded: () => ((readRegistry(io, agent).get("sessions") as PyDict[])[0]!).get("trusted"),
    });
  }));
}

// test_foreman_trust.py
place("test_open_trusts_the_exact_fresh_worktree_and_keeps_other_entries", async (p) => {
  p.write({ "/some/other": false, "/keep": true });
  assert.equal(await grant(p.io, p.agent, p.wt), true);
  assert.deepEqual(p.store(), { "/keep": true, "/some/other": false, [p.wt]: true });
  assert.equal(decision(p.io, p.agent, path.dirname(p.wt)), null);
});
place("test_dry_run_writes_nothing", async (p) => {
  assert.equal(decision(p.io, p.agent, p.wt), null);
  assert.equal(fs.existsSync(p.agent), false);
});
place("test_existing_user_entry_is_neither_changed_nor_recorded", async (p) => {
  p.write({ [p.wt]: true });
  assert.equal(await grant(p.io, p.agent, p.wt), false);
  p.record(null);
  assert.equal(await release(p.io, p.wt, p.agent), false);
  assert.deepEqual(p.store(), { [p.wt]: true });
});
place("test_malformed_store_is_left_alone", async (p) => {
  p.write({});
  fs.writeFileSync(p.trust, "{not json");
  assert.equal(await grant(p.io, p.agent, p.wt), false);
  assert.equal(await revoke(p.io, p.agent, p.wt), false);
  assert.equal(fs.readFileSync(p.trust, "utf8"), "{not json");
});
place("test_worktree_removal_deletes_only_the_recorded_entry", async (p) => {
  p.write({ "/keep": true });
  assert.equal(await grant(p.io, p.agent, p.wt), true);
  p.record(p.wt);
  fs.rmSync(p.wt, { recursive: true }); // release runs after the folder is gone
  assert.equal(await release(p.io, p.wt, p.agent), true);
  assert.deepEqual(p.store(), { "/keep": true });
  assert.equal(p.recorded(), undefined);
});
place("test_pi_trust_store_sees_the_worktree_as_trusted", async (p) => {
  assert.equal(await grant(p.io, p.agent, p.wt), true);
  const pi = new ProjectTrustStore(p.agent);
  assert.deepEqual([pi.get(path.join(p.wt, "sub")), pi.get(p.other)], [true, null]);
});

// test_foreman_session_remote.py, test_foreman_session_trust_resource.py
place("test_untrusted_project_resources", async (p) => {
  assert.equal(decision(p.io, p.agent, p.wt), null, "a dry run grants nothing");
  assert.equal(await grant(p.io, p.agent, p.wt), true);
  assert.equal(decision(p.io, p.agent, p.wt), true);
  p.write({ [p.dir]: true });
  assert.equal(decision(p.io, p.agent, p.wt), true, "a trusted parent");
  p.write({ [p.dir]: true, [p.wt]: false });
  assert.equal(await grant(p.io, p.agent, p.wt), false, "an exact stored `false` is never overwritten");
  assert.equal(decision(p.io, p.agent, p.wt), false);
});
place("test_ancestor_false_is_overridden_by_trust", async (p) => {
  p.write({ [p.dir]: false });
  assert.equal(decision(p.io, p.agent, p.wt), false);
  assert.equal(await grant(p.io, p.agent, p.wt), true);
  assert.equal(decision(p.io, p.agent, p.wt), true);
});
place("test_a_trusted_folder_and_no_resource_are_not_refused", async (p) => {
  p.write({ [p.wt]: false });
  assert.equal(decision(p.io, p.agent, p.wt), false);
  p.write({});
  assert.equal(await grant(p.io, p.agent, p.wt), true);
  assert.equal(decision(p.io, p.agent, p.wt), true);
});

// ---------------------------------------------------------------------------------------------------------------- what only the port has

place("the wait for the lock lets the program go on, and the lock is gone afterwards", async (p) => {
  p.write({});
  const lock = `${p.trust}.lock`;
  fs.mkdirSync(lock);
  let freed = false;
  setTimeout(() => { fs.rmdirSync(lock); freed = true; }, 50);
  assert.equal(await grant(p.io, p.agent, p.wt), true);
  assert.equal(freed, true);
  assert.deepEqual(fs.readdirSync(p.agent), ["trust.json"]);
});
place("a store that cannot be replaced: no entry, no temp file, no lock", async (p) => {
  p.write({ "/keep": true });
  const io = { ...p.io, fs: { ...p.io.fs, rename: () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); } } as FileRoot };
  assert.equal(await grant(io, p.agent, p.wt), false);
  assert.deepEqual(fs.readdirSync(p.agent), ["trust.json"]);
  assert.deepEqual(p.store(), { "/keep": true });
});
place("a path outside the file root is refused by every call, never answered as missing", async (p) => {
  const outside = path.dirname(p.dir);
  const refusal = /file access outside the sandbox/;
  p.write({ "/keep": true });
  assert.throws(() => decision(p.io, outside, p.wt), refusal);
  assert.throws(() => decision(p.io, p.agent, path.join(outside, "x")), refusal);
  await assert.rejects(grant(p.io, outside, p.wt), refusal);
  await assert.rejects(revoke(p.io, outside, p.wt), refusal);
  await assert.rejects(release(p.io, p.wt, outside), refusal);
  assert.deepEqual(fs.readdirSync(p.agent), ["trust.json"]);
});
place("a bug of the port is no answer: release rethrows what stands for no Python exception", async (p) => {
  p.write({});
  p.record(p.wt);
  const io = { ...p.io, fs: { ...p.io.fs, readFile: () => { throw new TypeError("bug"); } } as FileRoot };
  await assert.rejects(release(io, p.wt, p.agent), { message: "bug" });
});

test("the port reaches files only through its file root", () => {
  assert.deepEqual(checkPortFile(path.resolve(import.meta.dirname, "..", "foreman-trust.ts")), []);
});
