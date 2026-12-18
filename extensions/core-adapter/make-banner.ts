// Temporary TS twin of scripts/make_banner.py (step 12).
import * as path from "node:path";
import { isSandboxRefusal, pyFsError, pyOutput, pyPathPredicate } from "./hookio.ts";
import type { PortIo, PortOutput } from "./paritykit.ts";
import { PyOSError, pyRepr, PyUncaught } from "./pytext.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");

const BG = "#1b2733";
const CARD = "#243445";
const INK = "#f2f5f8";
const MUTED = "#9fb0c0";
const ACCENT = "#4fb3a6";
const OK = "#8bd17c";
const FONT = "-apple-system, 'Segoe UI', Helvetica, Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

const CREW = ["explorer", "builder", "reviewer"] as const;
const LEDGER = ["scope agreed", "change built", "review passed", "checks green"] as const;

export function buildSvg(): string {
  const o: string[] = [];
  const a = (line: string) => o.push(line);
  a('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1100 300" width="1100" height="300" role="img" aria-labelledby="t d">');
  a('<title id="t">pi-foreman</title>');
  a('<desc id="d">A foreman node connected to explorer, builder and reviewer nodes, next to a checklist with ticks.</desc>');
  a(`<rect width="1100" height="300" rx="16" fill="${BG}"/>`);
  a(`<text x="48" y="130" font-family="${FONT}" font-size="64" font-weight="700" fill="${INK}">pi-<tspan fill="${ACCENT}">foreman</tspan></text>`);
  a(`<text x="50" y="176" font-family="${FONT}" font-size="19" fill="${MUTED}">one foreman, a crew of focused agents,</text>`);
  a(`<text x="50" y="203" font-family="${FONT}" font-size="19" fill="${MUTED}">a checklist before done</text>`);
  // flow diagram: foreman node, lines fanning out to the crew column
  const fx = 440, fw = 110, fh = 44, fcy = 150;
  const nx = 620, nw = 120, nh = 40;
  const cys = CREW.map((_, i) => Math.round(fcy + (i - (CREW.length - 1) / 2) * 68));
  for (const cy of cys) {
    a(`<line x1="${fx + fw}" y1="${fcy}" x2="${nx}" y2="${cy}" stroke="${MUTED}" stroke-width="2" stroke-linecap="round"/>`);
  }
  a(`<rect x="${fx}" y="${fcy - Math.floor(fh / 2)}" width="${fw}" height="${fh}" rx="10" fill="${ACCENT}"/>`);
  a(`<text x="${fx + Math.floor(fw / 2)}" y="${fcy + 6}" text-anchor="middle" font-family="${FONT}" font-size="18" font-weight="700" fill="${BG}">foreman</text>`);
  for (let i = 0; i < CREW.length; i++) {
    const name = CREW[i]!;
    const cy = cys[i]!;
    a(`<rect x="${nx}" y="${cy - Math.floor(nh / 2)}" width="${nw}" height="${nh}" rx="10" fill="${BG}" stroke="${ACCENT}" stroke-width="2"/>`);
    a(`<text x="${nx + Math.floor(nw / 2)}" y="${cy + 6}" text-anchor="middle" font-family="${FONT}" font-size="16" fill="${INK}">${name}</text>`);
  }
  // ledger checklist card
  const lx = 800, ly = 36, lw = 252, lh = 228;
  a(`<rect x="${lx}" y="${ly}" width="${lw}" height="${lh}" rx="14" fill="${CARD}" stroke="${MUTED}" stroke-opacity="0.35"/>`);
  a(`<text x="${lx + 24}" y="${ly + 40}" font-family="${MONO}" font-size="16" letter-spacing="1" fill="${MUTED}">LEDGER</text>`);
  for (let i = 0; i < LEDGER.length; i++) {
    const item = LEDGER[i]!;
    const y = ly + 82 + i * 38;
    a(`<rect x="${lx + 24}" y="${y - 17}" width="24" height="24" rx="6" fill="none" stroke="${OK}" stroke-width="2"/>`);
    a(`<path d="M${lx + 30} ${y - 5} l5 5 l9 -11" fill="none" stroke="${OK}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`);
    a(`<text x="${lx + 62}" y="${y + 1}" font-family="${FONT}" font-size="18" fill="${INK}">${item}</text>`);
  }
  a("</svg>");
  return `${o.join("\n")}\n`;
}

const OS_CLASS: Record<string, string> = {
  "[Errno 17]": "FileExistsError",
  "[Errno 2]": "FileNotFoundError",
  "[Errno 21]": "IsADirectoryError",
  "[Errno 20]": "NotADirectoryError",
  "[Errno 1]": "PermissionError", "[Errno 13]": "PermissionError",
};

export async function main(argv: string[], io: PortIo): Promise<PortOutput> {
  const platform = process.platform;
  let out = path.join(io.packageRoot ?? ROOT, "banner.svg");
  const svg = Buffer.from(buildSvg(), "utf8");
  try {
    if (argv.includes("--check")) {
      if (pyPathPredicate(() => io.fs.exists(out), false)) {
        out = io.fs.resolve(out);
        if (io.fs.readFile(out).equals(svg)) return { exit: 0, stdout: "", stderr: "" };
      }
      return pyOutput({ exit: 1, stdout: "", stderr: "banner.svg is stale; run: python scripts/make_banner.py\n" }, platform, [], Boolean(io.stdoutSurrogateEscape));
    }
    out = io.fs.resolve(out);
    io.fs.writeFile(out, svg);
    return pyOutput({ exit: 0, stdout: `wrote ${out}\n`, stderr: "" }, platform, [], Boolean(io.stdoutSurrogateEscape));
  } catch (e) {
    if (isSandboxRefusal(e)) throw e;
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    // Path.read_bytes/write_text use open(), which reports CRT errno on Windows too.
    const err = platform === "win32" && (code === "ENOENT" || code === "ENOTDIR")
      ? new PyOSError(`[Errno 2] No such file or directory: ${pyRepr(out)}`)
      : platform === "win32" && (code === "EISDIR" || code === "EACCES" || code === "EPERM" || code === "EBUSY")
      ? new PyOSError(`[Errno 13] Permission denied: ${pyRepr(out)}`)
      : pyFsError(e, [out], platform === "win32" ? "linux" : platform);
    if (!(err instanceof PyOSError || err instanceof PyUncaught)) throw e;
    const type = err instanceof PyUncaught ? err.type : OS_CLASS[err.message.split("]", 1)[0] + "]"] ?? "OSError";
    return pyOutput({ exit: 1, stdout: "", stderr: `${type}: ${err.message}\n` }, platform, [], Boolean(io.stdoutSurrogateEscape));
  }
}
