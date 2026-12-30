// Config keys ignored in project and session layers or removed from all layers (twin of scripts/foreman_config.py).
import { get, isDict, type D, type V } from "./configvalue.ts";

export type Row = [string[], string];
export const r = (keys: string, why: string): Row => [keys.split("."), why];

export const IGNORED_KEYS: Row[] = [
  r("profile", "the setup profile is recorded in the user or overlay config"),
  r("paths.hubWorkflow", "it loosens: it makes dirs outside the worktree readable; user or overlay config only"),
  r("bridge.isolateClaudeConfig", "it loosens the host config isolation"),
  r("bridge.promptCacheTtl", "the bridge cache TTL comes from the user or overlay config"),
  r("providers.*.review", "it loosens: a review model approves asks"),
  r("providers.*.roles.review", "it loosens: the gate's review model approves asks; user or overlay config only"),
  r("roles.review", "it loosens: the gate's review model approves asks; user or overlay config only"),
  r("providers.*.cache.ttlSeconds", "the cache policy comes from the user or overlay config"),
  r("providers.*.cache.warmCompact", "the cache policy comes from the user or overlay config"),
  r("providers.*.cache.byModel", "the cache policy comes from the user or overlay config"),
  r("providers.*.roles.*.idle", "the idle model is picked in the user or overlay config"),
  r("presence.command", "SECURITY: it runs a program; user or overlay config only"),
  r("python.path", "it chooses the executable that runs every guard"),
  r("python.*", "interpreter settings come from the user or overlay config"),
  r("roles.*.file", "a role file replaces the prompt: user or overlay config only"),
  r("roles.*.mcp", "an MCP server runs a command: user or overlay config only"),
  r("mcp.directProviders", "the providers that get MCP tools declared up front come from the user or overlay config"),
  r("mcp.directMaxTools", "the cap of MCP tools declared up front comes from the user or overlay config"),
  r("roles.*.skills", "the skills a role gets come from the user or overlay config"),
  r("tools.prHost", "the PR host program comes from the user or overlay config"),
  r("tools.prGithubHosts", "the GitHub hosts of the PR tracker come from the user or overlay config"),
  r("tools.prReadyLabel", "the label the harness writes to the PR host comes from the user or overlay config"),
  r("tools.prSources", "PR sources run programs: user or overlay config only"),
  r("tools.prWake", "the wake rules for PR watches come from the user or overlay config"),
  r("tools.prPhases", "the PR phase rules (and the merge label the harness writes to the PR host) come from the user or overlay config"),
  r("skills.visible", "it hides every other skill: user or overlay config only"),
  r("pages.server.port", "the page server's port comes from the user or overlay config"),
  r("pages.server.bind", "the page server's bind address comes from the user or overlay config"),
  r("pages.server.baseUrl", "the base URL of served page links comes from the user or overlay config"),
  r("pages.share.masterName", "the main agent's name on the share page comes from the user or overlay config"),
  r("pages.share.port", "the share server's port comes from the user or overlay config"),
  r("pages.share.host", "the host name of share links and of the share certificate comes from the user or overlay config"),
  r("sidebar.strip", "the status strip (its usage sources run programs) comes from the user or overlay config"),
  r("sidebar.watch", "the watch window (its sources run programs) comes from the user or overlay config"),
  r("radar.openPrs", "the open PRs source (a GitHub search through gh) comes from the user or overlay config"),
  r("sync.repos", "the repository list comes from the user or overlay config"),
  r("retro.workspaceKey", "the workspace key comes from the user or overlay config"),
  r("close.worktreeDir", "the worktree convention comes from the user or overlay config"),
  r("close.childWaitMs", "the child close wait comes from the user or overlay config"),
  r("sessions.machines", "the machines a session may open on over hc come from the user or overlay config"),
  r("sessions.backend", "where a local session opens comes from the user or overlay config"),
  r("sessions.hc", "the herdr-core session options come from the user or overlay config"),
  r("sessions.remote", "the fetch timeout of a remote child's notice file comes from the user or overlay config"),
  r("sessions.blockedNoticeSeconds", "when a parent is told its child waits on the owner or for its answer comes from the user or overlay config"),
  r("sessions.worktree", "the branch prefix of a session's own worktree comes from the user or overlay config"),
  r("ceremony.checkpoint", "the checkpoint mode (human only; parent is refused) comes from the user or overlay config"),
  r("ceremony.reviewByOccasion", "the per-occasion reviewer thinking comes from the user or overlay config"),
  r("resources.sampleSeconds", "the sampling interval comes from the user or overlay config"),
  r("ladder.strongAbove", "the ladder comes from the user or overlay config"),
  r("ladder.childMaxTurns", "the ladder comes from the user or overlay config"),
  r("ladder.maxTurns", "the ladder comes from the user or overlay config"),
  r("ladder.contextCap", "the ladder comes from the user or overlay config"),
  r("ladder.reviewPanel", "the review panel's models come from the user or overlay config"),
  r("providers.*.ranks", "model ranks come from the user or overlay config"),
  r("providers.*.modelDataFrom", "it decides the reserve setup writes: user or overlay config only"),
  r("providers.*.strongAbove", "the ladder comes from the user or overlay config"),
  r("providers.*.childMaxTurns", "the ladder comes from the user or overlay config"),
  r("roles.*.strongAbove", "the ladder comes from the user or overlay config"),
  r("roles.*.childMaxTurns", "the ladder comes from the user or overlay config"),
  r("updates.packages", "it starts network calls: user or overlay config only"),
];

