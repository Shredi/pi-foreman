// node:path for file names that are not UTF-8. On POSIX a port writes such a raw byte as the lone surrogate U+DC00 + byte (`os.fsdecode`). Node's path functions keep it,
// Bun's turn every lone surrogate into U+FFFD, which is the name of another file. `rawPath` gives Node's answer on both, `win32` and `posix` included; on Windows it is node:path itself.
import * as path from "node:path";

const LONE = /[\ud800-\udfff]/u;

/** Each lone surrogate, and the mark itself, as U+0001 and four hex digits: never a separator or a dot, so a path keeps its parts. */
const hide = (s: string): string => s.replace(/[\u0001\ud800-\udfff]/gu, (c) => `\u0001${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
const show = (s: string): string => s.replace(/\u0001([0-9a-f]{4})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));

function keep(m: path.PlatformPath): path.PlatformPath {
  const text = (parts: string[], f: (...parts: string[]) => string): string => (parts.some((p) => LONE.test(p)) ? show(f(...parts.map(hide))) : f(...parts));
  return {
    ...m,
    resolve: (...parts) => text(parts, (...p) => m.resolve(...p)),
    join: (...parts) => text(parts, (...p) => m.join(...p)),
    normalize: (p) => text([p], (x) => m.normalize(x!)),
    dirname: (p) => text([p], (x) => m.dirname(x!)),
    basename: (p, suffix) => (suffix === undefined ? text([p], (x) => m.basename(x!)) : text([p, suffix], (x, s) => m.basename(x!, s))),
    relative: (from, to) => text([from, to], (a, b) => m.relative(a!, b!)),
    parse: (p) => {
      if (!LONE.test(p)) return m.parse(p);
      const v = m.parse(hide(p));
      return { root: show(v.root), dir: show(v.dir), base: show(v.base), ext: show(v.ext), name: show(v.name) };
    },
  };
}

const posix = keep(path.posix);
const win32 = keep(path.win32);

export const rawPath: path.PlatformPath = process.platform === "win32" ? path : { ...posix, posix, win32 };
