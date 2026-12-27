// Precondition-checked operations (design §5): Pi tools that run scripts/safe_ops.py.
// The script re-checks every precondition right before it acts; when one fails, nothing changes
// and the tool reports `precondition failed: <which>`. A missing Python, a timeout, a crash or
// unreadable output is a tool error, and nothing is done either.
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { disposableArchiveSummary } from "./archive-report.ts";
import { nativeResolver } from "./pathnorm.ts";
import { asciiJson } from "./payload.ts";
import { spawnScript } from "./board.ts";
import type { GitReadOp, PrOp } from "./gitpack.ts";
import type { Spawner } from "./spawn.ts";

/** Copy sources only. Remove with the parity recorder. */
export function parityCopySources(agentDir: string): string[] {
  const base = nativeResolver(agentDir);
  if (!base) return [];
  return ["corpus", "blobs"].flatMap((name) => {
    const expected = path.join(base, "pi-foreman", "state", "parity", name);
    const real = nativeResolver(expected);
    // Do not open a different folder if any part below the agent dir was redirected by a link.
    if (!real || path.relative(expected, real) !== "") return [];
    try { return fs.lstatSync(expected).isDirectory() ? [real] : []; } catch { return []; }
  });
}

export const SAFE_OP_TIMEOUT_MS = 120_000;
/** The worktree add op runs `npm ci` (up to NPM_TIMEOUT = 540 s in foreman_worktree_setup.py, the cap the session-open path uses) after `git worktree add`: its cap covers that plus a margin. */
export const WORKTREE_ADD_TIMEOUT_MS = 600_000;

export type SafeOp = "move" | "copy" | "worktree_remove" | "worktree_add";

export type SafeOpOutcome =
  | { kind: "ran"; result: Record<string, unknown> }
  | { kind: "precondition"; precondition: string; message: string }
  | { kind: "error"; message: string };

export interface RunSafeOpInput {
  python: string | null;
  script: string;
  op: SafeOp | GitReadOp | PrOp | "commit_ci";
  args: Record<string, unknown>;
  cwd: string;
  /** The merged `safety.ops` object. */
  config: unknown;
  env: Record<string, string>;
  spawner: Spawner;
  timeoutMs?: number;
  /** Agent dir of the calling process (for the parity recorder switch); default: Pi's. Never the child env. */
  agentDir?: string;
  /** Extra roots a `copy` source may sit under (the foreman's own handoff dirs); a top-level request key, never in `args`. */
  srcRoots?: string[];
  /** Approved real paths for a `copy` source; unlike srcRoots, the script must not follow a redirection of these roots. */
  pinnedSrcRoots?: string[];
  /** Extra roots a `copy` destination may sit under (a child's own scratch and kept out dir); a top-level request key, never in `args`. */
  dstRoots?: string[];
  /** `pr_comments` with `args.repo` needs no work tree (the PR poll CLI runs outside any checkout); a top-level request key, never in `config` or the model's `args`. */
  repoless?: boolean;
  /** `worktree_remove`: the host's verified-merged commit and its branch (selffinish.ts verifiedMergeFor); top-level request keys, set by the adapter only, never from the model's `args`. */
  verifiedMerged?: string;
  verifiedBranch?: string;
  /** `worktree_remove`: an absolute folder the worktree's `.workflow/` is copied to before the remove; a top-level request key, set by the adapter only (registry lookup), never from the model's `args`. */
  workflowArchive?: string;
  /** `worktree_remove`: `refs/remotes/*` names the worktree's HEAD may be contained in (containrefs.ts); a top-level request key, set by the adapter only, never from the model's `args`. */
  containRefs?: string[];
}

