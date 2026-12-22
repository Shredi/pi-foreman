// The tool calls beside a judged call in one assistant message (docs/permissions.md "What it may read"). Pi preflights all calls of a message (`tool_call` handlers) before any of them runs,
// so the judge of a run cannot find a file that a `write` call of the same message creates. The facts come from structured tool-call fields only (`{type: "toolCall", id, name, arguments}`
// of the assistant message, Pi docs/message-types.md); no command text is read. Pi's write and edit tools resolve their path as `toolPath` does.
import { toolPath, toolPathCandidates } from "./pathnorm.ts";
import type { SiblingFacts } from "./judgereads.ts";

/** Pi's built-in tools that change nothing: a message that holds only these besides the write cannot change the written file before the run. */
const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);

interface ToolCallItem {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  arguments?: unknown;
}

/** The last assistant message of the branch that holds the tool call `toolCallId`; undefined when none does. */
function messageOf(branch: readonly unknown[], toolCallId: string): ToolCallItem[] | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i] as { type?: unknown; message?: { role?: unknown; content?: unknown } } | null;
    if (!e || e.type !== "message" || e.message?.role !== "assistant" || !Array.isArray(e.message.content)) continue;
    const calls = (e.message.content as ToolCallItem[]).filter((c) => c && c.type === "toolCall");
    if (calls.some((c) => c.id === toolCallId)) return calls;
  }
  return undefined;
}

/**
 * What the other tool calls of the assistant message of `toolCallId` do to files. `branch` is `ctx.sessionManager.getBranch()`. Undefined when no message holds that call (then reads are as they
 * were). The judged call itself is left out; calls before and after it in the message count alike.
 */
export function siblingFacts(branch: readonly unknown[], toolCallId: string, cwd: string, home: string, platform: string): SiblingFacts | undefined {
  const calls = messageOf(branch, toolCallId);
  if (!calls) return undefined;
  const facts: SiblingFacts = { writes: [], edits: [], other: 0, changes: false };
  for (const c of calls) {
    if (c.id === toolCallId) continue;
    const name = typeof c.name === "string" ? c.name : "";
    if (READ_TOOLS.has(name)) continue;
    const args = (c.arguments && typeof c.arguments === "object" ? c.arguments : {}) as Record<string, unknown>;
    if (name === "write" || name === "edit") {
      facts.changes = true;
      if (name === "edit" && typeof args.path === "string") {
        const candidates = toolPathCandidates(args.path, cwd, home, platform);
        if (candidates) facts.edits.push(...candidates);
        else facts.other++;
      } else {
        const p = typeof args.path === "string" ? toolPath(args.path, cwd, home, platform) : null;
        if (p === null) facts.other++;
        else if (typeof args.content === "string") facts.writes.push({ path: p, content: args.content });
        else facts.edits.push(p);
      }
    } else facts.other++;
  }
  return facts;
}
