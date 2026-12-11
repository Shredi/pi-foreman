// The foreman's session state as a hidden message (docs/cache.md "Stable prefix"): the tier line, the finish line and the compaction digest
// change during a session, so they never go into the system text (a changed section makes the prompt cache rewrite the whole history).
// One object per session remembers what was sent last, so a prompt sends the state only when it changed.

/** customType of the hidden state message. */
export const STATE_TYPE = "foreman_state";

export class StateMessage {
  /** The tier line and finish line of the last state message, null until one was sent in this process. */
  private head: string | null = null;
  /** The digest of the last state message. */
  private digest = "";

  /**
   * The text to send, or null when nothing changed. `force` (a compaction) always sends; otherwise only the first state of the process or a
   * changed head or digest does. The digest rides along only when it differs from the one sent last.
   */
  next(head: string, digest: string, force: boolean): string | null {
    if (!force && this.head === head && this.digest === digest) return null;
    const text = [head, digest !== this.digest || force ? digest : ""].filter(Boolean).join("\n\n");
    this.head = head;
    this.digest = digest;
    return text;
  }
}