export async function runSafeOp(input: RunSafeOpInput): Promise<SafeOpOutcome> {
  if (!input.python) return { kind: "error", message: "no Python >= 3.13 found; nothing was done. Set python.path or PI_FOREMAN_PYTHON and run /foreman doctor." };
  const timeoutMs = input.timeoutMs ?? SAFE_OP_TIMEOUT_MS;
  const r = await spawnScript({
    spawner: input.spawner,
    python: input.python,
    script: input.script,
    args: [],
    agentDir: input.agentDir,
    key: `safe_ops:${input.op}`,
    options: {
      input: asciiJson({ op: input.op, args: input.args, cwd: input.cwd, config: input.config ?? {}, ...(input.op === "copy" && input.srcRoots?.length ? { srcRoots: input.srcRoots } : {}), ...(input.op === "copy" && input.pinnedSrcRoots?.length ? { pinnedSrcRoots: input.pinnedSrcRoots } : {}), ...(input.op === "copy" && input.dstRoots?.length ? { dstRoots: input.dstRoots } : {}), ...((input.op === "pr_comments" || input.op === "pr_status" || input.op === "pr_checks") && input.repoless === true ? { repoless: true } : {}), ...(input.op === "worktree_remove" && input.verifiedMerged && input.verifiedBranch ? { verifiedMerged: input.verifiedMerged, verifiedBranch: input.verifiedBranch } : {}), ...(input.op === "worktree_remove" && input.containRefs?.length ? { containRefs: input.containRefs } : {}), ...(input.op === "worktree_remove" && input.workflowArchive ? { workflowArchive: input.workflowArchive } : {}) }),
      env: input.env,
      cwd: input.cwd,
      timeoutMs,
    },
  });
  if (r.error) return { kind: "error", message: `safe_ops.py could not start (${r.error.message}); nothing was done.` };
  if (r.timedOut) return { kind: "error", message: `safe_ops.py gave no answer within ${timeoutMs / 1000} s; the state is unknown, check it before retrying.` };
  let out: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(r.stdout.trim().split(/\r?\n/).pop() ?? "");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) out = parsed as Record<string, unknown>;
  } catch {
    out = null;
  }
  if (r.code !== 0 || !out) return { kind: "error", message: `safe_ops.py failed (exit ${r.code}): ${r.stderr.trim().slice(-400) || "no output"}` };
  if (out.ok === true) return { kind: "ran", result: out };
  const message = typeof out.message === "string" ? out.message : "safe_ops.py refused";
  if (typeof out.precondition === "string") return { kind: "precondition", precondition: out.precondition, message };
  return { kind: "error", message };
}

const PATH_PROP = (description: string) => ({ type: "string", minLength: 1, description });

