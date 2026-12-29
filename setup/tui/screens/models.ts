import { Key, matchesKey, type Component } from "@earendil-works/pi-tui";
import type { ModelChoice, ModelRow } from "../../plan-types.ts";
import { bold, dim, fit, inverse, yellow } from "../style.ts";
import type { ScreenFactory } from "./types.ts";

const LABEL_WIDTH = 22;

const cellText = (c: ModelChoice | undefined): string => (c ? (c.thinking ? `${c.model} (${c.thinking})` : c.model) : "–");

export const createModels: ScreenFactory = (fixture, ctx): Component => {
  const grid = fixture.modelGrid;
  let row = 0;
  let col = 0;

  const lines = (r: ModelRow): number => Math.max(1, ...grid.providers.map((p) => r.values[p]?.length ?? 0)) + (r.idle ? 1 : 0);

  return {
    invalidate() {},
    render(width: number): string[] {
      const n = grid.providers.length;
      const cw = Math.max(6, Math.floor((width - 2 - LABEL_WIDTH - 2 * n) / n));
      const pad = " ".repeat(2 + LABEL_WIDTH);
      const head = bold(pad + grid.providers.map((p) => fit(p, cw)).join("  "));
      const rule = dim(pad + grid.providers.map(() => "─".repeat(cw)).join("  "));
      const tail = [...grid.warnings.map((w) => yellow(`! ${w}`))];
      const room = Math.max(1, ctx.rows() - 2 - tail.length - 2); // head and rule, blank, footer
      let top = row;
      let used = grid.rows[row] ? lines(grid.rows[row]!) : 0;
      while (top > 0 && used + lines(grid.rows[top - 1]!) <= room) used += lines(grid.rows[--top]!);
      const body: string[] = [];
      for (let i = top; i < grid.rows.length && body.length < room; i++) {
        const r = grid.rows[i]!;
        const count = lines(r);
        const risky = !["foreman", "session-foreman", "reviewer"].includes(r.role);
        for (let k = 0; k < count && body.length < room; k++) {
          const idle = k === count - 1 && r.idle;
          const cells = grid.providers.map((p, j) => {
            const entries = r.values[p] ?? [];
            const entry = idle ? idle[p] : entries[k];
            const label = idle && entry ? "idle: " : risky && entry && k === entries.length - 1 ? "risky work: " : "";
            const text = fit(entry || k === 0 ? label + cellText(entry) : "", cw);
            return i === row && j === col ? inverse(text) : text;
          });
          body.push(`${i === row && k === 0 ? "> " : "  "}${fit(k === 0 ? r.role : "", LABEL_WIDTH)}${cells.join("  ")}`);
        }
      }
      return [head, rule, ...body, "", ...tail, dim("p load preset, Enter edit cell, d show foreman.json diff")];
    },
    handleInput(data: string): void {
      if (matchesKey(data, Key.down)) row = Math.min(grid.rows.length - 1, row + 1);
      else if (matchesKey(data, Key.up)) row = Math.max(0, row - 1);
      else if (matchesKey(data, Key.right)) col = Math.min(grid.providers.length - 1, col + 1);
      else if (matchesKey(data, Key.left)) col = Math.max(0, col - 1);
    },
  };
};
