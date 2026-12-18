// The slice of Python's argparse (3.13) that core/scripts/ledger.py uses, ported statement by statement (step 02 of the ts move): option and positional
// classification, abbreviations, `--`, `-fPATH` / `-f=PATH` / `--file=PATH`, nargs None / "?" / 0 / PARSER, sub-parsers, required checks, the usage, error and help
// texts (help is wrapped to the terminal width, `COLUMNS` as `shutil.get_terminal_size` reads it) and exit code 2. Pure: no I/O. Temporary migration code.
import { closestMatch } from "./pydifflib.ts";
import { pyIntParse, pyRepr } from "./pytext.ts";

export const SUPPRESS = "==SUPPRESS==";
const UNRECOGNIZED = "_unrecognized_args";

export interface Action {
  optionStrings: string[];
  /** `SUPPRESS` stores nothing. */
  dest: string;
  /** null: one argument; "?" optional; "A..." the sub-command and everything after it; 0 none. */
  nargs: null | "?" | "A..." | 0;
  kind: "store" | "storeTrue" | "append" | "help" | "parsers";
  help?: string;
  /** `metavar=`: the name shown for the value (default: the upper-cased dest). */
  metavar?: string;
  required: boolean;
  default: unknown;
  type?: { name: string; parse(raw: string): unknown };
  /** The parsers action: name -> parser, and the help rows of the names. */
  parsers?: Map<string, Parser>;
  choiceHelp?: { name: string; help: string }[];
}

export const pyIntArg: { name: "int"; parse(raw: string): bigint } = {
  name: "int",
  parse(raw) {
    const value = pyIntParse(raw);
    if (value === null) throw new Error(`invalid int value: ${pyRepr(raw)}`);
    return value;
  },
};

export type Namespace = Map<string, unknown>;

/** The end of the program: exit code and what it wrote. */
export class ArgExit extends Error {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  constructor(code: number, stdout: string, stderr: string) {
    super(`exit ${code}`);
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

class ArgumentError extends Error {
  readonly action: Action | null;
  constructor(action: Action | null, message: string) {
    super(action && actionName(action) ? `argument ${actionName(action)}: ${message}` : message);
    this.action = action;
  }
}

function actionName(a: Action): string | null {
  if (a.optionStrings.length > 0) return a.optionStrings.join("/");
  if (a.dest !== SUPPRESS) return a.dest;
  if (a.parsers) return `{${[...a.parsers.keys()].join(",")}}`;
  return null;
}

type OptTuple = [Action | null, string, string | null, string | null];

const NEGATIVE_NUMBER = /^-\p{Nd}+(?=\n?$)|^-\p{Nd}*\.\p{Nd}+(?=\n?$)/u;

export class Parser {
  readonly actions: Action[] = [];
  private readonly optionMap = new Map<string, Action>();
  readonly defaults = new Map<string, unknown>();
  readonly prog: string;
  readonly description: string | undefined;
  readonly columns: number;
  /** `addHelp` false is `add_help=False`: a parser made only to be another parser's `parents` entry (see `addParser`). */
  constructor(prog: string, description?: string, columns: number = 80, addHelp: boolean = true) {
    this.prog = prog;
    this.description = description;
    this.columns = columns;
    if (addHelp) this.addOption(["-h", "--help"], { kind: "help", dest: SUPPRESS, nargs: 0, default: SUPPRESS, help: "show this help message and exit" });
  }

  addOption(optionStrings: string[], o: { kind: Action["kind"]; dest: string; nargs: Action["nargs"]; default: unknown; help?: string; metavar?: string; required?: boolean; type?: Action["type"] }): Action {
    const a: Action = {
      optionStrings, dest: o.dest, nargs: o.nargs, kind: o.kind, required: o.required ?? false, default: o.default,
      ...(o.help ? { help: o.help } : {}), ...(o.metavar ? { metavar: o.metavar } : {}), ...(o.type ? { type: o.type } : {}),
    };
    this.actions.push(a);
    for (const s of optionStrings) this.optionMap.set(s, a);
    return a;
  }

  /** `_add_container_actions` of one parent. */
  addParentActions(parent: Parser): void {
    for (const a of parent.actions) {
      this.actions.push(a);
      for (const o of a.optionStrings) this.optionMap.set(o, a);
    }
    for (const [k, v] of parent.defaults) this.defaults.set(k, v);
  }