/** Tool table. `foremanOnly` tools are not registered in children and refuse there. */
export const SAFE_OP_TOOLS: { name: string; op: SafeOp; label: string; description: string; parameters: Record<string, unknown>; foremanOnly: boolean }[] = [
  {
    name: "foreman_move",
    op: "move",
    label: "Move (checked)",
    description:
      "Move or rename a file or directory inside the workspace without approval. Runs only when source and destination resolve inside the git workspace root, or the session working folder without git, the destination does not exist, neither is inside .git, and a tracked source is clean; uses `git mv` for tracked paths. Otherwise it changes nothing and returns `precondition failed: <which>`. The destination's parent folder must exist; create it first.",
    parameters: { type: "object", properties: { src: PATH_PROP("Source path, relative to the cwd or absolute."), dst: PATH_PROP("Destination path; must not exist. The destination's parent folder must exist; create it first.") }, required: ["src", "dst"], additionalProperties: false },
    foremanOnly: false,
  },
  {
    name: "foreman_copy",
    op: "copy",
    label: "Copy (checked)",
    description:
      "Copy a file or directory inside the workspace without approval and without overwriting. Runs only when both paths resolve inside the git workspace root, or the session working folder without git (the foreman may also copy from its own session handoff dir and from the kept output `$FOREMAN_OUT` of its own children, earlier runs too, into the workspace), the destination does not exist, neither is inside .git, the source has no symlinks and is under safety.ops.copyMaxBytes. A child's copy may also write into its own scratch dir and its own kept out dir (no other place outside the workspace), and may read from its own scratch dir, from the kept output of every child of the same parent session (earlier runs too, `$FOREMAN_OUT/..`) from the Pi install and bundled package roots, and from the Pi agent's pi-foreman/state/parity/corpus and pi-foreman/state/parity/blobs dirs; never from another session's output. Otherwise it changes nothing and returns `precondition failed: <which>`. The destination's parent folder must exist; create it first.",
    parameters: { type: "object", properties: { src: PATH_PROP("Source file or directory."), dst: PATH_PROP("Destination path; must not exist. The destination's parent folder must exist; create it first.") }, required: ["src", "dst"], additionalProperties: false },
    foremanOnly: false,
  },
  {
    name: "foreman_worktree_remove",
    op: "worktree_remove",
    label: "Remove worktree (checked)",
    description:
      "Remove a linked git worktree and delete its branch (`git branch -d`; a squash-merged branch is deleted against the verified commit), without approval. Runs only when the worktree is clean (no tracked changes; untracked and ignored files only under safety.ops.worktreeDisposable, such as node_modules/ or build output, which are deleted first; links are never followed), its HEAD is merged into the base branch or contained in its pushed upstream, or the PR host reports the branch's PR as merged with this exact head commit (the fact the session close uses), and no stash references its branch. A top-level `.workflow/` folder is copied to the session handoff dir (or a state folder) first and goes with the worktree only when the copy is complete; a worktree an open, pending or prune-closed session uses is refused. Never forces. Otherwise it changes nothing and returns `precondition failed: <which>`.",
    parameters: { type: "object", properties: { path: PATH_PROP("Path of the linked worktree.") }, required: ["path"], additionalProperties: false },
    foremanOnly: true,
  },
  {
    name: "foreman_worktree_add",
    op: "worktree_add",
    label: "Add worktree (checked)",
    description:
      "Create a linked git worktree for a parallel builder, without approval: a NEW branch `<sessions.worktree.branchPrefix>/<name>` and a NEW folder `<close.worktreeDir>/<name>`, made by the code behind `foreman_session_open {worktree: true}` (npm ci only when a lockfile is declared; no fetch). `base` is a local branch or commit (default: the branch checked out in the current folder). Refuses an existing branch or path, a bad base, a path outside the worktree dir and a detached HEAD without `base`; never checks out or moves an existing branch. Returns path, branch and base sha; launch the builder with `cwd` set to the path; `foreman_worktree_remove` cleans it up after the merge. Otherwise it changes nothing and returns `precondition failed: <which>`.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, maxLength: 40, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$", description: "Folder and branch name: 1-40 characters of A-Z a-z 0-9 . _ - starting with a letter or digit (a session label)." },
        base: { type: "string", minLength: 1, description: "Local branch or commit the new branch starts from (default: the current folder's branch)." },
      },
      required: ["name"],
      additionalProperties: false,
    },
    foremanOnly: true,
  },
];

export interface SafeOpsSession {
  python: string | null;
  isChild: boolean;
  /** The git tool pack is on: each call is traced as tool_pack (docs/tools.md). */
  packOn?: boolean;
  /** The merged `safety.ops` object. */
  opsConfig: unknown;
  /** The foreman's own handoff dirs (owned.ts ownHandoffDirs + its PI_FOREMAN_HANDOFF_DIR), from session state; ignored for a child. */
  handoffDirs?: string[];
  trace(rec: Record<string, unknown>): void;
}

