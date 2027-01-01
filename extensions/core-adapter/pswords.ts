// The words of a PowerShell line, for the gate's path checks (guard round 2, step 4). No cmdlet knowledge: every word is a candidate path. Quotes and backtick
// escapes are honoured; `;` `|` `&` `<` `>` (so every redirect operator), the brackets and comma of PowerShell and `=` (an assignment, `-Path=x`, `@{Path='x'}`) end a word; a home spelling at the start of a
// word (`~`, `$HOME`, `$env:USERPROFILE`, `${env:USERPROFILE}`, `%USERPROFILE%`) is the home folder; each word is resolved against the cwd to its long name form (`longForm`), with the case it was written in (the checks fold case themselves).
import * as path from "node:path";
import { longForm, nativeResolver, type Resolver } from "./pathnorm.ts";
import { physicalTarget } from "./pathrules.ts";
import { psCommentEnd, psCommentReadings, psCommentStart, psDoubleQuote, psSingleQuote, psTypographicDash, psWhiteSpace } from "./pschars.ts";

/** Characters that end an unquoted word besides white space. */
const ENDS = new Set([";", "|", "&", "<", ">", "(", ")", "{", "}", ",", "="]);
const HOME = /^(?:~|\$home|\$env:userprofile|\$\{env:userprofile\}|%userprofile%)/i;
/** A parameter written `-Name:value`: the value is the word. */
const PARAM = /^-[A-Za-z]+:(?=[^\s;|&<>])/;

const lineEnd = (c?: string): boolean => c === "\n" || c === "\r";
const gluedDot = (c?: string): boolean => c === "$" || c === '"' || c === "'";

function pathDiffers(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const c = line[i], next = line[i + 1];
    if ((c > "\x7f" && (psSingleQuote(c) || psDoubleQuote(c) || psWhiteSpace(c) || psTypographicDash(c))) ||
        (c === "\r" && next !== "\n") || (c === "`" && (psWhiteSpace(next) || next === "\r")) || (c === "." && gluedDot(next))) return true;
  }
  return false;
}

export interface PhysicalPsWord { text: string; path: string }

/**
 * The absolute paths of the words of `line`, in order, without repeats. Both separators are accepted (off win32 `\` becomes `/`); on win32 the result has
 * backslash separators and the spelling's case. A drive-relative word (`D:x` on win32) resolves like any other word, lexically. An empty line has no words.
 * `physical` receives additional literal spellings for write checks, separately from the original list the other floors read.
 * `skipComments` adds readings that skip comments after the original readings.
 */
export function psWords(line: string, cwd: string, home: string, platform: string, real: Resolver = nativeResolver, physical?: PhysicalPsWord[], skipComments = true): string[] {
  const out = new Set<string>();
  const seen = new Set<string>();
  const emit = (buf: string): void => {
    // a repeated spelling is resolved once; PowerShell takes `\` as a separator on every platform
    if (buf && !buf.includes("\0") && !seen.has(buf)) {
      seen.add(buf);
      const win = platform === "win32";
      const x = win ? path.win32 : path.posix;
      const word = win ? buf : buf.replace(/\\/g, "/");
      const long = longForm(platform, x.resolve(cwd, word), real);
      const text = win ? long.replace(/\//g, "\\") : long;
      out.add(text);
      if (physical && !/[$%@]/.test(word)) {
        const other = physicalTarget(platform, cwd, word, real);
        if (other !== null && other !== text) physical.push({ text, path: other });
      }
    }
  };
  const read = (exact: boolean, comments?: "spaced" | "glued"): void => {
    const single = exact ? psSingleQuote : (c?: string) => c === "'";
    const double = exact ? psDoubleQuote : (c?: string) => c === '"';
    const blank = (c?: string): boolean => lineEnd(c) || ((exact || (c !== undefined && c <= "\x7f")) && psWhiteSpace(c));
    const n = line.length;
    let i = 0;
    while (i < n) {
      if (comments && psCommentStart(line, i, comments === "glued")) {
        i = psCommentEnd(line, i);
        continue;
      }
      if (blank(line[i]) || ENDS.has(line[i])) {
        i++;
        continue;
      }
      if (exact && line[i] === "`" && blank(line[i + 1])) {
        i += line[i + 1] === "\r" && line[i + 2] === "\n" ? 3 : 2;
        continue;
      }
      const prefix = exact && psTypographicDash(line[i]) ? `-${line.slice(i + 1, i + 64)}` : line.slice(i, i + 64);
      const param = PARAM.exec(prefix);
      if (param && (!exact || !blank(line[i + param[0].length]))) i += param[0].length;
      if (exact && line[i] === "." && gluedDot(line[i + 1])) {
        emit(".");
        i++;
      }
      let buf = "";
      let quote: ((c?: string) => boolean) | null = null;
      // A single-quoted word is not expanded, but the provider still expands its leading `~`.
      const opening = double(line[i]) ? double : single(line[i]) ? single : null;
      const q = opening ? 1 : 0;
      const m = HOME.exec(line.slice(i + q, i + q + 24));
      if (m && (opening !== single || m[0] === "~")) {
        const next = line[i + q + m[0].length];
        if (next === undefined || next === "/" || next === "\\" || blank(next) || ENDS.has(next) || double(next) || single(next)) {
          buf = home;
          quote = opening;
          i += q + m[0].length;
        }
      }
      let k = i;
      for (; k < n; k++) {
        const ch = line[k];
        if (quote) {
          if (quote(ch)) {
            if (quote(line[k + 1])) buf += line[++k];
            else quote = null;
          } else if (quote === double && ch === "`" && k + 1 < n) buf += line[++k];
          else buf += ch;
        } else if (double(ch)) quote = double;
        else if (single(ch)) quote = single;
        else if (ch === "`") {
          if (line[k + 1] === "\r" && line[k + 2] === "\n") k += 2;
          else if (k + 1 < n && line[k + 1] === "\n") k++;
          else if (k + 1 < n) buf += line[++k];
        } else if (blank(ch) || ENDS.has(ch) || (comments && psCommentStart(line, k, comments === "glued", true))) break;
        else buf += ch;
      }
      i = k;
      emit(buf);
    }
  };
  read(false);
  if (pathDiffers(line)) read(true);
  if (skipComments) for (const comments of psCommentReadings(line)) read(true, comments);
  return [...out];
}
