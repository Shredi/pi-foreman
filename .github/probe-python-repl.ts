// Temporary one-time probe: what Python without a script does on Windows with a null stdin. Reports only, never fails.
import { spawn } from "node:child_process";
import * as os from "node:os";

const user = os.userInfo().username;

function mask(line: string): string {
  let out = line
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/(?:[A-Za-z]:|\\)\\[^"'\r\n]*|[A-Za-z]:\/[^"'\r\n]*/g, "<path>")
    .replace(/(?<![\w.<])\/(?:[\w.-]+\/)+[\w.-]*/g, "<path>");
  if (user.length > 2) out = out.replace(new RegExp(user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "<user>");
  return out.trim().slice(0, 200);
}

function run(tag: string, args: string[], basicRepl: string | null, keep: boolean): Promise<void> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PYTHON_BASIC_REPL"));
  if (basicRepl !== null) env.PYTHON_BASIC_REPL = basicRepl;
  return new Promise((resolve) => {
    const child = spawn("python", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env });
    let bytes = 0;
    let firstError = "";
    let shown = "";
    let killed = false;
    const reader = () => {
      let rest = "";
      return (chunk: Buffer) => {
        bytes += chunk.length;
        if (keep) shown = (shown + chunk.toString("utf8")).slice(0, 200);
        if (firstError) return;
        const lines = (rest + chunk.toString("utf8")).split("\n");
        rest = (lines.pop() ?? "").slice(-4000);
        const hit = lines.find((l) => /Error\b|Exception\b/.test(l));
        if (hit) firstError = mask(hit);
      };
    };
    child.stdout.on("data", reader());
    child.stderr.on("data", reader());
    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
    }, 5000);
    child.on("error", (e) => {
      clearTimeout(timer);
      console.log(`probe ${tag}: start failed: ${mask(e.message)}`);
      resolve();
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const end = killed ? "killed after 5 s" : `exit ${code ?? signal}`;
      const output = keep ? `, output ${JSON.stringify(mask(shown))}` : "";
      console.log(`probe ${tag}: ${end}, ${bytes} bytes, first error line ${JSON.stringify(firstError)}${output}`);
      resolve();
    });
  });
}

console.log(`probe platform ${process.platform} ${os.release()}`);
await run("isatty", ["-c", "import os, sys; print(sys.version.split()[0], 'isatty(0)', os.isatty(0))"], null, true);
await run("repl without the variable", [], null, false);
await run("repl with PYTHON_BASIC_REPL=1", [], "1", false);
