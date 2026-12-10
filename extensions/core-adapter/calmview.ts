// Calm view (docs/sessions.md#calm-view): an optional view where pi-foreman's wait notes, wake notices and write/edit rows draw one dim line each;
// Ctrl+O (or a click on a tool row) shows the full text again. Off by default; off draws exactly as Pi does without this module.
// The switch is `/foreman calm on|off|status` and the start option `pi --calm`, kept per session in a custom entry. The module registers
// no context, system or prompt hook: renderers change drawing only (the model reads the same text in both views).
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { CALM_ENTRY, CALM_EVENT, CALM_FLAG, FOLD_MESSAGES, FOLD_TOOLS, foldsMessage, latestCalm, messageLine, messageText, toolLine } from "./calmview-core.ts";

/** One dim line, clipped to the width it is drawn in. */
class OneLine implements Component {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
  render(width: number): string[] {
    return [truncateToWidth(this.text, Math.max(1, width))];
  }
  invalidate(): void {}
}

export interface CalmView {
  /** `/foreman calm on|off|status`. */
  command(args: string, ctx: ExtensionCommandContext): void;
}

/** Registers the flag, the renderers and the session start hook; returns the command handler the `/foreman` dispatcher calls. */
export function register(pi: ExtensionAPI): CalmView {
  let on = false;

  pi.registerFlag(CALM_FLAG, { type: "boolean", description: "Start with pi-foreman's calm view on (one dim line for wait notes, wake notices and file edits; Ctrl+O expands)." });

  // Message rows: Pi's default box when off or expanded (undefined), else one line.
  for (const type of FOLD_MESSAGES) {
    pi.registerMessageRenderer(type, (message, options, theme) => {
      if (!on || options.expanded || !foldsMessage(message.customType, message.details)) return undefined;
      return new OneLine(theme.fg("dim", messageLine(message.customType, messageText(message.content))));
    });
  }

  // Tool rows: only write and edit are wrapped; every other tool gets the renderers Pi would use (the same object).
  // Pi hands a renderer the component it drew last (`context.lastComponent`). After a fold that is our one-line Text, which the
  // built-in write/edit renderers cannot reuse (they throw), so the inner one never gets it: it gets its own last component or none.
  const slots = new Map<string, { component: unknown; folded: boolean }>();
  const SLOTS_MAX = 2000;
  const slotKey = (ctx: { toolCallId?: string }, slot: string): string => `${ctx.toolCallId ?? ""}:${slot}`;
  const markFolded = (key: string): void => {
    const mem = slots.get(key);
    if (mem) mem.folded = true;
    else {
      if (slots.size >= SLOTS_MAX) slots.delete(slots.keys().next().value as string);
      slots.set(key, { component: undefined, folded: true });
    }
  };
  const callInner = (key: string, call: (lastComponent: unknown) => unknown): Component => {
    const mem = slots.get(key);
    const out = call(mem && !mem.folded ? mem.component : undefined);
    if (slots.size >= SLOTS_MAX && !slots.has(key)) slots.delete(slots.keys().next().value as string);
    slots.set(key, { component: out, folded: false });
    return out as Component;
  };
  pi.registerToolRenderer((name, next) => {
    const inner = next();
    if (!inner || !FOLD_TOOLS.includes(name)) return inner;
    type Row = { expanded: boolean; isError: boolean; toolCallId?: string };
    const folds = (ctx: Row): boolean => on && !ctx.expanded && !ctx.isError;
    return {
      ...inner,
      ...(inner.renderCall
        ? {
            renderCall: (args: unknown, theme: { fg(color: string, text: string): string }, ctx: Row): Component => {
              const key = slotKey(ctx, "call");
              if (folds(ctx)) {
                markFolded(key);
                return new OneLine(theme.fg("dim", toolLine(name, args)));
              }
              return callInner(key, (last) => inner.renderCall!(args as never, theme as never, { ...ctx, lastComponent: last } as never));
            },
          }
        : {}),
      ...(inner.renderResult
        ? {
            renderResult: (result: unknown, options: unknown, theme: unknown, ctx: Row): Component => {
              const key = slotKey(ctx, "result");
              if (folds(ctx)) {
                markFolded(key);
                return new Text("", 0, 0);
              }
              return callInner(key, (last) => inner.renderResult!(result as never, options as never, theme as never, { ...ctx, lastComponent: last } as never));
            },
          }
        : {}),
    };
  });

  // The state of this session: the last calm entry of the branch, else the start option. Other sessions' entries never count.
  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    const restored = latestCalm((ctx.sessionManager.getBranch?.() ?? []) as unknown[]);
    on = restored ?? pi.getFlag(CALM_FLAG) === true;
    pi.events.emit(CALM_EVENT, { on });
  });

  function set(next: boolean, ctx: ExtensionCommandContext): void {
    on = next;
    pi.appendEntry(CALM_ENTRY, { on });
    pi.events.emit(CALM_EVENT, { on });
    // Pi redraws a row only when its expansion changes: flip it and flip back, so every shrunk row draws again with the new state.
    const expanded = ctx.ui.getToolsExpanded();
    ctx.ui.setToolsExpanded(!expanded);
    ctx.ui.setToolsExpanded(expanded);
    ctx.ui.notify(`pi-foreman calm view ${next ? "on" : "off"}`, "info");
  }

  return {
    command(args, ctx) {
      const arg = args.trim();
      if (arg === "status") {
        ctx.ui.notify(`pi-foreman calm view: ${on ? "on" : "off"}`, "info");
        return;
      }
      if (arg !== "on" && arg !== "off") {
        ctx.ui.notify("Usage: /foreman calm on | off | status", "warning");
        return;
      }
      set(arg === "on", ctx);
    },
  };
}
