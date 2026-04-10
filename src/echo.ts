export class EchoTracker {
  private sent = new Map<string, ReturnType<typeof setTimeout>>();

  track(messageId: string): void {
    // Clear existing timer if re-tracked
    const existing = this.sent.get(messageId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.sent.delete(messageId);
    }, 60_000);

    this.sent.set(messageId, timer);
  }

  isEcho(messageId: string): boolean {
    return this.sent.has(messageId);
  }

  cleanup(): void {
    for (const timer of this.sent.values()) {
      clearTimeout(timer);
    }
    this.sent.clear();
  }
}