export interface SafeOpsDeps {
  /** True when this process hosts a child session (tools marked foremanOnly are not registered). */
  isChild: boolean;
  session(ctx: ExtensionContext): Promise<SafeOpsSession>;
  script: string;
  spawner: Spawner;
  env(): Record<string, string>;
  /** A child's own scratch and kept out dir (launch binding); the only extra roots a child's copy may write into. */
  childDstRoots?(): string[];
  /** The extra read-only roots a child's copy may read from; missing ones are left out. */
  childSrcRoots?(): Promise<string[]>;
  /** Approved real paths of the parity recording dirs, checked before the script starts. */
  childPinnedSrcRoots?(): string[];
  timeoutMs?: number;
  /** Runs before the script (foreman git-config drift check); a block refuses the op. */
  preflight?(ctx: ExtensionContext, op: SafeOp, callId: string, params?: Record<string, unknown>): Promise<{ block: true; reason: string } | undefined>;
  /** `worktree_remove`: the verified-merged fact (host PR MERGED, head ref and sha match) for the worktree at `path`; undefined when there is none. */
  verifiedMerge?(ctx: ExtensionContext, path: string): Promise<{ sha: string; branch: string } | undefined>;
  /** `worktree_remove`: the remote-tracking refs of the session's standing checkouts and pushed branches (containrefs.ts); empty when there are none. */
  containRefs?(ctx: ExtensionContext): Promise<string[]>;
  /** `worktree_add`: record the new worktree in the session manifest after a successful creation. */
  recordWorktree?(ctx: ExtensionContext, worktree: { path: string; branch: string }): Promise<void>;
  /** `worktree_remove`: the registry's verdict for the worktree at `path`: a session still uses it (refused) or the folder its `.workflow/` is copied to. */
  workflowArchive?(ctx: ExtensionContext, path: string): { kind: "in_use"; label: string } | { kind: "unreadable" } | { kind: "archive"; dir: string };
}

