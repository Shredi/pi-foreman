// In-memory refusal counters, owned by one live session. A new Session (even for the same id) starts from zero.
export type JudgeLimitRule = "judge-limit-row" | "judge-limit-total";

export class JudgeLimit {
  private row = 0;
  private total = 0;

  allow(): void {
    this.row = 0;
  }

  /** A model refusal counts even if it cannot ask. Reserve the question and reset both counters synchronously, before any wait. */
  refuse(eligible: boolean): { limitRule: JudgeLimitRule; text: string } | undefined {
    this.row++;
    this.total++;
    if (!eligible || (this.row < 3 && this.total < 20)) return undefined;
    // The row wins when both limits are reached at once.
    const result = this.row >= 3
      ? { limitRule: "judge-limit-row" as const, text: `${this.row} in a row` }
      : { limitRule: "judge-limit-total" as const, text: `${this.total} in total` };
    this.row = this.total = 0;
    return result;
  }
}