  addPositional(dest: string, nargs: Action["nargs"], help?: string): Action {
    const a: Action = { optionStrings: [], dest, nargs, kind: "store", required: nargs === null, default: null, ...(help ? { help } : {}) };
    this.actions.push(a);
    return a;
  }

  addSubparsers(dest: string): Action {
    const a: Action = { optionStrings: [], dest, nargs: "A...", kind: "parsers", required: false, default: null, parsers: new Map(), choiceHelp: [] };
    this.actions.push(a);
    return a;
  }

  /**
   * `parents=[...]`: the actions of each parent are shared (the same objects, in order) by the new parser, after its own `-h`. `help` undefined is a
   * `add_parser(name)` without `help=`: the name is a choice but has no row in the help of the parent.
   */
  addParser(sub: Action, name: string, help: string | undefined, parents: readonly Parser[] = []): Parser {
    const p = new Parser(`${this.prog} ${name}`, undefined, this.columns);
    for (const parent of parents) p.addParentActions(parent);
    sub.parsers!.set(name, p);
    if (help !== undefined) sub.choiceHelp!.push({ name, help });
    return p;
  }

  positionalActions(): Action[] {
    return this.actions.filter((a) => a.optionStrings.length === 0);
  }

  // ---------------------------------------------------------------------------------------------- formatting

  /** `format_usage()`: the usage text ends with one newline. */
  formatUsage(): string {
    return `${new Formatter(this).usage().replace(/^\n+|\n+$/g, "")}\n`;
  }
  formatHelp(): string {
    return new Formatter(this).help();
  }
  error(message: string): never {
    throw new ArgExit(2, "", `${this.formatUsage()}${this.prog}: error: ${message}\n`);
  }

  // ---------------------------------------------------------------------------------------------- parsing

  /** `parse_args`: unrecognized arguments are an error of this parser. */
  parseArgs(args: string[]): Namespace {
    const [ns, extras] = this.parseKnownArgs(args, null);
    if (extras.length > 0) this.error(`unrecognized arguments: ${extras.join(" ")}`);
    return ns;
  }

  parseKnownArgs(args: string[], namespace: Namespace | null): [Namespace, string[]] {
    const ns: Namespace = namespace ?? new Map();
    for (const a of this.actions) {
      if (a.dest !== SUPPRESS && !ns.has(a.dest) && a.default !== SUPPRESS) ns.set(a.dest, a.default);
    }
    for (const [k, v] of this.defaults) if (!ns.has(k)) ns.set(k, v);
    let extras: string[];
    try {
      extras = this.parseKnownArgsInner([...args], ns);
    } catch (e) {
      if (e instanceof ArgumentError) this.error(e.message);
      throw e;
    }
    const un = ns.get(UNRECOGNIZED);
    if (un !== undefined) {
      extras.push(...(un as string[]));
      ns.delete(UNRECOGNIZED);
    }
    return [ns, extras];
  }

  private parseOptional(arg: string): OptTuple[] | null {
    if (!arg) return null;
    if (arg[0] !== "-") return null;
    const direct = this.optionMap.get(arg);
    if (direct) return [[direct, arg, null, null]];
    if (arg.length === 1) return null;
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      const head = arg.slice(0, eq);
      const hit = this.optionMap.get(head);
      if (hit) return [[hit, head, "=", arg.slice(eq + 1)]];
    }
    const tuples = this.optionTuples(arg);
    if (tuples.length > 0) return tuples;
    if (NEGATIVE_NUMBER.test(arg)) return null;
    if (arg.includes(" ")) return null;
    return [[null, arg, null, null]];
  }

  private optionTuples(arg: string): OptTuple[] {
    const out: OptTuple[] = [];
    const split = (): [string, string | null, string | null] => {
      const eq = arg.indexOf("=");
      return eq < 0 ? [arg, null, null] : [arg.slice(0, eq), "=", arg.slice(eq + 1)];
    };
    if (arg[0] === "-" && arg[1] === "-") {
      const [prefix, sep, explicit] = split();
      for (const [name, action] of this.optionMap) if (name.startsWith(prefix)) out.push([action, name, sep, explicit]);
    } else {
      const [prefix, sep, explicit] = split();
      const shortPrefix = arg.slice(0, 2);
      const shortExplicit = arg.slice(2);
      for (const [name, action] of this.optionMap) {
        if (name === shortPrefix) out.push([action, name, "", shortExplicit]);
        else if (name.startsWith(prefix)) out.push([action, name, sep, explicit]);
      }
    }
    return out;
  }