export function registerSafeOps(pi: Pick<ExtensionAPI, "registerTool">, deps: SafeOpsDeps): string[] {
  const names: string[] = [];
  for (const t of SAFE_OP_TOOLS) {
    if (t.foremanOnly && deps.isChild) continue;
    names.push(t.name);
    pi.registerTool({
      name: t.name,
      label: t.label,
      description: t.description,
      // Plain JSON Schema: Pi validates schemas without the TypeBox marker the same way.
      parameters: t.parameters as never,
      async execute(id: string, params: Record<string, unknown>, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
        let s: SafeOpsSession;
        try {
          s = await deps.session(ctx);
        } catch (err) {
          return failure(`${t.name}: adapter error (${(err as Error).message}); nothing was done.`, { decision: "error" });
        }
        if (t.foremanOnly && s.isChild) {
          s.trace({ event: "safe_op", toolFamily: t.op, decision: "error" });
          return failure(`${t.name} is for the foreman only; nothing was done.`, { decision: "error" });
        }
        const pre = deps.preflight ? await deps.preflight(ctx, t.op, id, params) : undefined;
        if (pre) {
          s.trace({ event: "safe_op", toolFamily: t.op, decision: "blocked" });
          return failure(`${t.name}: ${pre.reason} Nothing was done.`, { decision: "blocked" });
        }
        if (s.packOn === true) s.trace({ event: "tool_pack", pack: "git", op: t.op });
        // R12 item 10: a foreman copy may read from its own handoff dirs. A child uses its extra copy source roots (a move gets none).
        const srcRoots = t.op !== "copy" ? [] : !s.isChild && !deps.isChild ? (s.handoffDirs ?? []) : s.isChild && deps.isChild ? await (deps.childSrcRoots?.() ?? Promise.resolve([])).catch((): string[] => []) : [];
        const pinnedSrcRoots = t.op === "copy" && s.isChild && deps.isChild ? deps.childPinnedSrcRoots?.() : undefined;
        // D249: a child's copy may write into its own scratch and kept out dir (launch binding), never into any other dir outside the workspace.
        const dstRoots = t.op === "copy" && s.isChild && deps.isChild ? (deps.childDstRoots?.() ?? []) : [];
        let archive: string | undefined;
        if (t.op === "worktree_remove" && !s.isChild && typeof params.path === "string" && deps.workflowArchive) {
          const plan = deps.workflowArchive(ctx, params.path);
          if (plan.kind === "in_use") {
            s.trace({ event: "safe_op", toolFamily: t.op, decision: "precondition_failed", precondition: "worktree_in_use" });
            return failure(`${t.name}: worktree_in_use: session ${plan.label} uses the worktree. Nothing was changed; close that session first.`, { decision: "precondition_failed", precondition: "worktree_in_use" });
          }
          if (plan.kind === "unreadable") {
            s.trace({ event: "safe_op", toolFamily: t.op, decision: "precondition_failed", precondition: "registry_unreadable" });
            return failure(`${t.name}: registry_unreadable: the session registry exists but cannot be read, so the worktree's users are unknown. Nothing was changed.`, { decision: "precondition_failed", precondition: "registry_unreadable" });
          }
          archive = plan.dir;
        }
        const run = (fact?: { sha: string; branch: string }, refs?: string[]) => runSafeOp({ python: s.python, script: deps.script, op: t.op, args: params, cwd: ctx.cwd, config: s.opsConfig, env: deps.env(), spawner: deps.spawner, timeoutMs: deps.timeoutMs ?? (t.op === "worktree_add" ? WORKTREE_ADD_TIMEOUT_MS : undefined), ...(srcRoots.length ? { srcRoots } : {}), pinnedSrcRoots, ...(dstRoots.length ? { dstRoots } : {}), ...(fact ? { verifiedMerged: fact.sha, verifiedBranch: fact.branch } : {}), ...(refs?.length ? { containRefs: refs } : {}), ...(archive ? { workflowArchive: archive } : {}) });
        let outcome = await run();
        // The PR-host lookup runs only after the script refused with not_merged, then the op is retried once with the fact.
        const notMerged = () => outcome.kind === "precondition" && outcome.precondition === "not_merged" && t.op === "worktree_remove" && !s.isChild && typeof params.path === "string";
        let refs: string[] = [];
        if (notMerged() && deps.containRefs) {
          refs = await deps.containRefs(ctx).catch((): string[] => []);
          if (refs.length) outcome = await run(undefined, refs);
        }
        if (notMerged() && deps.verifiedMerge) {
          const fact = await deps.verifiedMerge(ctx, params.path as string).catch(() => undefined);
          if (fact) outcome = await run(fact, refs);
        }
        if (outcome.kind === "ran") {
          s.trace({ event: "safe_op", toolFamily: t.op, decision: "ran" });
          if (t.op === "worktree_add" && deps.recordWorktree) {
            const { path, branch } = outcome.result;
            if (typeof path === "string" && typeof branch === "string") {
              try {
                await deps.recordWorktree(ctx, { path, branch });
              } catch (e) {
                s.trace({ event: "manifest_record_failed", kind: "worktree", error: e instanceof Error ? e.message : String(e) });
              }
            }
          }
          return { content: [{ type: "text" as const, text: `${t.name}: done. ${summary(outcome.result)}` }], details: { decision: "ran", result: outcome.result } };
        }
        if (outcome.kind === "precondition") {
          s.trace({ event: "safe_op", toolFamily: t.op, decision: "precondition_failed", precondition: outcome.precondition });
          return failure(`${t.name}: ${outcome.message}. Nothing was changed; the normal tools (with approval) remain available.`, { decision: "precondition_failed", precondition: outcome.precondition });
        }
        s.trace({ event: "safe_op", toolFamily: t.op, decision: "error" });
        return failure(`${t.name}: ${outcome.message}`, { decision: "error" });
      },
    } as never);
  }
  return names;
}

function failure(text: string, details: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], details, isError: true };
}

function summary(r: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const k of ["action", "src", "dst", "path", "branch", "base", "baseSha", "install", "branchDeleted", "branchMessage", "bytes", "files"]) {
    if (r[k] !== undefined && r[k] !== null) parts.push(`${k}=${typeof r[k] === "string" ? r[k] : JSON.stringify(r[k])}`);
  }
  const wa = r.workflowArchive as { dir?: unknown; files?: unknown } | undefined;
  if (wa && typeof wa === "object" && typeof wa.dir === "string") {
    const omitted = disposableArchiveSummary(wa, true);
    parts.push(`workflowArchive=${wa.dir} (${typeof wa.files === "number" ? wa.files : 0} files)${omitted ? `; ${omitted}` : ""}`);
  }
  return parts.join(" ");
}
