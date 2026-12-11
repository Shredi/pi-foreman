// The tracked poll stores the PR body as the open-PR feed shows it (D350): cleaned whole, then cut to 500.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pollPrs } from "../prs-cli.ts";
import type { PollDeps } from "../prs-cli.ts";
import { parseSearch } from "../openprs.ts";
import { addTracked, clearStoreCache, trackedStateFile } from "../prstore.ts";
import type { SafeOpOutcome } from "../safeops.ts";
import type { MergedConfig } from "../config.ts";
import { trackedTmp } from "./_tmpbase.ts";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const T0 = 50_000_000;
const URL = "https://github.com/acme/app/pull/1";
type Row = Record<string, unknown>;

async function stored(bodyText: unknown): Promise<Row> {
  clearStoreCache();
  const agentDir = trackedTmp("pf-prbody-");
  const row: Row = { repo: "acme/app", number: 1, state: "open", mergeable: "mergeable", headSha: "h1", baseRef: "main", updatedAt: "u1", url: URL, title: "t", draft: false, headRefName: "feat", headRepo: "acme/app", runs: [], ...(bodyText === undefined ? {} : { bodyText }) };
  const deps: PollDeps = {
    agentDir,
    pkgRoot: PKG,
    now: () => T0 + 100_000,
    resolve: async (p) => ({ ok: true, info: { executable: p ?? "/py", version: [3, 13], source: "test" }, rejected: [] }),
    loadConfig: async () => ({ config: { tools: {} }, warnings: [], errors: [], safetyFallback: false, roles: {}, source: "cli" }) as MergedConfig,
    runOp: () => async (op) => (op === "pr_batch" ? { kind: "ran", result: { prs: [row], errors: [] } } : { kind: "ran", result: { comments: [] } }) as SafeOpOutcome,
    refresh: async () => "refreshed",
  };
  await addTracked(agentDir, "acme/app", 1, () => T0);
  await pollPrs(deps);
  return JSON.parse(fs.readFileSync(trackedStateFile(agentDir), "utf8")).prs["acme/app#1"].meta;
}

const feedText = (body: string): string | undefined => {
  const doc = { data: { search: { nodes: [{ number: 1, url: URL, title: "t", repository: { nameWithOwner: "acme/app" }, bodyText: body }] } } };
  return parseSearch(JSON.stringify(doc))[0].bodyText;
};

test("the stored body equals the feed's text for a body over 500 characters with newline runs and a token across char 500", async () => {
  const token = "Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0UvWxYz"; // 36 characters, many distinct: redacted whole, never shown as a prefix
  const body = `${"intro\n\n\n\n   ".repeat(78)}${"w ".repeat(10)}${token} ${"tail text ".repeat(60)}`;
  assert.ok(body.length > 500);
  const meta = await stored(body);
  assert.equal(meta.bodyText, feedText(body));
  assert.ok(String(meta.bodyText).length > 0 && String(meta.bodyText).length <= 500);
  const prefix = "intro ".repeat(78) + "w ".repeat(10); // 488 cleaned characters: the token starts there and crosses char 500
  assert.equal(prefix.length, 488);
  for (let k = 3; k <= token.length; k++) assert.ok(!String(meta.bodyText).includes(token.slice(0, k)), `no visible ${k}-character prefix of the token`);
  assert.ok(String(meta.bodyText).startsWith(prefix), "the text before the token is kept as written");
  assert.ok(String(meta.bodyText).length <= 500 && String(meta.bodyText).length > 488 - 1);
  assert.ok(!/\s{2}/.test(String(meta.bodyText)), "whitespace runs are joined before the cut");
});

test("a short body is stored cleaned; no, empty or non-text body stores no bodyText (old rows still read)", async () => {
  assert.equal((await stored("Fixes​ the\n\nbug"))?.bodyText, "Fixes the bug");
  for (const b of [undefined, "", "   ", 5]) assert.equal("bodyText" in (await stored(b)), false);
});
