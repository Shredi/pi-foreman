// The checkout's declared tasks as the judge sees them (docs/permissions.md "The judge"): the `scripts` of the nearest package.json and the text of the nearest
// justfile, found from the cwd upward to the session's worktree root. The code reads no command text: the files are sent whenever the judge may read files.
import * as fs from "node:fs";
import * as path from "node:path";
import { maskKeys, resolveReadable } from "./judgereads.ts";
import type { JudgeReadScope } from "./judgereads.ts";

/** One declared file as the judge gets it. */
export interface DeclaredFile {
  path: string;
  text: string;
}

export const MAX_DECLARED_CHARS = 4000;
const MAX_DECLARED_FILE_BYTES = 1024 * 1024;
const JUSTFILE_NAMES = ["justfile", "Justfile", ".justfile"];

const inside = (platform: string, child: string, root: string): boolean => {
  const f = platform === "darwin" || platform === "win32" ? (s: string) => s.toLowerCase() : (s: string) => s;
  const rel = path.relative(f(root), f(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** The text cut to at most `MAX_DECLARED_CHARS` on a line boundary, with a footer that names the file (no line numbers: a package.json block is re-serialised). */
export function cutDeclared(text: string, shown: string): string {
  if (text.length <= MAX_DECLARED_CHARS) return text;
  const head = text.slice(0, MAX_DECLARED_CHARS);
  const nl = head.lastIndexOf("\n");
  // a text whose first line alone is too long is cut inside that line
  const kept = text[MAX_DECLARED_CHARS] === "\n" ? head : nl > 0 ? head.slice(0, nl) : head;
  return `${kept}\n[cut: ask ${shown} to read the whole file]`;
}

/** The file at `abs` when judge reads may show it, it lies in the worktree (real path), is a regular file and at most 1 MiB; else undefined. */
function readDeclared(abs: string, scope: JudgeReadScope, worktreeReal: string): string | undefined {
  try {
    const res = resolveReadable(abs, scope);
    if (res.outcome !== "ok" || !res.real || !res.st) return undefined;
    if (!inside(scope.platform, res.real, worktreeReal) || !res.st.isFile() || res.st.size > BigInt(MAX_DECLARED_FILE_BYTES)) return undefined;
    return fs.readFileSync(res.real, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * The declared tasks of the checkout the cwd lies in: per kind (package.json scripts, justfile) the nearest file from the cwd up to `worktree`. A cwd outside the
 * worktree gives none. Masked like file reads; a file that is not shown (withheld, a link out, too big, not JSON, no `scripts` object) gives none for its kind.
 */
export function declaredTasks(scope: JudgeReadScope, worktree: string): DeclaredFile[] {
  const pf = scope.platform;
  let top: string;
  let start: string;
  try {
    top = fs.realpathSync.native(worktree);
    start = fs.realpathSync.native(scope.cwd);
  } catch {
    return [];
  }
  if (!inside(pf, start, top)) return [];
  const out: DeclaredFile[] = [];
  const kinds: { names: string[]; text: (raw: string) => string | undefined }[] = [
    {
      names: ["package.json"],
      text: (raw) => {
        try {
          const scripts = (JSON.parse(raw.replace(/^﻿/, "")) as { scripts?: unknown }).scripts;
          return scripts && typeof scripts === "object" && !Array.isArray(scripts) ? JSON.stringify(scripts, null, 2) : undefined;
        } catch {
          return undefined;
        }
      },
    },
    { names: JUSTFILE_NAMES, text: (raw) => raw },
  ];
  for (const kind of kinds) {
    for (let dir = start, prev = ""; dir !== prev && inside(pf, dir, top); prev = dir, dir = path.dirname(dir)) {
      const name = kind.names.find((n) => fs.existsSync(path.join(dir, n)));
      if (!name) continue;
      const abs = path.join(dir, name);
      const raw = readDeclared(abs, scope, top);
      const text = raw === undefined ? undefined : kind.text(raw);
      if (text !== undefined) {
        const shown = path.relative(top, abs).split(path.sep).join("/");
        out.push({ path: shown, text: cutDeclared(maskKeys(text), shown) });
      }
      break;
    }
  }
  return out;
}
