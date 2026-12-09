// Seeded generator of ledger text, item lines and ledger.py argv for the parity tests of the ledger port (same seed, same output).
import { ALPHABET } from "./_fuzz-gen.ts";
import { mulberry32 } from "./_prng.ts";

type Rnd = () => number;
const pick = <T>(rnd: Rnd, xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;

const INDENT = ["", "", "", " ", "  ", "\t", "\u3000", " ", "\u0085", "\u001f", "\ufeff"];
const BULLET = ["-", "-", "-", "*", "+", ""];
const BOX = ["[ ]", "[ ]", "[ ]", "[x]", "[X]", "[~]", "[?]", "[]", "[  ]", "[é]", "[😀]"];
const GAP = [" ", " ", " ", "  ", "\t", "", "\u3000"];
const IDS = ["1", "2", "3", "4", "5", "V", "10", "007", "٣", "0", "x"];
const DEFERRED = ["", "", "", "", "deferred: r — ", "deferred: a — b — ", "deferred:  — ", "deferred: r - "];
const AFTER = [". ", ". ", ". ", ".", ".\t", ". x", ".x", " "];
const TEXT_CLASSES = ["quotes", "wide", "digits", "tab", "combining", "casefold", "backslash", "nel", "lineSep", "paraSep", "loneCr"] as const;
const EOL = ["\n", "\n", "\n", "\r\n", "\r", "\u2028", "\u0085", "\f"];

/** A text fragment: plain words mixed with tokens that trip Python-vs-JS differences. */
export function genText(rnd: Rnd, maxTokens = 3): string {
  const n = Math.floor(rnd() * (maxTokens + 1));
  const parts: string[] = [];
  for (let i = 0; i < n; i++) parts.push(rnd() < 0.5 ? pick(rnd, ["alpha", "beta gamma", "x", "- [ ] fake", "1."]) : pick(rnd, ALPHABET[pick(rnd, TEXT_CLASSES)]));
  return parts.join(rnd() < 0.5 ? " " : "");
}

/** One line (no eol): mostly item-shaped, sometimes broken, sometimes a fence or prose; `big` lines sit around the 1000-character limit. */
export function genLine(rnd: Rnd, idx = 0): string {
  const r = rnd();
  if (idx > 0 && r < 0.7) {
    // a well-formed item with a unique id, so most runs find their item
    const box = pick(rnd, ["[ ]", "[ ]", "[ ]", "[x]", "[~]"]);
    const dflt = box === "[~]" ? "deferred: r \u2014 " : "";
    const head = `${pick(rnd, ["", "", "", "  ", "\t"])}${pick(rnd, ["-", "-", "*"])} ${box} ${dflt}${idx}. `;
    let line = head + genText(rnd);
    if (rnd() < 0.05) line += "x".repeat(Math.max(0, 1000 - Array.from(line).length + Math.floor(rnd() * 5) - 3));
    return line;
  }
  if (r < 0.06) return pick(rnd, INDENT) + "```" + pick(rnd, ["", "js", " "]);
  if (r < 0.1) return genText(rnd, 4);
  const head = `${pick(rnd, INDENT)}${pick(rnd, BULLET)}${pick(rnd, GAP) === "" ? "" : " "}${pick(rnd, BOX)}${pick(rnd, GAP)}${pick(rnd, DEFERRED)}${pick(rnd, IDS)}${pick(rnd, AFTER)}`;
  let line = head + genText(rnd);
  if (rnd() < 0.06) line += "x".repeat(Math.max(0, 1000 - Array.from(line).length + Math.floor(rnd() * 5) - 3));
  return line;
}

/** A ledger: 0..12 lines joined by an eol (mostly one kind per file), with or without a final eol. */
export function genLedger(rnd: Rnd): string {
  const n = Math.floor(rnd() * 13);
  const eol = pick(rnd, EOL);
  const lines: string[] = [];
  for (let i = 0; i < n; i++) lines.push(rnd() < 0.9 ? genLine(rnd, i + 1) : "- [ ] V. verify");
  if (rnd() < 0.85) lines.splice(Math.floor(rnd() * (lines.length + 1)), 0, "- [ ] V. verify");
  return lines.map((l, i) => l + (i < lines.length - 1 || rnd() < 0.7 ? (rnd() < 0.9 ? eol : pick(rnd, EOL)) : "")).join("");
}

export interface GenRun {
  ledger: string;
  argv: string[];
}

/** One run: a generated ledger and an argv of any of the five commands (ids taken from the ledger most of the time). */
export function genRun(seed: number): GenRun {
  const rnd = mulberry32(seed * 7919 + 3);
  const ledger = genLedger(rnd);
  const ids = [...ledger.matchAll(/(\d+|V)\./g)].map((m) => m[1]!);
  const id = (): string => (rnd() < 0.75 && ids.length > 0 ? pick(rnd, ids) : pick(rnd, ["1", "2", "9", "V", "v", "0", "x", "", "-1", "٣", "99999"]));
  const text = (): string => (rnd() < 0.08 ? "t".repeat(950 + Math.floor(rnd() * 100)) : rnd() < 0.05 ? genText(rnd) + "\n" : genText(rnd));
  const f = ["-f", "LEDGER-x.md"];
  const cmd = pick(rnd, ["status", "mark", "mark", "defer", "add", "note", "note"]);
  const tail: string[] = [];
  if (cmd === "mark") {
    tail.push(id());
    if (rnd() < 0.5) tail.push(text());
    if (rnd() < 0.3) tail.push("--verifier");
  } else if (cmd === "defer" || cmd === "note") tail.push(id(), text());
  else if (cmd === "add") tail.push(text());
  return { ledger, argv: rnd() < 0.2 ? [cmd, ...tail, ...f] : [...f, cmd, ...tail] };
}

/** A line for the regex batch: item-shaped, with a final newline sometimes. */
export function genRegexLine(seed: number, i: number): string {
  const rnd = mulberry32(seed * 104729 + i * 31 + 5);
  const line = genLine(rnd);
  return rnd() < 0.15 ? line + pick(rnd, ["\n", "\r\n", "\r", "\n\n"]) : line;
}
