// Fractions of physical RAM. The strip/cause bands look at swap alone; a gate also needs low free memory.
// Keep the gate constants in scripts/foreman_pressure.py in sync (test_pressure.py checks them).
export const SWAP_AMBER = 0.25;
export const SWAP_RED = 0.5;
export const SWAP_HOLD = 0.4;
export const SWAP_ENTER_FREE = 0.125;
export const SWAP_EXIT_FREE = 0.1875;

export const swapMB = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** Swap amount as the strip displays it; units are binary, like the memory row. */
export const swapGBText = (mb: number): string => (mb < 10240 ? (mb / 1024).toFixed(1) : Math.round(mb / 1024).toString());
