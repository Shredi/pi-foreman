// CI-first is a prompt policy; these pins check the instructions that models actually receive.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (file: string) => readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
const foreman = read("instructions/foreman.md");
const reviewer = read("agents/reviewer.md");
const builder = read("agents/builder.md");

test("both roles select affected tests from the development-doc picker or from imports, callers and tests", () => {
  for (const role of [reviewer, builder]) assert.match(role, /picker named in the repository's development doc, else .*imports, callers and tests of changed modules/);
});

test("the reviewer adds a cheap check of its doubts, lists locally run tests, and follows the task lines for full suites", () => {
  assert.match(reviewer, /cheap check.*settles a doubt/);
  assert.match(reviewer, /Name .* in `review_verdict` `suites`/);
  assert.match(reviewer, /Run full suites only when your task lines ask for them/);
});

test("the builder and its brief reserve a final local full run for a full-test task or no PR CI", () => {
  assert.match(builder, /Final suite run, only when the task asks or the repository has no CI on pull requests/);
  assert.match(foreman, /Ask for affected tests; full suites only for a full-test task or no PR CI/);
});

test("role files and foreman instructions name no repository test commands", () => {
  for (const text of [reviewer, builder, foreman]) assert.doesNotMatch(text, /npm test|npm run test:|_hermetic-env\.mjs|foreman_test_groups\.mjs/);
});

test("draft-first is item PASS, push, create draft, then pre-pr; normal create fallback starts pre-pr at once", () => {
  assert.match(foreman, /With managed drafts and no warranted high-stakes review or images: item PASS → push → `pr_create` as draft → `\[pre-pr\]`/);
  assert.match(foreman, /If draft creation falls back to a normal PR, launch `\[pre-pr\]` at once/);
  assert.match(foreman, /Push only reviewed heads/);
  assert.match(foreman, /Your work on a PR ends at ready: checks green, mergeable, standing `\[pre-pr\]` PASS on the pushed head, out of draft/);
});

test("no managed drafts or warranted high-stakes review uses pre-open review; images require pre-pr PASS before create with attach", () => {
  assert.match(foreman, /Otherwise run `\[pre-pr\]` and any warranted high-stakes review before `pr_create`/);
  assert.match(foreman, /Managed drafts need `ceremony\.reviewBeforePr`, `tools\.prDraft` and the PR feed on/);
  assert.match(foreman, /For images, copy .* Get the `\[pre-pr\]` PASS first, then `pr_create` with the same `attach` list/);
});

test("dependent work stacks with pr_create base and findings are batched before the next push", () => {
  assert.match(foreman, /Stack dependent PRs with `pr_create` `base`/);
  assert.match(foreman, /Batch findings before the next push/);
});

test("OS proof takes draft CI only before pre-pr, with a reviewed fixture; stop on non-draft-only CI or any pre-open order including images", () => {
  assert.match(foreman, /draft CI only before `\[pre-pr\]`/);
  assert.match(foreman, /fixture commit: item review, push, then `\[pre-pr\]`/);
  assert.match(foreman, /CI starts only outside draft, images, or any other pre-open review order.*stop and ask the owner or parent.*missing OS proof/);
});

test("tracking failures at create or in a notice require full local pre-pr and no duplicate watch", () => {
  assert.match(foreman, /watch not armed at create or tracking unavailable.*tracker-down.*`watch lost on restart`.*`tracker_hosts`.*`tracker_error`.*task `\[pre-pr\]` with full local suites.*re-arm `pr_watch` once unless still armed/i);
});

test("CI failure: inspect logs; rerun failed jobs once only after settle, completed first attempt on PR head, with no affected failures", () => {
  assert.match(foreman, /read failed job logs/i);
  assert.match(foreman, /only after the watch reports checks settled/);
  assert.match(foreman, /`gh run view <run> --json status,headSha,attempt`/);
  assert.match(foreman, /`status` is `completed`, `headSha` is the PR head and `attempt` is 1/);
  assert.match(foreman, /If no failed job touches the change, rerun failed jobs once .*`gh run rerun <run> --failed`/);
  assert.match(foreman, /cancelled-job reruns stay with the watch/i);
  assert.match(foreman, /second failure of the same check on that head, or if rerun does not qualify, have a builder reproduce just the failing part locally and fix it; review, push/i);
});
