// The close sequence ends a child's hc terminal for good: `hc keep <t> --off` before the child exits, so the kept shell does not replace the exited program (D290). An owner /quit or a crash never gets here, so those panes stay kept.
import { spawn } from "node:child_process";

export const RELEASE_PANE_TIMEOUT_MS = 5000;

type Env = Record<string, string | undefined>;

/** Run `hc keep <terminal> --off` for this session's hc terminal; false when it has none or the call failed. Never throws, never waits longer than `timeoutMs`. */
export function releasePane(env: Env, timeoutMs: number = RELEASE_PANE_TIMEOUT_MS): Promise<boolean> {
  const terminal = (env.HERDR_PANE_ID ?? "").trim() ? "" : (env.HC_TERMINAL_ID ?? "").trim();
  if (!terminal) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      child?.kill();
      finish(false);
    }, timeoutMs);
    try {
      child = spawn(env.HC_BIN?.trim() || "hc", ["keep", terminal, "--off"], { shell: false, windowsHide: true, stdio: "ignore", env: env as NodeJS.ProcessEnv });
    } catch {
      finish(false);
      return;
    }
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));
  });
}
