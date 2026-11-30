// The close report's base CI line: the lookup (merged PR -> merge commit -> check state) and its report-only shape.
import { test } from "node:test";
import assert from "node:assert/strict";
import { closeReportArgs, closeReportLines, lookupBaseCi, parseCloseReport, type BaseCiDeps } from "../close.ts";
import type { SafeOpOutcome } from "../safeops.ts";

const ran = (result: Record<string, unknown>): SafeOpOutcome => ({ kind: "ran", result });
const SHA = "a".repeat(40);

function deps(o: { branch?: string | null; prs?: unknown; status?: SafeOpOutcome; ci?: SafeOpOutcome; throwOn?: string }): { d: BaseCiDeps; ops: { op: string; args: Record<string, unknown>; ms: number }[] } {
  const ops: { op: string; args: Record<string, unknown>; ms: number }[] = [];
  const d: BaseCiDeps = {
    git: async () => (o.branch === undefined ? "feat" : o.branch),
    run: async (op, args, ms) => {
      ops.push({ op, args, ms });
      if (o.throwOn === op) throw new Error("boom");
      if (op === "pr_find") return ran({ prs: o.prs ?? [{ number: 12, state: "merged", headRefName: "feat" }] });
      if (op === "pr_status") return o.status ?? ran({ mergeCommit: SHA });
      return o.ci ?? ran({ state: "green", failed: [], cancelled: [] });
    },
  };
  return { d, ops };
}

test("each CI state is passed on with the PR and sha", async () => {
  for (const state of ["green", "red", "running", "cancelled", "none", "unsupported"]) {
    const { d, ops } = deps({ ci: ran({ state, failed: ["build"], cancelled: ["e2e"] }) });
    const r = await lookupBaseCi(d);
    assert.equal(r?.state, state);
    assert.equal(r?.pr, 12);
    assert.equal(r?.sha, SHA);
    assert.deepEqual(r?.failed, ["build"]);
    assert.deepEqual(ops.map((x) => x.op), ["pr_find", "pr_status", "commit_ci"]);
    assert.deepEqual(ops[2].args, { sha: SHA });
    assert.ok(ops.every((x) => x.ms > 0 && x.ms <= 30_000), "every lookup is bounded");
  }
});

test("no merged PR, a detached head or a failed pr_find gives no line", async () => {
  assert.equal(await lookupBaseCi(deps({ prs: [{ number: 3, state: "open", headRefName: "feat" }] }).d), undefined);
  assert.equal(await lookupBaseCi(deps({ prs: [{ number: 3, state: "merged", headRefName: "other" }] }).d), undefined);
  assert.equal(await lookupBaseCi(deps({ prs: [] }).d), undefined);
  assert.equal(await lookupBaseCi(deps({ branch: null }).d), undefined);
  assert.equal(await lookupBaseCi(deps({ throwOn: "pr_find" }).d), undefined);
});

test("once a merged PR is found every failure is an error with a reason", async () => {
  const bad = await lookupBaseCi(deps({ status: { kind: "error", message: "timeout: gh did not answer" } }).d);
  assert.equal(bad?.state, "error");
  assert.match(bad?.reason ?? "", /pr_status failed: timeout/);
  assert.equal((await lookupBaseCi(deps({ status: ran({ mergeCommit: null }) }).d))?.reason, "the host reported no merge commit");
  const ci = await lookupBaseCi(deps({ ci: { kind: "precondition", precondition: "pr_auth_missing", message: "log in first" } }).d);
  assert.equal(ci?.state, "error");
  assert.match(ci?.reason ?? "", /CI lookup failed: log in first/);
  assert.equal(ci?.sha, SHA);
  assert.equal((await lookupBaseCi(deps({ ci: ran({ state: "weird" }) }).d))?.state, "error");
  const thrown = await lookupBaseCi(deps({ throwOn: "commit_ci" }).d);
  assert.equal(thrown?.state, "error");
  assert.match(thrown?.reason ?? "", /boom/);
});

test("the args carry --base-ci only when there is a state", () => {
  const o = { sessionId: "s", stateDir: "/st", cwd: "/w", file: "/f", trusted: false };
  assert.ok(!closeReportArgs(o).includes("--base-ci"));
  const a = closeReportArgs({ ...o, baseCi: { state: "red", sha: SHA, pr: 4, failed: ["x"] } });
  assert.deepEqual(JSON.parse(a[a.indexOf("--base-ci") + 1]), { state: "red", sha: SHA, pr: 4, failed: ["x"] });
});

test("the report's base CI line is shown after CLOSE and does not touch ready", () => {
  const raw = { ready: true, removed: [], handovers: [], lines: ["CLOSE: ready", "base CI on aaaaaaa (PR #4): red: x", "removed: /p"] };
  const r = parseCloseReport(raw);
  assert.equal(r?.ready, true);
  assert.deepEqual(closeReportLines(r!), ["CLOSE: ready", "base CI on aaaaaaa (PR #4): red: x"]);
  const plain = parseCloseReport({ ready: false, handovers: [], lines: ["CLOSE: open"] });
  assert.equal(plain?.baseCiLine, undefined);
  assert.deepEqual(closeReportLines(plain!), ["CLOSE: open"]);
});
