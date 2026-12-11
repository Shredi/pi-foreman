// `shlex.shlex(text, posix=True, punctuation_chars=";&|()")` with `whitespace_split = True` (and `escape = ""` when asked), iterated to a list: a port of CPython's
// `shlex.read_token` state machine (3.13 and 3.14 have the same one), for ledger_bind.py's `ledger_cli_targets` (step 05 of the ts move). Characters are code points,
// as Python reads them. Temporary migration code (removed with the Python scripts).
import { ValueError } from "./pyjson.ts";

/** `ValueError("No closing quotation")` / `ValueError("No escaped character")`. */
export class ShlexValueError extends Error {}

const WORDCHARS_BASE =
  "abcdfeghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_" + "ßàáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿ" + "ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞ" + "~-./*?=";
const PUNCTUATION = ";&|()";
const WORDCHARS = new Set(Array.from(WORDCHARS_BASE).filter((c) => !PUNCTUATION.includes(c)));
const WHITESPACE = " \t\r\n";
const QUOTES = "'\"";
const COMMENTERS = "#";
const ESCAPEDQUOTES = '"';

/** `list(shlex)` of `text`; throws ShlexValueError where Python raises ValueError. `escape` is the lexer's escape characters ("\\" by default, "" on Windows). */
export function shlexSplit(text: string, escape: string): string[] {
  const chars = Array.from(text);
  let pos = 0;
  const pushback: string[] = [];
  let state: string | null = " ";
  const isEscape = (c: string): boolean => escape.includes(c); // only ever asked for a character, never for the empty string
  const readline = (): void => {
    // StringIO.readline: up to and including the next "\n" (the program removes them first, but the port keeps the rule)
    while (pos < chars.length) if (chars[pos++] === "\n") break;
  };
  /** One `read_token`: the token, or null at the end of the input. */
  const readToken = (): string | null => {
    let quoted = false;
    let escapedstate = " ";
    let token = "";
    for (;;) {
      const nextchar = pushback.length > 0 ? pushback.pop()! : pos < chars.length ? chars[pos++]! : "";
      if (state === null) {
        token = "";
        break;
      } else if (state === " ") {
        if (!nextchar) {
          state = null;
          break;
        } else if (WHITESPACE.includes(nextchar)) {
          if (token || quoted) break;
          continue;
        } else if (COMMENTERS.includes(nextchar)) {
          readline();
        } else if (isEscape(nextchar)) {
          escapedstate = "a";
          state = nextchar;
        } else if (WORDCHARS.has(nextchar)) {
          token = nextchar;
          state = "a";
        } else if (PUNCTUATION.includes(nextchar)) {
          token = nextchar;
          state = "c";
        } else if (QUOTES.includes(nextchar)) {
          state = nextchar;
        } else {
          // whitespace_split
          token = nextchar;
          state = "a";
        }
      } else if (QUOTES.includes(state)) {
        quoted = true;
        if (!nextchar) throw new ShlexValueError("No closing quotation");
        if (nextchar === state) {
          state = "a";
        } else if (isEscape(nextchar) && ESCAPEDQUOTES.includes(state)) {
          escapedstate = state;
          state = nextchar;
        } else {
          token += nextchar;
        }
      } else if (escape !== "" && isEscape(state)) {
        if (!nextchar) throw new ShlexValueError("No escaped character");
        if (QUOTES.includes(escapedstate) && nextchar !== state && nextchar !== escapedstate) token += state;
        token += nextchar;
        state = escapedstate;
      } else if (state === "a" || state === "c") {
        if (!nextchar) {
          state = null;
          break;
        } else if (WHITESPACE.includes(nextchar)) {
          state = " ";
          if (token || quoted) break;
          continue;
        } else if (COMMENTERS.includes(nextchar)) {
          readline();
          state = " ";
          if (token || quoted) break;
          continue;
        } else if (state === "c") {
          if (PUNCTUATION.includes(nextchar)) {
            token += nextchar;
          } else {
            if (!WHITESPACE.includes(nextchar)) pushback.push(nextchar);
            state = " ";
            break;
          }
        } else if (QUOTES.includes(nextchar)) {
          state = nextchar;
        } else if (isEscape(nextchar)) {
          escapedstate = "a";
          state = nextchar;
        } else {
          // wordchars, quotes and whitespace_split: any character that is no punctuation
          if (WORDCHARS.has(nextchar) || !PUNCTUATION.includes(nextchar)) {
            token += nextchar;
          } else {
            pushback.push(nextchar);
            state = " ";
            if (token || quoted) break;
            continue;
          }
        }
      }
    }
    return token === "" && !quoted ? null : token;
  };
  const out: string[] = [];
  for (;;) {
    const t = readToken();
    if (t === null) return out;
    out.push(t);
  }
}

// Python's `shlex.split(s)` (posix=True, comments=False; CPython 3.13 `shlex.py` `read_token`, statement by statement) for the ports of step 08 and later.
// Pure function. Export: `pyShlexSplit(s)`; it throws `ValueError` (pyjson.ts) with Python's texts `No closing quotation` and `No escaped character`.
// Characters are code points, as `StringIO.read(1)` reads them.
const SPLIT_WORDCHARS = new Set(Array.from("abcdfeghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_ßàáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞ"));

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
        } else if (SPLIT_WORDCHARS.has(next)) {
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