const RANK_POLICY_REPLACEMENT = "; a model that is not on the list needs a `reason` and must rank below the foreman";
const REMOVED_MODEL_KEYS: [string, string][] = [
  ["ladder.reviewerClimb.securityRung", ""],
  ["ladder.reviewerClimb", ""],
  ["ceremony.reviewModel", ""],
  ["ceremony.highStakes.model", ""],
  ["ceremony.reviewByOccasion.*.model", ""],
  ["providers.*.roles.*.strong", '; write "model": ["<everyday>:<level>", "<strongest>:<level>"]'],
  ["ladder.childPolicy", RANK_POLICY_REPLACEMENT],
  ["ladder.rolePolicy", RANK_POLICY_REPLACEMENT],
  ["ladder.equalOnStrongRisk", RANK_POLICY_REPLACEMENT],
  ["ladder.strongOnRevision", ""],
  ["providers.*.strongOnRevision", ""],
  ["roles.*.strongOnRevision", ""],
  ["ladder.sizing.enabled", "; put the model for risky work last"],
  ["ladder.sizing.strongRisks", "; put the model for risky work last"],
  ["ladder.sizing.topRisks", "; put the model for risky work last"],
  ["ladder.sizing.topRung", "; put the model for risky work last"],
  ["ladder.research.factCriticalRung", "; tag [research]"],
];

export function dropRemovedModelKeys(name: string, data: D, warnings: string[]): string[][] {
  const removed: string[][] = [];
  const visit = (node: V, keys: string[], prefix: string[], replacement: string): void => {
    if (!isDict(node)) return;
    for (const key of keys[0] === "*" ? [...node.keys()] : [keys[0]!]) {
      const path = [...prefix, key];
      if (keys.length > 1) visit(get(node, key), keys.slice(1), path, replacement);
      else if (node.delete(key)) {
        warnings.push(`${name} ${path.join(".")} removed${replacement}`);
        removed.push(path);
      }
    }
  };
  for (const [path, replacement] of REMOVED_MODEL_KEYS) visit(data, path.split("."), [], replacement);
  const ladder = get(data, "ladder");
  if (isDict(ladder)) for (const key of ["sizing", "research"]) {
    const group = get(ladder, key);
    if (isDict(group) && group.size === 0) ladder.delete(key);
  }
  return removed;
}