  private nargsPattern(a: Action): string {
    const option = a.optionStrings.length > 0;
    if (a.nargs === null) return option ? "([A])" : "(-*A-*)";
    if (a.nargs === "?") return option ? "(A?)" : "(-*A?-*)";
    if (a.nargs === "A...") return option ? "(A[AO]*)" : "(-*A[-AO]*)";
    return option ? `([AO]{${a.nargs}})` : `((?:-*A){${a.nargs}}-*)`;
  }

  private matchArgument(a: Action, pattern: string): number {
    const m = new RegExp(`^${this.nargsPattern(a)}`).exec(pattern);
    if (!m) {
      const msg = a.nargs === null ? "expected one argument" : a.nargs === "?" ? "expected at most one argument" : `expected ${String(a.nargs)} arguments`;
      throw new ArgumentError(a, msg);
    }
    return m[1]!.length;
  }

  private matchPartial(actions: Action[], pattern: string): number[] {
    for (let i = actions.length; i > 0; i--) {
      const re = new RegExp(`^${actions.slice(0, i).map((a) => this.nargsPattern(a)).join("")}`);
      const m = re.exec(pattern);
      if (m) {
        const result = m.slice(1).map((g) => g.length);
        const end = m[0].length;
        if (end < pattern.length && pattern[end] === "O") while (result.length > 0 && !result[result.length - 1]) result.pop();
        return result;
      }
    }
    return [];
  }

  private getValues(a: Action, strings: string[]): unknown {
    if (strings.length === 0 && a.nargs === "?") return a.optionStrings.length > 0 ? undefined : a.default;
    if (strings.length === 1 && (a.nargs === null || a.nargs === "?")) {
      const raw = strings[0]!;
      if (!a.type) return raw;
      try {
        return a.type.parse(raw);
      } catch {
        throw new ArgumentError(a, `invalid ${a.type.name} value: ${pyRepr(raw)}`);
      }
    }
    if (a.nargs === "A...") {
      const name = strings[0]!;
      if (!a.parsers!.has(name)) {
        // CPython 3.15 / current 3.13.x: quoted choices, and a close match is suggested (suggest_on_error is on); 3.13.5-3.13.12 and 3.14 print less, see the
        // parity test "known parity exception: argparse invalid-choice quoting"
        const choices = [...a.parsers!.keys()];
        const closest = closestMatch(name, choices);
        const hint = closest === null ? "" : `, maybe you meant ${pyRepr(closest)}?`;
        throw new ArgumentError(a, `invalid choice: ${pyRepr(name)}${hint} (choose from ${choices.map(pyRepr).join(", ")})`);
      }
      return [...strings];
    }
    return strings;
  }

