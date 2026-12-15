// Replay-only: hold the callback for Git's result identity at the second review's run end.
// This gives the driver an explicit recording barrier without a production delay knob or any shared temp files.
import cp from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function reviewComparisonLag(pi: ExtensionAPI): void {
  const marker = process.env.FOREMAN_REPLAY_COMPARISON_RELEASE;
  if (!marker || process.env.PI_SUBAGENT_CHILD === "1") return;
  const turnLog = process.env.FOREMAN_REPLAY_TURN_LOG;
  if (turnLog) {
    pi.on("before_agent_start", (event) => {
      appendFileSync(turnLog, `${JSON.stringify({
        messageType: event.messageType,
        customType: event.messageType === "custom" ? event.message.customType : null,
      })}\n`);
    });
  }
  const execFile = cp.execFile;
  let armed = false;
  for (const channel of ["subagent:async-complete", "subagent:foreground-complete"]) {
    pi.events.on(channel, (data: unknown) => {
      // The event bus invokes its listeners synchronously; the adapter's recorder runs on reviewSync afterward.
      const end = data as { summary?: string; results?: { output?: string; summary?: string }[] };
      if ([end.summary, ...(end.results ?? []).flatMap((r) => [r.output, r.summary])].some((text) => text?.includes("comparison-result-2"))) armed = true;
    });
  }
  cp.execFile = function (...args: unknown[]) {
    const argv = args[1];
    const done = args.at(-1);
    if (armed && args[0] === "git" && Array.isArray(argv) && argv.join(" ") === "rev-parse --show-toplevel" && typeof done === "function") {
      armed = false;
      args[args.length - 1] = (...out: unknown[]) => {
        writeFileSync(`${marker}.held`, "1");
        const deadline = Date.now() + 30_000;
        const release = () => {
          if (existsSync(marker) || Date.now() >= deadline) done(...out);
          else setTimeout(release, 25);
        };
        release();
      };
    }
    return Reflect.apply(execFile, cp, args);
  } as typeof cp.execFile;
  syncBuiltinESMExports();
  pi.on("session_shutdown", () => {
    cp.execFile = execFile;
    syncBuiltinESMExports();
  });
}
