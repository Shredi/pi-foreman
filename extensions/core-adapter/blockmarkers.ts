// The open and close markers of the harness blocks in front of a builder's task (rung-up handoff, explorer brief, ledger items), and the one
// helper that keeps text the foreman did not write (explorer summary, previous builder report, ledger lines) from containing them.
// ledgerblock.ts stripLeadingBlocks ends a block at the first close marker, so a body must never hold a real marker. No imports: every block module uses this.
export const HANDOFF_OPEN = "[pi-foreman rung-up handoff]";
export const HANDOFF_CLOSE = "[end of handoff]";
export const BRIEF_OPEN = "[pi-foreman explorer brief]";
export const BRIEF_CLOSE = "[end of brief]";
export const LEDGER_ITEMS_OPEN_PREFIX = "[pi-foreman ledger items]";
export const LEDGER_ITEMS_CLOSE = "[end of ledger items]";

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const MARKERS = new RegExp([HANDOFF_OPEN, HANDOFF_CLOSE, BRIEF_OPEN, BRIEF_CLOSE, LEDGER_ITEMS_OPEN_PREFIX, LEDGER_ITEMS_CLOSE].map(esc).join("|"), "g");

/** `text` with every harness block marker turned into the same words in round brackets, e.g. "(end of brief)": readable to the child, never a marker. */
export const neutraliseMarkers = (text: string): string => text.replace(MARKERS, (m) => `(${m.slice(1, -1)})`);
