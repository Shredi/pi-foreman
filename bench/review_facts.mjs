// Review bench helper (scripts/foreman_review_bench.py): uses the harness's own diff scan,
// child scratch text and read allowance for a prepared repo. Node 22 runs the .ts imports directly,
// as `npm run test:node` does.
//
//   node bench/review_facts.mjs <repo dir> <base sha> <scratch dir> <output dir>
//
// Prints the facts, scratch text and optional reads override as one JSON object.
import { launchReadAllowance } from "../extensions/core-adapter/childreads.ts";
import { scratchPromptBlock } from "../extensions/core-adapter/childscratch.ts";
import { collectFacts, wholeChangeFileCount } from "../extensions/core-adapter/diffscan.ts";

const [cwd, base, scratchDir, out] = process.argv.slice(2);
if (!cwd || !base || !scratchDir || !out) {
  process.stderr.write("usage: node bench/review_facts.mjs <repo dir> <base sha> <scratch dir> <output dir>\n");
  process.exit(2);
}
const [facts, files] = await Promise.all([collectFacts(cwd, base), wholeChangeFileCount(cwd, base)]);
const { allowance: reads } = launchReadAllowance(undefined, "reviewer", { files });
const scratch = `${scratchPromptBlock(scratchDir)} Write probes to ${out} (env $FOREMAN_OUT) and run them in bash with ` +
  "`node --test <path>`.";
process.stdout.write(JSON.stringify({ ...facts, scratch, reads }) + "\n");