  private parseKnownArgsInner(argStrings: string[], ns: Namespace): string[] {
    const optionIndices = new Map<number, OptTuple[]>();
    const parts: string[] = [];
    for (let i = 0; i < argStrings.length; i++) {
      const s = argStrings[i]!;
      if (s === "--") {
        parts.push("-");
        for (i++; i < argStrings.length; i++) parts.push("A");
      } else {
        const t = this.parseOptional(s);
        if (t === null) parts.push("A");
        else {
          optionIndices.set(i, t);
          parts.push("O");
        }
      }
    }
    const pattern = parts.join("");
    const seen = new Set<Action>();
    const extras: string[] = [];

    const takeAction = (a: Action, strings: string[]): void => {
      seen.add(a);
      const value = this.getValues(a, strings);
      if (a.kind === "help") throw new ArgExit(0, this.formatHelp(), "");
      if (a.kind === "storeTrue") ns.set(a.dest, true);
      else if (a.kind === "store") ns.set(a.dest, value === undefined ? null : value);
      else if (a.kind === "append") ns.set(a.dest, [...((ns.get(a.dest) as unknown[] | null | undefined) ?? []), value === undefined ? null : value]);
      else {
        const [name, ...rest] = value as string[];
        if (a.dest !== SUPPRESS) ns.set(a.dest, name!);
        const sub = a.parsers!.get(name!)!;
        const [subNs, subExtras] = sub.parseKnownArgs(rest, null);
        for (const [k, v] of subNs) ns.set(k, v);
        if (subExtras.length > 0) {
          const cur = (ns.get(UNRECOGNIZED) as string[] | undefined) ?? [];
          cur.push(...subExtras);
          ns.set(UNRECOGNIZED, cur);
        }
      }
    };

    const consumeOptional = (startIndex: number): number => {
      const tuples = optionIndices.get(startIndex)!;
      if (tuples.length > 1) {
        const options = tuples.map((t) => t[1]).join(", ");
        throw new ArgumentError(null, `ambiguous option: ${argStrings[startIndex]} could match ${options}`);
      }
      let [action, optionString, sep, explicit] = tuples[0]!;
      const actionTuples: [Action, string[]][] = [];
      let stop = startIndex + 1;
      for (;;) {
        if (action === null) {
          extras.push(argStrings[startIndex]!);
          return startIndex + 1;
        }
        if (explicit !== null) {
          const argCount = this.matchArgument(action, "A");
          if (argCount === 0 && optionString[1] !== "-" && explicit !== "") {
            if (sep || explicit[0] === "-") throw new ArgumentError(action, `ignored explicit argument ${pyRepr(explicit)}`);
            actionTuples.push([action, []]);
            const char = optionString[0]!;
            optionString = char + explicit[0]!;
            const next = this.optionMap.get(optionString);
            if (next) {
              action = next;
              explicit = explicit.slice(1);
              if (!explicit) {
                sep = null;
                explicit = null;
              } else if (explicit[0] === "=") {
                sep = "=";
                explicit = explicit.slice(1);
              } else sep = "";
            } else {
              extras.push(char + explicit);
              stop = startIndex + 1;
              break;
            }
          } else if (argCount === 1) {
            stop = startIndex + 1;
            actionTuples.push([action, [explicit]]);
            break;
          } else {
            throw new ArgumentError(action, `ignored explicit argument ${pyRepr(explicit)}`);
          }
        } else {
          const start = startIndex + 1;
          const argCount = this.matchArgument(action, pattern.slice(start));
          stop = start + argCount;
          actionTuples.push([action, argStrings.slice(start, stop)]);
          break;
        }
      }
      for (const [a, strings] of actionTuples) takeAction(a, strings);
      return stop;
    };

    let positionals = this.positionalActions();
    const consumePositionals = (startIndex: number): number => {
      const counts = this.matchPartial(positionals, pattern.slice(startIndex));
      for (let k = 0; k < counts.length; k++) {
        const a = positionals[k]!;
        const count = counts[k]!;
        const args = argStrings.slice(startIndex, startIndex + count);
        if (a.nargs === "A...") {
          if (pattern[startIndex] === "-") args.splice(args.indexOf("--"), 1);
        } else if (pattern.slice(startIndex, startIndex + count).includes("-")) {
          args.splice(args.indexOf("--"), 1);
        }
        startIndex += count;
        takeAction(a, args);
      }
      positionals = positionals.slice(counts.length);
      return startIndex;
    };

    let startIndex = 0;
    const maxOption = optionIndices.size > 0 ? Math.max(...optionIndices.keys()) : -1;
    while (startIndex <= maxOption) {
      let next = startIndex;
      while (next <= maxOption) {
        if (optionIndices.has(next)) break;
        next++;
      }
      if (startIndex !== next) {
        const end = consumePositionals(startIndex);
        if (end > startIndex) {
          startIndex = end;
          continue;
        }
        startIndex = end;
      }
      if (!optionIndices.has(startIndex)) {
        extras.push(...argStrings.slice(startIndex, next));
        startIndex = next;
      }
      startIndex = consumeOptional(startIndex);
    }
    const stopIndex = consumePositionals(startIndex);
    extras.push(...argStrings.slice(stopIndex));

    const required: string[] = [];
    for (const a of this.actions) if (!seen.has(a) && a.required) required.push(actionName(a) ?? "");
    if (required.length > 0) throw new ArgumentError(null, `the following arguments are required: ${required.join(", ")}`);
    return extras;
  }
}

// -------------------------------------------------------------------------------------------------- HelpFormatter

/** `textwrap.wrap` (default options) for text without hyphenated words: single-space chunks, greedy fill, a word longer than the width is cut at the line's room. */
function wrap(text: string, width: number): string[] {
  const chunks = text.split(/( )/).filter((c) => c !== "").reverse();
  const lines: string[] = [];
  while (chunks.length > 0) {
    const cur: string[] = [];
    let curLen = 0;
    if (chunks[chunks.length - 1]!.trim() === "" && lines.length > 0) chunks.pop();
    while (chunks.length > 0) {
      const l = chunks[chunks.length - 1]!.length;
      if (curLen + l <= width) {
        cur.push(chunks.pop()!);
        curLen += l;
      } else break;
    }
    if (chunks.length > 0 && chunks[chunks.length - 1]!.length > width) {
      const spaceLeft = width < 1 ? 1 : width - curLen;
      const top = chunks[chunks.length - 1]!;
      cur.push(top.slice(0, spaceLeft));
      chunks[chunks.length - 1] = top.slice(spaceLeft);
    }
    if (cur.length > 0 && cur[cur.length - 1]!.trim() === "") cur.pop();
    if (cur.length > 0) lines.push(cur.join(""));
  }
  return lines;
}

class Formatter {
  private readonly width: number;
  private readonly maxHelpPosition: number;
  private indent = 0;
  private actionMaxLength = 0;
  private readonly p: Parser;
  constructor(p: Parser) {
    this.p = p;
    this.width = p.columns - 2;
    this.maxHelpPosition = Math.min(24, Math.max(this.width - 20, 4));
  }

