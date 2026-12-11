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

  // A host that lacks an optional API (a test rig's fake pi, an older Pi) gets the part of calm view that API carries; the rest is skipped.
  if (typeof pi.registerFlag === "function") {
    pi.registerFlag(CALM_FLAG, { type: "boolean", description: "Start with pi-foreman's calm view on (one dim line for wait notes, wake notices and file edits; Ctrl+O expands)." });
  }

  // Message rows: Pi's default box when off or expanded (undefined), else one line.
  if (typeof pi.registerMessageRenderer === "function") {
    for (const type of FOLD_MESSAGES) {
      pi.registerMessageRenderer(type, (message, options, theme) => {
        if (!on || options.expanded || !foldsMessage(message.customType, message.details)) return undefined;
        return new OneLine(theme.fg("dim", messageLine(message.customType, messageText(message.content))));
      });
    }
  }

  // Tool rows: only write and edit are wrapped; every other tool gets the renderers Pi would use (the same object).
  // Pi hands a renderer the component it drew last (`context.lastComponent`). A folded row's component is our one-line Text, which the
  // built-in write/edit renderers cannot reuse (they throw), so the inner one gets undefined in its place. Every other context is passed
  // on as Pi gave it, the same object, so with calm view off the inner renderer sees exactly what Pi sees.
  const folded = new WeakSet<object>();
  type Row = { expanded: boolean; isError: boolean; toolCallId?: string; lastComponent?: unknown };
  const forInner = <C extends Row>(ctx: C): C => (folded.has(ctx.lastComponent as object) ? { ...ctx, lastComponent: undefined } : ctx);
  const foldedLine = (text: string): Component => {
    const line = new OneLine(text);
    folded.add(line);
    return line;
  };
  if (typeof pi.registerToolRenderer === "function") pi.registerToolRenderer((name, next) => {
    const inner = next();
    if (!inner || !FOLD_TOOLS.includes(name)) return inner;
    const folds = (ctx: Row): boolean => on && !ctx.expanded && !ctx.isError;
    return {
      ...inner,
      ...(inner.renderCall
        ? {
            renderCall: (args: unknown, theme: { fg(color: string, text: string): string }, ctx: Row): Component => {
              if (folds(ctx)) return foldedLine(theme.fg("dim", toolLine(name, args)));
              return inner.renderCall!(args as never, theme as never, forInner(ctx) as never) as Component;
            },
          }
        : {}),
      ...(inner.renderResult
        ? {
            renderResult: (result: unknown, options: unknown, theme: unknown, ctx: Row): Component => {
              if (folds(ctx)) {
                const empty = new Text("", 0, 0);
                folded.add(empty);
                return empty;
              }
              return inner.renderResult!(result as never, options as never, theme as never, forInner(ctx) as never) as Component;
            },
          }
        : {}),
    };
  });

  // The state of this session: the last calm entry of the branch, else the start option. Other sessions' entries never count.
  const emit = (data: { on: boolean }): void => {
    if (typeof pi.events?.emit === "function") pi.events.emit(CALM_EVENT, data);
  };
  if (typeof pi.on === "function") {
    pi.on("session_start", (_event, ctx: ExtensionContext) => {
      const restored = latestCalm((ctx.sessionManager.getBranch?.() ?? []) as unknown[]);
      on = restored ?? (typeof pi.getFlag === "function" && pi.getFlag(CALM_FLAG) === true);
      emit({ on });
    });
  }

  function set(next: boolean, ctx: ExtensionCommandContext): void {
    on = next;
    if (typeof pi.appendEntry === "function") pi.appendEntry(CALM_ENTRY, { on });
    emit({ on });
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
