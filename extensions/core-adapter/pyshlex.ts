// Python's `shlex.split(s)` (posix=True, comments=False; CPython 3.13 `shlex.py` `read_token`, statement by statement) for the ports of step 08 and later.
// Pure function. Export: `pyShlexSplit(s)`; it throws `ValueError` (pyjson.ts) with Python's texts `No closing quotation` and `No escaped character`.
// Characters are code points, as `StringIO.read(1)` reads them.
import { ValueError } from "./pyjson.ts";

const WORDCHARS = new Set(Array.from("abcdfeghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_ßàáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞ"));
const WHITESPACE = " \t\r\n";
const QUOTES = "'\"";

/** `shlex.split(s)`: the list of words. */
export function pyShlexSplit(s: string): string[] {
  const chars = Array.from(s);
  let at = 0;
  const tokens: string[] = [];
  /** `state`: " " between words, "a" in a word, a quote character or "\\" while inside one, null after the end. */
  let state: string | null = " ";
  for (;;) {
    // read_token
    let token = "";
    let quoted = false;
    let escapedstate = " ";
    for (;;) {
      const next = at < chars.length ? chars[at++]! : "";
      if (state === null) {
        token = "";
        break;
      } else if (state === " ") {
        if (next === "") {
          state = null;
          break;
        } else if (WHITESPACE.includes(next)) {
          if (token || quoted) break;
          continue;
        } else if (next === "\\") {
          escapedstate = "a";
          state = next;
        } else if (WORDCHARS.has(next)) {
          token = next;
          state = "a";
        } else if (QUOTES.includes(next)) {
          state = next;
        } else {
          token = next;
          state = "a";
        }
      } else if (QUOTES.includes(state)) {
        quoted = true;
        if (next === "") throw new ValueError("No closing quotation");
        if (next === state) state = "a";
        else if (next === "\\" && state === '"') {
          escapedstate = state;
          state = next;
        } else token += next;
      } else if (state === "\\") {
        if (next === "") throw new ValueError("No escaped character");
        if (QUOTES.includes(escapedstate) && next !== state && next !== escapedstate) token += state;
        token += next;
        state = escapedstate;
      } else {
        // state "a"
        if (next === "") {
          state = null;
          break;
        } else if (WHITESPACE.includes(next)) {
          state = " ";
          if (token || quoted) break;
          continue;
        } else if (QUOTES.includes(next)) state = next;
        else if (next === "\\") {
          escapedstate = "a";
          state = next;
        } else token += next;
      }
    }
    const result = !quoted && token === "" ? null : token;
    if (result === null) return tokens;
    tokens.push(result);
  }
}