  private metavar(a: Action): string {
    if (a.parsers) return `{${[...a.parsers.keys()].join(",")}}`;
    if (a.metavar) return a.metavar;
    return a.optionStrings.length > 0 ? a.dest.toUpperCase() : a.dest;
  }
  private formatArgs(a: Action): string {
    const mv = this.metavar(a);
    if (a.nargs === null) return mv;
    if (a.nargs === "?") return `[${mv}]`;
    if (a.nargs === "A...") return `${mv} ...`;
    return Array(a.nargs).fill(mv).join(" ");
  }
  private usageParts(actions: Action[]): string[] {
    const parts: string[] = [];
    for (const a of actions) {
      if (a.optionStrings.length === 0) parts.push(this.formatArgs(a));
      else {
        const first = a.optionStrings[0]!;
        let part = a.nargs === 0 ? first : `${first} ${this.formatArgs(a)}`;
        if (!a.required) part = `[${part}]`;
        parts.push(part);
      }
    }
    return parts;
  }
  private invocation(a: Action): string {
    if (a.optionStrings.length === 0) return this.metavar(a);
    if (a.nargs === 0) return a.optionStrings.join(", ");
    return `${a.optionStrings.join(", ")} ${this.formatArgs(a)}`;
  }

  usage(): string {
    return this.formatUsage("usage: ");
  }

  private formatUsage(prefix: string): string {
    const prog = this.p.prog;
    const optionals = this.p.actions.filter((a) => a.optionStrings.length > 0);
    const positionals = this.p.actions.filter((a) => a.optionStrings.length === 0);
    let usage = [prog, [...this.usageParts([...optionals, ...positionals])].join(" ")].filter((s) => s).join(" ");
    const textWidth = this.width - this.indent;
    if (prefix.length + usage.length > textWidth) {
      const optParts = this.usageParts(optionals);
      const posParts = this.usageParts(positionals);
      const getLines = (parts: string[], indent: string, pre: string | null = null): string[] => {
        const lines: string[] = [];
        let line: string[] = [];
        let lineLen = pre !== null ? pre.length - 1 : indent.length - 1;
        for (const part of parts) {
          if (lineLen + 1 + part.length > textWidth && line.length > 0) {
            lines.push(indent + line.join(" "));
            line = [];
            lineLen = indent.length - 1;
          }
          line.push(part);
          lineLen += part.length + 1;
        }
        if (line.length > 0) lines.push(indent + line.join(" "));
        if (pre !== null) lines[0] = lines[0]!.slice(indent.length);
        return lines;
      };
      let lines: string[];
      if (prefix.length + prog.length <= 0.75 * textWidth) {
        const indent = " ".repeat(prefix.length + prog.length + 1);
        if (optParts.length > 0) {
          lines = getLines([prog, ...optParts], indent, prefix);
          lines.push(...getLines(posParts, indent));
        } else if (posParts.length > 0) lines = getLines([prog, ...posParts], indent, prefix);
        else lines = [prog];
      } else {
        const indent = " ".repeat(prefix.length);
        lines = getLines([...optParts, ...posParts], indent);
        if (lines.length > 1) {
          lines = [...getLines(optParts, indent), ...getLines(posParts, indent)];
        }
        lines = [prog, ...lines];
      }
      usage = lines.join("\n");
    }
    return `${prefix}${usage}\n\n`;
  }

