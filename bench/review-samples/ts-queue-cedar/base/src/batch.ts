export class BatchQueue {
  private pending: string[] = [];

  push(message: string): void {
    this.pending.push(message);
  }

  flush(send: (batch: readonly string[]) => void): void {
    if (this.pending.length === 0) return;
    const batch = this.pending.slice();
    send(batch);
    this.pending.length = 0;
  }
}