  private formatAction(a: Action, sub = false): string {
    const helpPosition = Math.min(this.actionMaxLength + 2, this.maxHelpPosition);
    const helpWidth = Math.max(this.width - helpPosition, 11);
    const actionWidth = helpPosition - this.indent - 2;
    let header = this.invocation(a);
    let indentFirst = 0;
    let out = "";
    if (!a.help) {
      out = `${" ".repeat(this.indent)}${header}\n`;
    } else if (header.length <= actionWidth) {
      out = `${" ".repeat(this.indent)}${header.padEnd(actionWidth)}  `;
    } else {
      out = `${" ".repeat(this.indent)}${header}\n`;
      indentFirst = helpPosition;
    }
    if (a.help && a.help.trim()) {
      const lines = wrap(a.help.replace(/[ \t\n\r\f\v]+/g, " ").trim(), helpWidth);
      out += `${" ".repeat(indentFirst)}${lines[0]}\n`;
      for (const line of lines.slice(1)) out += `${" ".repeat(helpPosition)}${line}\n`;
    }
    header = "";
    if (a.choiceHelp && !sub) {
      this.indent += 2;
      for (const c of a.choiceHelp) out += this.formatAction({ optionStrings: [], dest: c.name, nargs: null, kind: "store", required: false, default: null, help: c.help }, true);
      this.indent -= 2;
    }
    return out;
  }

  private addArgument(a: Action, maxLen: { v: number }): void {
    let len = this.invocation(a).length + this.indent;
    if (a.choiceHelp) for (const c of a.choiceHelp) len = Math.max(len, c.name.length + this.indent + 2);
    maxLen.v = Math.max(maxLen.v, len);
  }

  help(): string {
    let out = this.usage();
    if (this.p.description) {
      const textWidth = Math.max(this.width - this.indent, 11);
      out += `${wrap(this.p.description.replace(/[ \t\n\r\f\v]+/g, " ").trim(), textWidth).join("\n")}\n\n`;
    }
    // Section widths are computed over both groups before either is formatted, like `add_argument` calls before `format_help` joins the parts.
    const pos = this.p.actions.filter((a) => a.optionStrings.length === 0);
    const opt = this.p.actions.filter((a) => a.optionStrings.length > 0);
    this.indent = 2;
    const maxLen = { v: 0 };
    for (const a of [...pos, ...opt]) this.addArgument(a, maxLen);
    this.actionMaxLength = maxLen.v;
    this.indent = 0;
    const render = (title: string, actions: Action[]): string => {
      if (actions.length === 0) return "";
      this.indent += 2;
      const body = actions.map((a) => this.formatAction(a)).join("");
      this.indent -= 2;
      return `\n${title}:\n${body}\n`;
    };
    out += render("positional arguments", pos) + render("options", opt);
    out = out.replace(/\n\n\n+/g, "\n\n");
    return `${out.replace(/^\n+|\n+$/g, "")}\n`;
  }
}

/** `shutil.get_terminal_size().columns` without a terminal: `COLUMNS` when `int()` reads it as a positive integer, else 80. */
export function terminalColumns(env: Record<string, string | undefined>): number {
  const n = env.COLUMNS === undefined ? null : pyIntParse(env.COLUMNS);
  return n !== null && n > 0n ? Number(n > 2n ** 31n ? 2n ** 31n : n) : 80;
}
